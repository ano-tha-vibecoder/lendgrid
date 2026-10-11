import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt, inArray, isNull, ne } from 'drizzle-orm';
import { branches, isUuid, newId, roles, sessions, userRoles, userTokens, users, withTenant, type Db, type Tx } from '@lendgrid/db';
import type { InviteUserRequest, LinkInfoResponse, RoleAssignment, UserDto, UserLinkResponse, UsersResponse } from '@lendgrid/schemas';
import { APP_CONFIG, type AppConfig } from '../../config.js';
import { AppError } from '../../common/app-error.js';
import { DB } from '../../common/database.js';
import { RateLimiter } from '../../common/rate-limiter.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { TenancyService } from '../tenancy/index.js';
import { PasswordHasher } from './password.js';
import type { Principal } from './principal.js';

const INVITE_TTL_MS = 7 * 86_400_000;
const RESET_TTL_MS = 24 * 3_600_000;
const MINUTE = 60_000;
const ADMIN_ROLE = 'Admin';

type Purpose = 'invite' | 'reset';

const linkInvalid = () =>
  new AppError(400, 'LINK_INVALID', 'This link no longer works', 'It was already used, has expired or was replaced. Ask your admin for a new one.');
const notFound = () => new AppError(404, 'NOT_FOUND', 'User not found');
const selfChange = (what: string) =>
  new AppError(409, 'SELF_CHANGE', `You can't ${what} your own account`, 'Ask another admin to do it, so no one can lock themselves in or out by mistake.');
