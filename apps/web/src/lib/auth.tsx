'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { MeResponse, TokenResponse } from '@lendgrid/schemas';
import { api } from './api';

interface AuthState {
  /** Access token, kept in memory only; the refresh token lives in an httpOnly cookie. */
  token: string | null;
  mfaEnrollmentRequired: boolean;
  setSession(tokens: TokenResponse): void;
  /** Uses the refresh cookie to get a fresh access token. Resolves null when there is no session. */
  refresh(): Promise<string | null>;
  me(): Promise<MeResponse>;
  logout(): Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [token, setToken] = useState<string | null>(null);
  const [mfaEnrollmentRequired, setMfaEnrollmentRequired] = useState(false);
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inflight = useRef<Promise<string | null> | null>(null);

  const refresh = useCallback((): Promise<string | null> => {
    // Collapse concurrent callers into one request so a single tab never races itself.
    inflight.current ??= api<TokenResponse>('/auth/refresh', { method: 'POST' })
      .then((t) => {
        setSessionRef.current(t);
        return t.access_token;
      })
      .catch(() => {
        setToken(null);
        return null;
      })
      .finally(() => {
        inflight.current = null;
      });
    return inflight.current;
  }, []);

  const setSession = useCallback(
    (t: TokenResponse) => {
      setToken(t.access_token);
      setMfaEnrollmentRequired(t.mfa_enrollment_required);
      clearTimeout(expiryTimer.current);
      // Refresh a minute before the 15-minute access token expires.
      expiryTimer.current = setTimeout(() => void refresh(), Math.max(10, t.expires_in - 60) * 1000);
    },
    [refresh],
  );
  const setSessionRef = useRef(setSession);
  setSessionRef.current = setSession;

  useEffect(() => () => clearTimeout(expiryTimer.current), []);

  const me = useCallback(async () => {
    const current = token ?? (await refresh());
    if (!current) throw new Error('Not signed in');
    return api<MeResponse>('/me', { token: current });
  }, [token, refresh]);

  const logout = useCallback(async () => {
    clearTimeout(expiryTimer.current);
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    setToken(null);
    setMfaEnrollmentRequired(false);
  }, []);

  const value = useMemo(
    () => ({ token, mfaEnrollmentRequired, setSession, refresh, me, logout }),
    [token, mfaEnrollmentRequired, setSession, refresh, me, logout],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
