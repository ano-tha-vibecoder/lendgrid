import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { newId, sessions, users, withTenant, type Db, type Tx } from '@lendgrid/db';
import type { LoginRequest, MeResponse, MfaSetupResponse, MfaVerifyRequest } from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { CryptoService } from '../../common/crypto.service.js';
import { DB } from '../../common/database.js';
import { RateLimiter } from '../../common/rate-limiter.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { TenancyService } from '../tenancy/index.js';
import { IdentityService } from './identity.service.js';
import { PasswordHasher } from './password.js';
import type { Principal } from './principal.js';
import { ACCESS_TTL_S, MFA_TTL_S, TokenService, type Amr } from './token.service.js';
import { base32Encode, generateTotpSecret, otpauthUrl, verifyTotp } from './totp.js';

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_MS = 15 * 60_000;
const REFRESH_IDLE_MS = 14 * 86_400_000;
const REFRESH_ABSOLUTE_MS = 30 * 86_400_000;
const REFRESH_RACE_GRACE_MS = 60_000;
const MINUTE = 60_000;

export interface IssuedTokens {
  accessToken: string;
  expiresIn: number;
  mfaEnrollmentRequired: boolean;
  /** Absent when a refresh race is answered without rotating (the client keeps its current cookie). */
  refreshToken?: string;
}

export type LoginResult = { kind: 'tokens'; tokens: IssuedTokens } | { kind: 'mfa'; mfaToken: string; expiresIn: number };

const invalidCredentials = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'Sign-in failed', 'Check your organisation code, email and password.');
const sessionRevoked = () => new AppError(401, 'SESSION_REVOKED', 'Session ended', 'Sign in again.');
const locked = (until: Date) => {
  const seconds = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000));
  return new AppError(
    423,
    'ACCOUNT_LOCKED',
    'Account temporarily locked',
    `Too many failed attempts. Try again in ${Math.ceil(seconds / 60)} minute(s).`,
    undefined,
    { 'Retry-After': String(seconds) },
  );
};
const totpAad = (tenantId: string, userId: string) => `${tenantId}:users.totp_secret:${userId}`;

