import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import { isUuid } from '@lendgrid/db';
import { APP_CONFIG, type AppConfig } from '../../config.js';
import { AppError } from '../../common/app-error.js';

export const ACCESS_TTL_S = 15 * 60;
export const MFA_TTL_S = 5 * 60;
const ISSUER = 'lendgrid';
const AUDIENCE = 'lendgrid-api';

export type Amr = 'pwd' | 'otp';

export interface AccessClaims {
  userId: string;
  tenantId: string;
  sessionId: string;
  amr: Amr[];
}

export interface MfaClaims {
  userId: string;
  tenantId: string;
}

/** Parsed refresh token `<tenantId>.<sessionId>.<secret>`; the tenant id lets refresh set RLS context. */
export interface RefreshToken {
  tenantId: string;
  sessionId: string;
  secret: string;
}

const unauthenticated = () => new AppError(401, 'UNAUTHENTICATED', 'Authentication required');

@Injectable()
export class TokenService {
  private readonly key: Uint8Array;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.key = new TextEncoder().encode(config.JWT_SECRET);
  }

  async signAccess(claims: AccessClaims): Promise<string> {
    return new SignJWT({ tid: claims.tenantId, sid: claims.sessionId, amr: claims.amr, typ: 'access' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(claims.userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TTL_S}s`)
      .sign(this.key);
  }

  async verifyAccess(token: string): Promise<AccessClaims> {
    const payload = await this.verify(token, 'access');
    const amr = payload.amr;
    if (typeof payload.sid !== 'string' || !Array.isArray(amr)) throw unauthenticated();
    return {
      userId: payload.sub!,
      tenantId: payload.tid as string,
      sessionId: payload.sid,
      amr: amr.filter((m): m is Amr => m === 'pwd' || m === 'otp'),
    };
  }

  async signMfa(claims: MfaClaims): Promise<string> {
    return new SignJWT({ tid: claims.tenantId, typ: 'mfa' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(claims.userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${MFA_TTL_S}s`)
      .sign(this.key);
  }

  async verifyMfa(token: string): Promise<MfaClaims> {
    const payload = await this.verify(token, 'mfa');
    return { userId: payload.sub!, tenantId: payload.tid as string };
  }

  newRefreshSecret(): string {
    return randomBytes(32).toString('base64url');
  }

  hashRefreshSecret(secret: string): string {
    return createHash('sha256').update(secret).digest('hex');
  }

  refreshSecretMatches(secret: string, storedHash: string): boolean {
    const a = Buffer.from(this.hashRefreshSecret(secret), 'hex');
    const b = Buffer.from(storedHash, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  formatRefresh(t: RefreshToken): string {
    return `${t.tenantId}.${t.sessionId}.${t.secret}`;
  }

  parseRefresh(value: string | undefined): RefreshToken {
    const parts = value?.split('.') ?? [];
    const [tenantId, sessionId, secret] = parts;
    if (parts.length !== 3 || !isUuid(tenantId!) || !isUuid(sessionId!) || !secret) throw unauthenticated();
    return { tenantId: tenantId!, sessionId: sessionId!, secret };
  }

  private async verify(token: string, typ: 'access' | 'mfa') {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
      if (payload.typ !== typ || typeof payload.sub !== 'string' || typeof payload.tid !== 'string') throw unauthenticated();
      if (!isUuid(payload.sub) || !isUuid(payload.tid)) throw unauthenticated();
      return payload;
    } catch {
      throw unauthenticated();
    }
  }
}
