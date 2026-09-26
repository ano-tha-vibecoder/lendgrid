import { z } from 'zod';

/** Organisation slug typed on the login page (tenant_directory.slug). */
export const OrganisationSlug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, 'Use the short organisation code your admin gave you');

export const TotpCode = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app');

export const LoginRequest = z.object({
  organisation: OrganisationSlug,
  email: z.email('Enter a valid email address').trim().toLowerCase().max(254),
  password: z.string().min(1, 'Enter your password').max(256),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const MfaVerifyRequest = z.object({
  mfa_token: z.string().min(1),
  code: TotpCode,
});
export type MfaVerifyRequest = z.infer<typeof MfaVerifyRequest>;

export const MfaEnableRequest = z.object({ code: TotpCode });
export type MfaEnableRequest = z.infer<typeof MfaEnableRequest>;

/** Returned by login, MFA verify/enable and refresh once the password (and OTP if needed) are accepted. */
export interface TokenResponse {
  status: 'authenticated';
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  /** True when the user's role requires TOTP and none is enrolled yet; only MFA setup endpoints work until then. */
  mfa_enrollment_required: boolean;
  /** Only for native clients (`X-Client: field`); web clients get an httpOnly cookie instead. */
  refresh_token?: string;
}

export interface MfaChallengeResponse {
  status: 'mfa_required';
  mfa_token: string;
  expires_in: number;
}

export type LoginResponse = TokenResponse | MfaChallengeResponse;

export interface MfaSetupResponse {
  otpauth_url: string;
  secret: string;
}

export interface MeResponse {
  id: string;
  email: string;
  full_name: string;
  tenant: { id: string; name: string };
  roles: string[];
  permissions: string[];
  mfa_enabled: boolean;
}
