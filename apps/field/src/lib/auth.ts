import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import type { LoginResponse, TokenResponse } from '@lendgrid/schemas';

/** API origin: EXPO_PUBLIC_API_URL, or app.json extra.apiUrl (10.0.2.2 is the host machine from the Android emulator). */
export const API_URL = (process.env.EXPO_PUBLIC_API_URL ?? (Constants.expoConfig?.extra?.apiUrl as string | undefined) ?? '').replace(/\/$/, '');

const REFRESH_KEY = 'lg.refresh';
const ORG_KEY = 'lg.org';

let access: { token: string; expiresAt: number } | null = null;
let refreshing: Promise<string | null> | null = null;

export class AuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${API_URL}/v1${path}`, {
    method: 'POST',
    // X-Client: field → the refresh token comes back in the body (stored in the OS keystore), not as a cookie.
    headers: { 'Content-Type': 'application/json', 'X-Client': 'field' },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { code?: string; title?: string; detail?: string };
  if (!res.ok) throw new AuthError(data.code ?? 'HTTP_ERROR', data.detail ?? data.title ?? `HTTP ${res.status}`);
  return data;
}

async function remember(t: TokenResponse): Promise<string> {
  access = { token: t.access_token, expiresAt: Date.now() + (t.expires_in - 60) * 1000 };
  if (t.refresh_token) await SecureStore.setItemAsync(REFRESH_KEY, t.refresh_token);
  return t.access_token;
}

export async function login(organisation: string, email: string, password: string): Promise<void> {
  const r = await post<LoginResponse>('/auth/login', { organisation, email, password });
  // Field staff roles do not require TOTP; privileged roles use the back office instead.
  if (r.status === 'mfa_required') throw new AuthError('MFA_REQUIRED', 'This account needs two-step verification. Use the web back office.');
  await remember(r);
  await SecureStore.setItemAsync(ORG_KEY, organisation);
}

/** A valid access token, refreshing with the stored refresh token when needed. Null when signed out. */
export async function accessToken(): Promise<string | null> {
  if (access && access.expiresAt > Date.now()) return access.token;
  refreshing ??= (async () => {
    const refresh = await SecureStore.getItemAsync(REFRESH_KEY);
    if (!refresh) return null;
    try {
      return await remember(await post<TokenResponse>('/auth/refresh', { refresh_token: refresh }));
    } catch (err) {
      // Offline: keep the refresh token and let the app work locally. Revoked: sign out.
      if (err instanceof AuthError) await signOutLocal();
      return null;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

export async function hasSession(): Promise<boolean> {
  return (await SecureStore.getItemAsync(REFRESH_KEY)) !== null;
}

export async function signOutLocal(): Promise<void> {
  access = null;
  await SecureStore.deleteItemAsync(REFRESH_KEY);
}

export async function lastOrganisation(): Promise<string> {
  return (await SecureStore.getItemAsync(ORG_KEY)) ?? '';
}