@Injectable()
export class AuthService {
  private readonly hasher = new PasswordHasher();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tokens: TokenService,
    private readonly identity: IdentityService,
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly limiter: RateLimiter,
  ) {}

  async login(input: LoginRequest, meta: RequestMeta): Promise<LoginResult> {
    await this.limit(`login:ip:${meta.ip}`, 30, 15 * MINUTE);
    await this.limit(`login:acct:${input.organisation}:${input.email}`, 10, 15 * MINUTE);

    const tenantId = await this.tenancy.resolveSlug(input.organisation);
    if (!tenantId) {
      await this.hasher.verifyDummy(input.password);
      throw invalidCredentials();
    }

    const user = await withTenant(this.db, tenantId, async (tx) => {
      const [row] = await tx
        .select({
          id: users.id,
          passwordHash: users.passwordHash,
          status: users.status,
          lockedUntil: users.lockedUntil,
          totpEnabledAt: users.totpEnabledAt,
        })
        .from(users)
        .where(eq(users.email, input.email));
      if (!row) {
        await this.audit.record(tx, {
          tenantId, actorType: 'user', actorId: null, action: 'auth.login_failed',
          entityType: 'user', entityId: null, after: { reason: 'unknown_user' }, meta,
        });
      }
      return row;
    });
    if (!user) {
      await this.hasher.verifyDummy(input.password);
      throw invalidCredentials();
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) throw locked(user.lockedUntil);

    // Verify outside any transaction: argon2 is deliberately slow and must not hold a DB connection.
    const passwordOk = await this.hasher.verify(user.passwordHash, input.password);
    if (!passwordOk || user.status !== 'active') {
      const lockedUntil = await this.recordFailure(tenantId, user.id, meta, passwordOk ? `status_${user.status}` : 'bad_password');
      if (lockedUntil) throw locked(lockedUntil);
      throw invalidCredentials();
    }

    return withTenant(this.db, tenantId, async (tx): Promise<LoginResult> => {
      await this.assertTenantOperational(tx, tenantId);
      await tx.update(users).set({ failedLoginCount: 0, lockedUntil: null }).where(eq(users.id, user.id));

      if (user.totpEnabledAt) {
        await this.audit.record(tx, {
          tenantId, actorType: 'user', actorId: user.id, action: 'auth.password_verified',
          entityType: 'user', entityId: user.id, meta,
        });
        return { kind: 'mfa', mfaToken: await this.tokens.signMfa({ userId: user.id, tenantId }), expiresIn: MFA_TTL_S };
      }
      const tokens = await this.startSession(tx, tenantId, user.id, ['pwd'], meta);
      return { kind: 'tokens', tokens };
    });
  }

  async verifyMfa(input: MfaVerifyRequest, meta: RequestMeta): Promise<IssuedTokens> {
    const { userId, tenantId } = await this.tokens.verifyMfa(input.mfa_token);
    await this.limit(`mfa:${userId}`, 5, 5 * MINUTE);

    const outcome = await withTenant(this.db, tenantId, async (tx) => {
      const [user] = await tx
        .select({
          status: users.status,
          lockedUntil: users.lockedUntil,
          totpSecretEnc: users.totpSecretEnc,
          totpEnabledAt: users.totpEnabledAt,
          totpLastStep: users.totpLastStep,
        })
        .from(users)
        .where(eq(users.id, userId));
      if (!user || user.status !== 'active' || !user.totpEnabledAt || !user.totpSecretEnc) return { kind: 'invalid' as const };
      if (user.lockedUntil && user.lockedUntil > new Date()) return { kind: 'locked' as const, until: user.lockedUntil };

      const secret = this.crypto.decrypt(user.totpSecretEnc, totpAad(tenantId, userId));
      const step = verifyTotp(secret, input.code, Date.now(), { lastStep: user.totpLastStep });
      if (step === null || !(await this.claimTotpStep(tx, userId, step))) return { kind: 'bad_code' as const };

      await this.assertTenantOperational(tx, tenantId);
      await tx.update(users).set({ failedLoginCount: 0 }).where(eq(users.id, userId));
      return { kind: 'ok' as const, tokens: await this.startSession(tx, tenantId, userId, ['pwd', 'otp'], meta) };
    });

    if (outcome.kind === 'ok') return outcome.tokens;
    if (outcome.kind === 'locked') throw locked(outcome.until);
    if (outcome.kind === 'bad_code') {
      const lockedUntil = await this.recordFailure(tenantId, userId, meta, 'bad_totp');
      if (lockedUntil) throw locked(lockedUntil);
      throw new AppError(401, 'INVALID_MFA_CODE', 'Incorrect code', 'Check the code in your authenticator app and try again.');
    }
    throw invalidCredentials();
  }

  async refresh(raw: string | undefined, meta: RequestMeta): Promise<IssuedTokens> {
    await this.limit(`refresh:ip:${meta.ip}`, 120, MINUTE);
    const presented = this.tokens.parseRefresh(raw);
    const { tenantId, sessionId, secret } = presented;

    const outcome = await withTenant(this.db, tenantId, async (tx) => {
      const [session] = await tx.select().from(sessions).where(eq(sessions.id, sessionId)).for('update');
      const now = new Date();
      if (!session || session.revokedAt || session.expiresAt <= now) return 'revoked' as const;

      const current = this.tokens.refreshSecretMatches(secret, session.refreshTokenHash);
      const racing =
        !current &&
        session.previousRefreshHash !== null &&
        session.rotatedAt !== null &&
        now.getTime() - session.rotatedAt.getTime() < REFRESH_RACE_GRACE_MS &&
        this.tokens.refreshSecretMatches(secret, session.previousRefreshHash);

      if (!current && !racing) {
        // A rotated-out token came back: assume it was stolen and end the session for everyone holding it.
        await tx.update(sessions).set({ revokedAt: now }).where(eq(sessions.id, sessionId));
        await this.audit.record(tx, {
          tenantId, actorType: 'user', actorId: session.userId, action: 'auth.refresh_reuse_detected',
          entityType: 'session', entityId: sessionId, meta,
        });
        return 'reuse' as const;
      }

      const [user] = await tx.select({ status: users.status }).from(users).where(eq(users.id, session.userId));
      if (!user || user.status !== 'active') return 'revoked' as const;
      await this.assertTenantOperational(tx, tenantId);

      const amr = session.amr as Amr[];
      const { names } = await this.identity.rolesOf(tx, session.userId);
      const accessToken = await this.tokens.signAccess({ userId: session.userId, tenantId, sessionId, amr });
      const tokens: IssuedTokens = {
        accessToken,
        expiresIn: ACCESS_TTL_S,
        mfaEnrollmentRequired: this.identity.requiresMfa(names) && !amr.includes('otp'),
      };
      if (racing) return tokens; // the other request already rotated; the browser holds the new cookie

      const nextSecret = this.tokens.newRefreshSecret();
      const expiresAt = new Date(
        Math.min(now.getTime() + REFRESH_IDLE_MS, session.createdAt.getTime() + REFRESH_ABSOLUTE_MS),
      );
      await tx
        .update(sessions)
        .set({
          previousRefreshHash: session.refreshTokenHash,
          refreshTokenHash: this.tokens.hashRefreshSecret(nextSecret),
          rotatedAt: now,
          expiresAt,
        })
        .where(eq(sessions.id, sessionId));
      return { ...tokens, refreshToken: this.tokens.formatRefresh({ tenantId, sessionId, secret: nextSecret }) };
    });

    if (outcome === 'revoked' || outcome === 'reuse') throw sessionRevoked();
    return outcome;
  }

  /** Ends the session named by a refresh token. Idempotent; unknown or invalid tokens are ignored. */
  async logout(raw: string | undefined, meta: RequestMeta): Promise<void> {
    let presented;
    try {
      presented = this.tokens.parseRefresh(raw);
    } catch {
      return;
    }
    const { tenantId, sessionId, secret } = presented;
    await withTenant(this.db, tenantId, async (tx) => {
      const [session] = await tx.select().from(sessions).where(eq(sessions.id, sessionId));
      if (!session || session.revokedAt) return;
      const matches =
        this.tokens.refreshSecretMatches(secret, session.refreshTokenHash) ||
        (session.previousRefreshHash !== null && this.tokens.refreshSecretMatches(secret, session.previousRefreshHash));
      if (!matches) return;
      await tx.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, sessionId));
      await this.audit.record(tx, {
        tenantId, actorType: 'user', actorId: session.userId, action: 'auth.logout',
        entityType: 'session', entityId: sessionId, meta,
      });
    });
  }

  async mfaSetup(principal: Principal, meta: RequestMeta): Promise<MfaSetupResponse> {
    const secret = generateTotpSecret();
    await withTenant(this.db, principal.tenantId, async (tx) => {
      const [user] = await tx.select({ totpEnabledAt: users.totpEnabledAt }).from(users).where(eq(users.id, principal.userId));
      if (user?.totpEnabledAt) throw new AppError(409, 'MFA_ALREADY_ENABLED', 'Two-factor authentication is already on');
      await tx
        .update(users)
        .set({ totpSecretEnc: this.crypto.encrypt(secret, totpAad(principal.tenantId, principal.userId)), totpLastStep: null })
        .where(eq(users.id, principal.userId));
      await this.audit.record(tx, {
        tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'auth.mfa_setup_started',
        entityType: 'user', entityId: principal.userId, meta,
      });
    });
    return { otpauth_url: otpauthUrl(secret, principal.email, 'LendGrid'), secret: base32Encode(secret) };
  }

  /** Confirms the authenticator works, turns TOTP on, and upgrades the current session to pwd+otp. */
  async mfaEnable(principal: Principal, code: string, meta: RequestMeta): Promise<IssuedTokens> {
    await this.limit(`mfa-enable:${principal.userId}`, 5, 5 * MINUTE);
    const result = await withTenant(this.db, principal.tenantId, async (tx) => {
      const [user] = await tx
        .select({ totpEnabledAt: users.totpEnabledAt, totpSecretEnc: users.totpSecretEnc })
        .from(users)
        .where(eq(users.id, principal.userId));
      if (user?.totpEnabledAt) throw new AppError(409, 'MFA_ALREADY_ENABLED', 'Two-factor authentication is already on');
      if (!user?.totpSecretEnc) {
        throw new AppError(422, 'VALIDATION_FAILED', 'Start setup first', 'Request a new QR code and try again.');
      }
      const secret = this.crypto.decrypt(user.totpSecretEnc, totpAad(principal.tenantId, principal.userId));
      const step = verifyTotp(secret, code, Date.now());
      if (step === null) return null;

      await tx.update(users).set({ totpEnabledAt: new Date(), totpLastStep: step }).where(eq(users.id, principal.userId));
      await tx.update(sessions).set({ amr: ['pwd', 'otp'] }).where(eq(sessions.id, principal.sessionId));
      await this.audit.record(tx, {
        tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'auth.mfa_enabled',
        entityType: 'user', entityId: principal.userId, meta,
      });
      const accessToken = await this.tokens.signAccess({
        userId: principal.userId, tenantId: principal.tenantId, sessionId: principal.sessionId, amr: ['pwd', 'otp'],
      });
      return { accessToken, expiresIn: ACCESS_TTL_S, mfaEnrollmentRequired: false } satisfies IssuedTokens;
    });
    if (!result) {
      throw new AppError(401, 'INVALID_MFA_CODE', 'Incorrect code', 'Check the code in your authenticator app and try again.');
    }
    return result;
  }

  me(principal: Principal): MeResponse {
    return {
      id: principal.userId,
      email: principal.email,
      full_name: principal.fullName,
      tenant: { id: principal.tenantId, name: principal.tenantName },
      roles: principal.roles,
      permissions: principal.permissions,
      mfa_enabled: principal.mfaEnabled,
    };
  }

  private async startSession(tx: Tx, tenantId: string, userId: string, amr: Amr[], meta: RequestMeta): Promise<IssuedTokens> {
    const sessionId = newId();
    const secret = this.tokens.newRefreshSecret();
    await tx.insert(sessions).values({
      id: sessionId,
      tenantId,
      userId,
      refreshTokenHash: this.tokens.hashRefreshSecret(secret),
      expiresAt: new Date(Date.now() + REFRESH_IDLE_MS),
      amr,
    });
    await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, userId));
    await this.audit.record(tx, {
      tenantId, actorType: 'user', actorId: userId, action: 'auth.login',
      entityType: 'session', entityId: sessionId, after: { amr }, meta,
    });
    const { names } = await this.identity.rolesOf(tx, userId);
    return {
      accessToken: await this.tokens.signAccess({ userId, tenantId, sessionId, amr }),
      expiresIn: ACCESS_TTL_S,
      refreshToken: this.tokens.formatRefresh({ tenantId, sessionId, secret }),
      mfaEnrollmentRequired: this.identity.requiresMfa(names) && !amr.includes('otp'),
    };
  }

  /** Atomically records the TOTP step so two concurrent requests cannot both use one code. */
  private async claimTotpStep(tx: Tx, userId: string, step: number): Promise<boolean> {
    const rows = await tx
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, userId), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
      .returning({ id: users.id });
    return rows.length === 1;
  }

  /** Counts a failed attempt in its own transaction (it must commit even though the request fails). */
  private async recordFailure(tenantId: string, userId: string, meta: RequestMeta, reason: string): Promise<Date | null> {
    return withTenant(this.db, tenantId, async (tx) => {
      const [row] = await tx
        .update(users)
        .set({ failedLoginCount: sql`${users.failedLoginCount} + 1` })
        .where(eq(users.id, userId))
        .returning({ count: users.failedLoginCount });
      let lockedUntil: Date | null = null;
      if (row && row.count >= MAX_FAILED_ATTEMPTS) {
        lockedUntil = new Date(Date.now() + LOCKOUT_MS);
        await tx.update(users).set({ lockedUntil, failedLoginCount: 0 }).where(eq(users.id, userId));
      }
      await this.audit.record(tx, {
        tenantId, actorType: 'user', actorId: userId, action: 'auth.login_failed',
        entityType: 'user', entityId: userId, after: { reason, locked: lockedUntil !== null }, meta,
      });
      return lockedUntil;
    });
  }

  private async assertTenantOperational(tx: Tx, tenantId: string): Promise<void> {
    const tenant = await this.tenancy.getTenant(tx, tenantId);
    if (!tenant || !this.tenancy.isOperational(tenant)) {
      throw new AppError(403, 'TENANT_SUSPENDED', 'Organisation suspended', 'Contact LendGrid support.');
    }
  }

  private async limit(key: string, max: number, windowMs: number): Promise<void> {
    const retryAfter = await this.limiter.hit(key, max, windowMs);
    if (retryAfter > 0) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many attempts', `Try again in ${retryAfter} seconds.`, undefined, {
        'Retry-After': String(retryAfter),
      });
    }
  }
}
