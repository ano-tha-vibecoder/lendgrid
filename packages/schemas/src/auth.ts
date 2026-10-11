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

// ---------------------------------------------------------------------------------------------------------------
// User management (S14)

/** A new password: 12+ characters. Long passphrases beat complexity rules (NIST SP 800-63B). */
export const NewPassword = z
  .string()
  .min(12, 'Use at least 12 characters; a few unrelated words work well')
  .max(256, 'Use at most 256 characters');

export const RoleAssignment = z.object({
  role_id: z.uuid(),
  /** null: all branches. */
  branch_id: z.uuid().nullable().default(null),
});
export type RoleAssignment = z.infer<typeof RoleAssignment>;

const Assignments = z
  .array(RoleAssignment)
  .min(1, 'Give the user at least one role')
  .max(10)
  .refine((a) => new Set(a.map((r) => `${r.role_id}|${r.branch_id ?? ''}`)).size === a.length, 'Each role and branch once');

export const InviteUserRequest = z.object({
  email: z.email('Enter a valid email address').trim().toLowerCase().max(254),
  full_name: z.string().trim().min(2, 'Enter the full name').max(120),
  roles: Assignments,
});
export type InviteUserRequest = z.infer<typeof InviteUserRequest>;

export const UpdateUserRolesRequest = z.object({ roles: Assignments });
export type UpdateUserRolesRequest = z.infer<typeof UpdateUserRolesRequest>;

/** The link token from an invite or reset link (`<tenant>.<id>.<secret>`). */
export const LinkToken = z.string().trim().min(20).max(200);

export const LinkInspectRequest = z.object({ token: LinkToken });
export type LinkInspectRequest = z.infer<typeof LinkInspectRequest>;

export const SetPasswordRequest = z.object({ token: LinkToken, password: NewPassword });
export type SetPasswordRequest = z.infer<typeof SetPasswordRequest>;

export const ChangePasswordRequest = z.object({
  current_password: z.string().min(1, 'Enter your current password').max(256),
  new_password: NewPassword,
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequest>;

export type UserStatus = 'invited' | 'active' | 'locked' | 'disabled';

export interface UserDto {
  id: string;
  email: string;
  full_name: string;
  status: UserStatus;
  /** Temporarily locked after failed sign-ins (until this time). */
  locked_until: string | null;
  roles: { role_id: string; role: string; branch_id: string | null; branch: string | null }[];
  mfa_enabled: boolean;
  last_login_at: string | null;
  password_changed_at: string | null;
  created_at: string;
}

export interface UsersResponse {
  data: UserDto[];
  /** For the role picker. */
  roles: { id: string; name: string }[];
  branches: { id: string; code: string; name: string }[];
}

/** An invite or reset link: shown once to the admin, who passes it on (WhatsApp, in person). Only its hash is stored. */
export interface UserLinkResponse {
  user: UserDto;
  link: string;
  purpose: 'invite' | 'reset';
  expires_at: string;
}

export interface LinkInfoResponse {
  purpose: 'invite' | 'reset';
  organisation: string;
  email: string;
  full_name: string;
  expires_at: string;
}