const lastAdmin = () =>
  new AppError(409, 'LAST_ADMIN', 'This is the last active admin', 'Give another active user the Admin role first, or the organisation would be left without an admin.');

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const hashMatches = (secret: string, stored: string) => {
  const a = Buffer.from(sha256(secret), 'hex');
  const b = Buffer.from(stored, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Staff accounts of one organisation (S14): invite, roles per branch, disable/enable, unlock, reset links, MFA reset,
 * and redeeming a link to set a password. Rules:
 * - admins never change their own roles or status (another admin does), and the last active Admin cannot be removed;
 * - only roles whose permissions the actor holds can be granted (an Admin, `*`, can grant any);
 * - links are single-use, expire, store only a hash, and a new link revokes the user's older unused ones;
 * - disabling, resetting a password or MFA revokes the user's sessions at once.
 */
@Injectable()
export class UsersService {
  private readonly hasher = new PasswordHasher();
  private readonly webOrigin: string;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiter,
  ) {
    this.webOrigin = config.WEB_ORIGIN.split(',')[0]!.trim().replace(/\/+$/, '');
  }

  async list(p: Principal): Promise<UsersResponse> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const rows = await tx.select().from(users).orderBy(asc(users.fullName));
      const assignments = await this.assignmentsOf(tx, rows.map((u) => u.id));
      const roleRows = await tx.select({ id: roles.id, name: roles.name }).from(roles).orderBy(asc(roles.name));
      const branchRows = await tx.select({ id: branches.id, code: branches.code, name: branches.name }).from(branches).orderBy(asc(branches.code));
      return { data: rows.map((u) => this.dto(u, assignments.get(u.id) ?? [])), roles: roleRows, branches: branchRows };
    });
  }

  async invite(p: Principal, input: InviteUserRequest, meta: RequestMeta): Promise<UserLinkResponse> {
    // An unusable password until the invite is accepted: a random hash nobody knows, and login refuses `invited` anyway.
    const placeholder = await this.hasher.hash(randomBytes(32).toString('base64url'));
    return withTenant(this.db, p.tenantId, async (tx) => {
      const [taken] = await tx.select({ id: users.id }).from(users).where(eq(users.email, input.email));
      if (taken) throw new AppError(409, 'USER_EXISTS', 'Someone already uses this email', 'Find them in the list instead; send a new link if their invite expired.');
      await this.checkAssignments(tx, p, input.roles);
      const userId = newId();
      await tx.insert(users).values({ id: userId, tenantId: p.tenantId, email: input.email, fullName: input.full_name, passwordHash: placeholder, status: 'invited' });
      await this.writeAssignments(tx, p.tenantId, userId, input.roles);
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'user.invited', entityType: 'user', entityId: userId,
        after: { roles: input.roles }, meta,
      });
      return this.issueLink(tx, p, userId, 'invite', meta);
    });
  }

  async setRoles(p: Principal, userId: string, assignments: RoleAssignment[], meta: RequestMeta): Promise<UserDto> {
    if (userId === p.userId) throw selfChange('change the roles of');
    return withTenant(this.db, p.tenantId, async (tx) => {
      const user = await this.load(tx, userId);
      await this.checkAssignments(tx, p, assignments);
      const before = (await this.assignmentsOf(tx, [userId])).get(userId) ?? [];
      const wasAdmin = before.some((a) => a.role === ADMIN_ROLE);
      const adminRoleIds = new Set((await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, ADMIN_ROLE))).map((r) => r.id));
      const staysAdmin = assignments.some((a) => adminRoleIds.has(a.role_id));
      if (wasAdmin && !staysAdmin && user.status === 'active') await this.assertAnotherAdmin(tx, userId);

      await tx.delete(userRoles).where(eq(userRoles.userId, userId));
      await this.writeAssignments(tx, p.tenantId, userId, assignments);
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'user.roles_changed', entityType: 'user', entityId: userId,
        before: { roles: before.map((a) => ({ role_id: a.role_id, branch_id: a.branch_id })) }, after: { roles: assignments }, meta,
      });
      return this.reload(tx, userId);
    });
  }

  async disable(p: Principal, userId: string, meta: RequestMeta): Promise<UserDto> {
    if (userId === p.userId) throw selfChange('disable');
    return withTenant(this.db, p.tenantId, async (tx) => {
      const user = await this.load(tx, userId);
      if (user.status === 'disabled') return this.reload(tx, userId);
      if (await this.isAdmin(tx, userId)) await this.assertAnotherAdmin(tx, userId);
      await tx.update(users).set({ status: 'disabled', updatedAt: new Date() }).where(eq(users.id, userId));
      const ended = await this.revokeSessions(tx, userId);
      await this.revokeLinks(tx, userId);
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'user.disabled', entityType: 'user', entityId: userId,
        before: { status: user.status }, after: { status: 'disabled', sessions_ended: ended }, meta,
      });
      return this.reload(tx, userId);
    });
  }

  /** Re-enables a disabled user. Someone who never accepted their invite goes back to `invited` and needs a new link. */
  async enable(p: Principal, userId: string, meta: RequestMeta): Promise<UserDto> {
    if (userId === p.userId) throw selfChange('enable');
    return withTenant(this.db, p.tenantId, async (tx) => {
      const user = await this.load(tx, userId);
      if (user.status !== 'disabled') return this.reload(tx, userId);
      const status = user.lastLoginAt || user.passwordChangedAt ? 'active' : 'invited';
      await tx.update(users).set({ status, failedLoginCount: 0, lockedUntil: null, updatedAt: new Date() }).where(eq(users.id, userId));
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'user.enabled', entityType: 'user', entityId: userId,
        before: { status: 'disabled' }, after: { status }, meta,
      });
      return this.reload(tx, userId);
    });
  }

  async unlock(p: Principal, userId: string, meta: RequestMeta): Promise<UserDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const user = await this.load(tx, userId);
      await tx.update(users).set({ failedLoginCount: 0, lockedUntil: null, updatedAt: new Date() }).where(eq(users.id, userId));
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'user.unlocked', entityType: 'user', entityId: userId,
        before: { locked_until: user.lockedUntil?.toISOString() ?? null }, meta,
      });
      return this.reload(tx, userId);
    });
  }

  /** A new invite link (still invited) or a password-reset link (active). Older unused links stop working. */
  async newLink(p: Principal, userId: string, meta: RequestMeta): Promise<UserLinkResponse> {
    if (userId === p.userId) throw selfChange('send a reset link for');
    return withTenant(this.db, p.tenantId, async (tx) => {
      const user = await this.load(tx, userId);
      if (user.status === 'disabled') throw new AppError(409, 'INVALID_STATE', 'This user is disabled', 'Enable them first.');
      return this.issueLink(tx, p, userId, user.status === 'invited' ? 'invite' : 'reset', meta);
    });
  }

  /** Lost phone: removes the authenticator. Privileged roles must enrol again at their next sign-in. */
  async resetMfa(p: Principal, userId: string, meta: RequestMeta): Promise<UserDto> {
    if (userId === p.userId) throw selfChange('reset two-factor authentication on');
    return withTenant(this.db, p.tenantId, async (tx) => {
      const user = await this.load(tx, userId);
      await tx.update(users).set({ totpSecretEnc: null, totpEnabledAt: null, totpLastStep: null, updatedAt: new Date() }).where(eq(users.id, userId));
      const ended = await this.revokeSessions(tx, userId);
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'user.mfa_reset', entityType: 'user', entityId: userId,
        before: { mfa_enabled: user.totpEnabledAt !== null }, after: { sessions_ended: ended }, meta,
      });
      return this.reload(tx, userId);
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Redeeming a link (public)

  async inspectLink(token: string, meta: RequestMeta): Promise<LinkInfoResponse> {
    await this.limit(`link:ip:${meta.ip}`, 30, 15 * MINUTE);
    const parsed = parseLink(token);
    const found = await withTenant(this.db, parsed.tenantId, async (tx) => {
      const row = await this.openLink(tx, parsed);
      if (!row) return null;
      const tenant = await this.tenancy.getTenant(tx, parsed.tenantId);
      return { row, tenantName: tenant?.name ?? '' };
    });
    if (!found) throw linkInvalid();
    return {
      purpose: found.row.purpose, organisation: found.tenantName, email: found.row.email, full_name: found.row.fullName,
      expires_at: found.row.expiresAt.toISOString(),
    };
  }

  /** Sets the password from an invite or reset link. The link is used up; a reset also ends every session. */
  async setPassword(token: string, password: string, meta: RequestMeta): Promise<{ organisation_slug: string | null; email: string }> {
    await this.limit(`link:ip:${meta.ip}`, 30, 15 * MINUTE);
    const parsed = parseLink(token);
    const peek = await withTenant(this.db, parsed.tenantId, (tx) => this.openLink(tx, parsed));
    if (!peek) throw linkInvalid();
    if (password.toLowerCase().includes(peek.email.split('@')[0]!.toLowerCase()) && peek.email.split('@')[0]!.length >= 4) {
      throw new AppError(422, 'WEAK_PASSWORD', 'Choose a different password', "Don't use your email name in your password.");
    }
    // argon2 is slow on purpose: hash before the transaction so no row is held while it runs.
    const passwordHash = await this.hasher.hash(password);

    const done = await withTenant(this.db, parsed.tenantId, async (tx) => {
      const [claimed] = await tx.update(userTokens).set({ usedAt: new Date() })
        .where(and(eq(userTokens.id, parsed.tokenId), isNull(userTokens.usedAt), isNull(userTokens.revokedAt), gt(userTokens.expiresAt, new Date())))
        .returning({ userId: userTokens.userId, purpose: userTokens.purpose, tokenHash: userTokens.tokenHash });
      if (!claimed || !hashMatches(parsed.secret, claimed.tokenHash)) throw linkInvalid(); // rolls the claim back
      const [user] = await tx.select({ status: users.status, email: users.email }).from(users).where(eq(users.id, claimed.userId));
      const allowed = claimed.purpose === 'invite' ? user?.status === 'invited' : user?.status === 'active' || user?.status === 'locked';
      if (!user || !allowed) throw linkInvalid();

      const now = new Date();
      await tx.update(users).set({ passwordHash, status: 'active', failedLoginCount: 0, lockedUntil: null, passwordChangedAt: now, updatedAt: now })
        .where(eq(users.id, claimed.userId));
      const ended = claimed.purpose === 'reset' ? await this.revokeSessions(tx, claimed.userId) : 0;
      await this.revokeLinks(tx, claimed.userId);
      await this.audit.record(tx, {
        tenantId: parsed.tenantId, actorType: 'user', actorId: claimed.userId,
        action: claimed.purpose === 'invite' ? 'user.invite_accepted' : 'user.password_reset',
        entityType: 'user', entityId: claimed.userId, after: { sessions_ended: ended }, meta,
      });
      return { email: user.email };
    });
    return { organisation_slug: await this.tenancy.slugFor(parsed.tenantId), email: done.email };
  }

  /** Signed-in user changes their own password; their other sessions end. */
  async changePassword(p: Principal, current: string, next: string, meta: RequestMeta): Promise<void> {
    await this.limit(`password-change:${p.userId}`, 5, 15 * MINUTE);
    const [row] = await withTenant(this.db, p.tenantId, (tx) => tx.select({ hash: users.passwordHash }).from(users).where(eq(users.id, p.userId)));
    if (!row || !(await this.hasher.verify(row.hash, current))) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Current password is wrong', 'Enter the password you signed in with.');
    }
    if (current === next) throw new AppError(422, 'WEAK_PASSWORD', 'Choose a new password', 'The new password must differ from the current one.');
    const passwordHash = await this.hasher.hash(next);
    await withTenant(this.db, p.tenantId, async (tx) => {
      const now = new Date();
      await tx.update(users).set({ passwordHash, passwordChangedAt: now, updatedAt: now }).where(eq(users.id, p.userId));
      const ended = await this.revokeSessions(tx, p.userId, p.sessionId);
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'user.password_changed', entityType: 'user', entityId: p.userId,
        after: { other_sessions_ended: ended }, meta,
      });
    });
  }

  // ---------------------------------------------------------------------------------------------------------------

  private async issueLink(tx: Tx, p: Principal, userId: string, purpose: Purpose, meta: RequestMeta): Promise<UserLinkResponse> {
    await this.revokeLinks(tx, userId);
    const id = newId();
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + (purpose === 'invite' ? INVITE_TTL_MS : RESET_TTL_MS));
    await tx.insert(userTokens).values({ id, tenantId: p.tenantId, userId, purpose, tokenHash: sha256(secret), createdBy: p.userId, expiresAt });
    await this.audit.record(tx, {
      tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: purpose === 'invite' ? 'user.invite_link_issued' : 'user.reset_link_issued',
      entityType: 'user', entityId: userId, after: { link_id: id, expires_at: expiresAt.toISOString() }, meta,
    });
    // The token sits after `#`, so browsers never send it to a server or put it in a Referer header.
    return { user: await this.reload(tx, userId), link: `${this.webOrigin}/set-password#${p.tenantId}.${id}.${secret}`, purpose, expires_at: expiresAt.toISOString() };
  }

  private async openLink(tx: Tx, link: ParsedLink) {
    const [row] = await tx
      .select({ purpose: userTokens.purpose, tokenHash: userTokens.tokenHash, expiresAt: userTokens.expiresAt, email: users.email, fullName: users.fullName, status: users.status })
      .from(userTokens)
      .innerJoin(users, and(eq(users.id, userTokens.userId), eq(users.tenantId, userTokens.tenantId)))
      .where(and(eq(userTokens.id, link.tokenId), isNull(userTokens.usedAt), isNull(userTokens.revokedAt), gt(userTokens.expiresAt, new Date())));
    if (!row || !hashMatches(link.secret, row.tokenHash) || row.status === 'disabled') return null;
    return row;
  }

  private async revokeLinks(tx: Tx, userId: string): Promise<void> {
    await tx.update(userTokens).set({ revokedAt: new Date() })
      .where(and(eq(userTokens.userId, userId), isNull(userTokens.usedAt), isNull(userTokens.revokedAt)));
  }

  private async revokeSessions(tx: Tx, userId: string, keepSessionId?: string): Promise<number> {
    const rows = await tx.update(sessions).set({ revokedAt: new Date() })
      .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt), ...(keepSessionId ? [ne(sessions.id, keepSessionId)] : [])))
      .returning({ id: sessions.id });
    return rows.length;
  }

  /** Every role exists; branches exist; and the actor holds every permission they grant (Admin `*` holds all). */
  private async checkAssignments(tx: Tx, p: Principal, assignments: RoleAssignment[]): Promise<void> {
    const roleIds = [...new Set(assignments.map((a) => a.role_id))];
    const found = await tx.select({ id: roles.id, name: roles.name, permissions: roles.permissions }).from(roles).where(inArray(roles.id, roleIds));
    if (found.length !== roleIds.length) throw new AppError(422, 'VALIDATION_FAILED', 'Unknown role', 'Pick roles from the list.');
    const branchIds = [...new Set(assignments.map((a) => a.branch_id).filter((b): b is string => b !== null))];
    if (branchIds.length) {
      const b = await tx.select({ id: branches.id }).from(branches).where(inArray(branches.id, branchIds));
      if (b.length !== branchIds.length) throw new AppError(422, 'VALIDATION_FAILED', 'Unknown branch', 'Pick branches from the list.');
    }
    if (!p.permissions.includes('*')) {
      const beyond = found.filter((r) => r.permissions.some((perm) => !p.permissions.includes(perm)));
      if (beyond.length) {
        throw new AppError(403, 'PERMISSION_DENIED', 'You cannot grant these roles', `They include permissions you don't have: ${beyond.map((r) => r.name).join(', ')}.`);
      }
    }
  }

  private async writeAssignments(tx: Tx, tenantId: string, userId: string, assignments: RoleAssignment[]): Promise<void> {
    await tx.insert(userRoles).values(assignments.map((a) => ({ id: newId(), tenantId, userId, roleId: a.role_id, branchId: a.branch_id })));
  }

  private async isAdmin(tx: Tx, userId: string): Promise<boolean> {
    const rows = await tx.select({ id: userRoles.id }).from(userRoles)
      .innerJoin(roles, and(eq(roles.id, userRoles.roleId), eq(roles.tenantId, userRoles.tenantId)))
      .where(and(eq(userRoles.userId, userId), eq(roles.name, ADMIN_ROLE)));
    return rows.length > 0;
  }

  /** Locks the active admins' rows so two admins can't remove each other at the same moment. */
  private async assertAnotherAdmin(tx: Tx, exceptUserId: string): Promise<void> {
    const others = await tx.select({ id: users.id }).from(users)
      .innerJoin(userRoles, and(eq(userRoles.userId, users.id), eq(userRoles.tenantId, users.tenantId)))
      .innerJoin(roles, and(eq(roles.id, userRoles.roleId), eq(roles.tenantId, userRoles.tenantId)))
      .where(and(eq(roles.name, ADMIN_ROLE), eq(users.status, 'active'), ne(users.id, exceptUserId)))
      .for('update', { of: users });
    if (others.length === 0) throw lastAdmin();
  }

  private async load(tx: Tx, userId: string) {
    if (!isUuid(userId)) throw notFound();
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
    if (!user) throw notFound();
    return user;
  }

  private async reload(tx: Tx, userId: string): Promise<UserDto> {
    const [user] = await tx.select().from(users).where(eq(users.id, userId));
    return this.dto(user!, (await this.assignmentsOf(tx, [userId])).get(userId) ?? []);
  }

  private async assignmentsOf(tx: Tx, userIds: string[]): Promise<Map<string, UserDto['roles']>> {
    const out = new Map<string, UserDto['roles']>();
    if (!userIds.length) return out;
    const rows = await tx
      .select({ userId: userRoles.userId, roleId: roles.id, role: roles.name, branchId: userRoles.branchId, branch: branches.code })
      .from(userRoles)
      .innerJoin(roles, and(eq(roles.id, userRoles.roleId), eq(roles.tenantId, userRoles.tenantId)))
      .leftJoin(branches, and(eq(branches.id, userRoles.branchId), eq(branches.tenantId, userRoles.tenantId)))
      .where(inArray(userRoles.userId, userIds))
      .orderBy(asc(roles.name));
    for (const r of rows) {
      const list = out.get(r.userId) ?? [];
      list.push({ role_id: r.roleId, role: r.role, branch_id: r.branchId, branch: r.branch });
      out.set(r.userId, list);
    }
    return out;
  }

  private dto(u: typeof users.$inferSelect, assignments: UserDto['roles']): UserDto {
    const locked = u.lockedUntil && u.lockedUntil > new Date() ? u.lockedUntil.toISOString() : null;
    return {
      id: u.id, email: u.email, full_name: u.fullName, status: u.status, locked_until: locked, roles: assignments,
      mfa_enabled: u.totpEnabledAt !== null, last_login_at: u.lastLoginAt?.toISOString() ?? null,
      password_changed_at: u.passwordChangedAt?.toISOString() ?? null, created_at: u.createdAt.toISOString(),
    };
  }

  private async limit(key: string, max: number, windowMs: number): Promise<void> {
    const retryAfter = await this.limiter.hit(key, max, windowMs);
    if (retryAfter > 0) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many attempts', `Try again in ${retryAfter} seconds.`, undefined, { 'Retry-After': String(retryAfter) });
    }
  }
}

interface ParsedLink { tenantId: string; tokenId: string; secret: string }

function parseLink(token: string): ParsedLink {
  const parts = token.trim().replace(/^#/, '').split('.');
  const [tenantId, tokenId, secret] = parts;
  if (parts.length !== 3 || !isUuid(tenantId!) || !isUuid(tokenId!) || !secret || secret.length < 20) throw linkInvalid();
  return { tenantId: tenantId!, tokenId: tokenId!, secret };
}
