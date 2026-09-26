'use client';

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useRouter } from 'next/navigation';
import { QRCodeSVG } from 'qrcode.react';
import { ArrowLeft, Danger, Hide, Lock, Message, Paper, ShieldDone, Show, TickSquare, Work } from 'react-iconly';
import {
  LoginRequest,
  type LoginResponse,
  type MfaSetupResponse,
  type TokenResponse,
} from '@lendgrid/schemas';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { formatClock, useCountdown } from '@/lib/use-countdown';
import { Alert, Field, GhostButton, PrimaryButton, Spinner } from '../ui';
import { OtpInput } from './otp-input';

type Step =
  | { kind: 'credentials' }
  | { kind: 'mfa'; mfaToken: string; expiresAt: number }
  | { kind: 'enroll'; token: string }
  | { kind: 'done' };

interface Banner {
  tone: 'danger' | 'warn' | 'info';
  title: string;
  detail?: string | undefined;
}

const ORG_KEY = 'lendgrid.organisation';
const readStoredOrg = () => {
  try {
    return localStorage.getItem(ORG_KEY) ?? '';
  } catch {
    return '';
  }
};
const storeOrg = (org: string | null) => {
  try {
    if (org) localStorage.setItem(ORG_KEY, org);
    else localStorage.removeItem(ORG_KEY);
  } catch {
    /* storage unavailable (private mode): remembering is best-effort */
  }
};

const bannerFrom = (err: unknown): Banner => {
  if (err instanceof ApiError) return { tone: 'danger', title: err.problem.title, detail: err.problem.detail };
  return { tone: 'danger', title: 'Something went wrong', detail: 'Please try again.' };
};

export function LoginFlow() {
  const router = useRouter();
  const auth = useAuth();
  const [step, setStep] = useState<Step>({ kind: 'credentials' });
  const [checkingSession, setCheckingSession] = useState(true);
  // Carried back to the credentials step when a later step ends in a lockout or timeout.
  const [carryBanner, setCarryBanner] = useState<{ banner: Banner; lockedUntil: number | null } | null>(null);

  // Already signed in (refresh cookie still valid)? Skip the form.
  useEffect(() => {
    let cancelled = false;
    api<TokenResponse>('/auth/refresh', { method: 'POST' })
      .then((t) => {
        if (cancelled) return;
        auth.setSession(t);
        if (t.mfa_enrollment_required) setStep({ kind: 'enroll', token: t.access_token });
        else router.replace('/dashboard');
      })
      .catch(() => undefined)
      .finally(() => !cancelled && setCheckingSession(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const authenticated = (t: TokenResponse) => {
    auth.setSession(t);
    if (t.mfa_enrollment_required) setStep({ kind: 'enroll', token: t.access_token });
    else setStep({ kind: 'done' });
  };

  useEffect(() => {
    if (step.kind !== 'done') return;
    const id = setTimeout(() => router.replace('/dashboard'), 1100);
    return () => clearTimeout(id);
  }, [step.kind, router]);

  const backToCredentials = (banner?: Banner, lockedUntil: number | null = null) => {
    setCarryBanner(banner ? { banner, lockedUntil } : null);
    setStep({ kind: 'credentials' });
  };

  if (checkingSession) {
    return (
      <div className="grid place-items-center py-24 text-forest-700" aria-live="polite">
        <Spinner className="size-7" />
        <span className="sr-only">Checking your session…</span>
      </div>
    );
  }

  return (
    <div key={step.kind} className="animate-rise">
      {step.kind === 'credentials' && (
        <CredentialsStep
          initial={carryBanner}
          onMfa={(mfaToken, expiresIn) => setStep({ kind: 'mfa', mfaToken, expiresAt: Date.now() + expiresIn * 1000 })}
          onAuthenticated={authenticated}
        />
      )}
      {step.kind === 'mfa' && (
        <MfaStep
          mfaToken={step.mfaToken}
          expiresAt={step.expiresAt}
          onAuthenticated={authenticated}
          onBack={backToCredentials}
        />
      )}
      {step.kind === 'enroll' && <EnrollStep token={step.token} onEnabled={authenticated} />}
      {step.kind === 'done' && <DoneStep />}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ */

function StepHeader({ icon, title, subtitle }: { icon?: React.ReactNode; title: string; subtitle: React.ReactNode }) {
  return (
    <header className="mb-7">
      {icon ? (
        <span className="iconly mb-5 grid size-12 place-items-center rounded-2xl bg-forest-50 text-forest-700 ring-1 ring-forest-100">
          {icon}
        </span>
      ) : null}
      <h2 className="text-[1.65rem] font-bold tracking-tight text-ink">{title}</h2>
      <p className="mt-1.5 text-[15px] leading-relaxed text-muted">{subtitle}</p>
    </header>
  );
}

type FieldName = 'organisation' | 'email' | 'password';

function CredentialsStep({
  initial,
  onMfa,
  onAuthenticated,
}: {
  initial: { banner: Banner; lockedUntil: number | null } | null;
  onMfa(token: string, expiresIn: number): void;
  onAuthenticated(t: TokenResponse): void;
}) {
  const [values, setValues] = useState<Record<FieldName, string>>({ organisation: '', email: '', password: '' });
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const [remember, setRemember] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [banner, setBanner] = useState<Banner | null>(initial?.banner ?? null);
  const [shakeKey, setShakeKey] = useState(0);
  const [lockedUntil, setLockedUntil] = useState<number | null>(initial?.lockedUntil ?? null);
  const lockSeconds = useCountdown(lockedUntil);
  const locked = lockSeconds > 0;
  const refs = { organisation: useRef<HTMLInputElement>(null), email: useRef<HTMLInputElement>(null), password: useRef<HTMLInputElement>(null) };

  useEffect(() => {
    const stored = readStoredOrg();
    setValues((v) => ({ ...v, organisation: stored }));
    (stored ? refs.email : refs.organisation).current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // When a lockout ends, clear its banner so the form feels usable again.
  useEffect(() => {
    if (lockedUntil && !locked) {
      setLockedUntil(null);
      setBanner({ tone: 'info', title: 'You can try again now' });
    }
  }, [locked, lockedUntil]);

  const validateField = (name: FieldName, value: string) => {
    const result = LoginRequest.shape[name].safeParse(value);
    return result.success ? undefined : result.error.issues[0]?.message;
  };

  const update = (name: FieldName, value: string) => {
    setValues((v) => ({ ...v, [name]: value }));
    // Re-validate live only once a field is showing an error, so users aren't nagged while typing.
    if (errors[name]) setErrors((e) => ({ ...e, [name]: validateField(name, value) }));
  };

  const blur = (name: FieldName) => {
    if (values[name]) setErrors((e) => ({ ...e, [name]: validateField(name, values[name]) }));
  };

  const trackCaps = (e: KeyboardEvent<HTMLInputElement>) => setCapsLock(e.getModifierState('CapsLock'));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (locked || submitting) return;
    const parsed = LoginRequest.safeParse(values);
    if (!parsed.success) {
      const next: Partial<Record<FieldName, string>> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as FieldName;
        next[key] ??= issue.message;
      }
      setErrors(next);
      const first = (['organisation', 'email', 'password'] as const).find((k) => next[k]);
      if (first) refs[first].current?.focus();
      return;
    }

    setSubmitting(true);
    setBanner(null);
    try {
      const res = await api<LoginResponse>('/auth/login', { method: 'POST', body: parsed.data });
      storeOrg(remember ? parsed.data.organisation : null);
      if (res.status === 'mfa_required') onMfa(res.mfa_token, res.expires_in);
      else onAuthenticated(res);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'ACCOUNT_LOCKED' || err.code === 'RATE_LIMITED') && err.retryAfter) {
        setLockedUntil(Date.now() + err.retryAfter * 1000);
        setBanner({ tone: 'warn', title: err.problem.title });
      } else {
        setBanner(bannerFrom(err));
        setShakeKey((k) => k + 1);
        if (err instanceof ApiError && err.code === 'INVALID_CREDENTIALS') {
          setValues((v) => ({ ...v, password: '' }));
          refs.password.current?.focus();
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  const fillDemo = (organisation: string, email: string) => {
    setValues({ organisation, email, password: 'lendgrid-dev-only' });
    setErrors({});
    setBanner(null);
    refs.password.current?.focus();
  };

  return (
    <form onSubmit={submit} noValidate>
      <StepHeader title="Sign in" subtitle="Welcome back. Use the organisation code from your administrator." />

      {banner ? (
        <div className="mb-5">
          <Alert tone={banner.tone} title={banner.title} shakeKey={shakeKey}>
            {locked ? (
              <>
                Try again in <span className="font-mono font-semibold tabular-nums">{formatClock(lockSeconds)}</span>.
              </>
            ) : (
              banner.detail
            )}
          </Alert>
        </div>
      ) : null}

      <div className="space-y-4">
        <Field
          ref={refs.organisation}
          label="Organisation code"
          hint="e.g. harare"
          icon={<Work />}
          name="organisation"
          autoComplete="organization"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="your-organisation"
          value={values.organisation}
          error={errors.organisation}
          onChange={(e) => update('organisation', e.target.value)}
          onBlur={() => blur('organisation')}
        />
        <Field
          ref={refs.email}
          label="Work email"
          icon={<Message />}
          name="email"
          type="email"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="you@lender.co.zw"
          value={values.email}
          error={errors.email}
          onChange={(e) => update('email', e.target.value)}
          onBlur={() => blur('email')}
        />
        <Field
          ref={refs.password}
          label="Password"
          icon={<Lock />}
          name="password"
          type={showPassword ? 'text' : 'password'}
          autoComplete="current-password"
          placeholder="••••••••••"
          value={values.password}
          error={errors.password}
          onChange={(e) => update('password', e.target.value)}
          onBlur={() => blur('password')}
          onKeyDown={trackCaps}
          onKeyUp={trackCaps}
          trailing={
            <button
              type="button"
              onClick={() => setShowPassword((s) => !s)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              aria-pressed={showPassword}
              className="iconly grid size-9 place-items-center rounded-lg text-muted transition hover:bg-canvas hover:text-ink focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-forest-600/25"
            >
              {showPassword ? <Hide size="small" /> : <Show size="small" />}
            </button>
          }
          below={
            capsLock ? (
              <p className="mt-1.5 flex animate-rise items-center gap-1.5 text-[13px] font-medium text-warn">
                <span className="iconly">
                  <Danger size="small" set="bold" />
                </span>
                Caps Lock is on
              </p>
            ) : null
          }
        />
      </div>

      <label className="mt-5 flex w-fit cursor-pointer select-none items-center gap-2.5 text-sm text-ink-soft">
        <input
          type="checkbox"
          checked={remember}
          onChange={(e) => setRemember(e.target.checked)}
          className="size-4 rounded border-line-strong accent-forest-700"
        />
        Remember organisation on this device
      </label>

      <PrimaryButton type="submit" loading={submitting} disabled={locked} arrow className="mt-6">
        {submitting ? 'Signing in…' : locked ? `Locked · ${formatClock(lockSeconds)}` : 'Sign in'}
      </PrimaryButton>

      <p className="mt-5 text-center text-sm text-muted">
        Forgot your password? Ask your organisation&apos;s LendGrid administrator to reset it.
      </p>

      {process.env.NODE_ENV === 'development' ? (
        <div className="mt-8 rounded-xl border border-dashed border-line-strong p-3.5">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">Demo accounts (dev only)</p>
          <div className="flex flex-wrap gap-2">
            {[
              ['harare', 'officer@harare.demo', 'Loan officer'],
              ['harare', 'admin@harare.demo', 'Admin · sets up 2FA'],
              ['byo', 'officer@byo.demo', 'Officer · Bulawayo'],
            ].map(([org, email, label]) => (
              <button
                key={email}
                type="button"
                onClick={() => fillDemo(org!, email!)}
                className="rounded-lg bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink-soft ring-1 ring-line transition hover:bg-forest-50 hover:text-forest-800 hover:ring-forest-100"
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </form>
  );
}

/* ------------------------------------------------------------------------------------------------ */

function MfaStep({
  mfaToken,
  expiresAt,
  onAuthenticated,
  onBack,
}: {
  mfaToken: string;
  expiresAt: number;
  onAuthenticated(t: TokenResponse): void;
  onBack(banner?: Banner, lockedUntil?: number | null): void;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const left = useCountdown(expiresAt);

  useEffect(() => {
    if (left === 0) onBack({ tone: 'info', title: 'Sign-in timed out', detail: 'For your security, enter your password again.' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left]);

  const verify = async (value: string) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      onAuthenticated(await api<TokenResponse>('/auth/mfa/verify', { method: 'POST', body: { mfa_token: mfaToken, code: value } }));
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'ACCOUNT_LOCKED' || err.code === 'RATE_LIMITED') && err.retryAfter) {
        onBack({ tone: 'warn', title: err.problem.title }, Date.now() + err.retryAfter * 1000);
        return;
      }
      if (err instanceof ApiError && err.code === 'UNAUTHENTICATED') {
        onBack({ tone: 'info', title: 'Sign-in timed out', detail: 'For your security, enter your password again.' });
        return;
      }
      setError(err instanceof ApiError ? (err.problem.detail ?? err.problem.title) : 'Something went wrong. Try again.');
      setAttempt((a) => a + 1);
      setCode('');
    } finally {
      setSubmitting(false);
    }
  };

  const urgent = left <= 60;
  return (
    <div>
      <StepHeader
        icon={<ShieldDone set="bulk" primaryColor="#175a44" secondaryColor="#23906a" />}
        title="Two-step verification"
        subtitle="Open your authenticator app and enter the 6-digit code for LendGrid."
      />
      <OtpInput
        key={attempt}
        value={code}
        onChange={(v) => {
          setCode(v);
          if (error) setError(null);
        }}
        onComplete={verify}
        disabled={submitting}
        invalid={attempt > 0 && !code}
        autoFocus
      />
      <div className="mt-3 flex min-h-5 items-center justify-between text-[13px]" aria-live="polite">
        {error ? <span className="font-medium text-danger">{error}</span> : submitting ? <span className="text-muted">Checking…</span> : <span />}
        <span className={`font-mono tabular-nums ${urgent ? 'font-semibold text-warn' : 'text-muted'}`}>{formatClock(left)}</span>
      </div>

      <PrimaryButton type="button" className="mt-6" loading={submitting} disabled={code.length < 6} onClick={() => void verify(code)}>
        Verify
      </PrimaryButton>
      <div className="mt-4 flex justify-center">
        <GhostButton onClick={() => onBack()}>
          <span className="iconly">
            <ArrowLeft size="small" />
          </span>
          Use a different account
        </GhostButton>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ */

function EnrollStep({ token, onEnabled }: { token: string; onEnabled(t: TokenResponse): void }) {
  const [setup, setSetup] = useState<MfaSetupResponse | null>(null);
  const [loadError, setLoadError] = useState<Banner | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const started = useRef(false);

  const start = () => {
    setLoadError(null);
    api<MfaSetupResponse>('/auth/mfa/setup', { method: 'POST', token })
      .then(setSetup)
      .catch((err) => setLoadError(bannerFrom(err)));
  };

  useEffect(() => {
    // Strict Mode mounts twice in dev; a second setup call would replace the secret just shown.
    if (started.current) return;
    started.current = true;
    start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copy = async () => {
    if (!setup) return;
    try {
      await navigator.clipboard.writeText(setup.secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* clipboard blocked; the key is visible to copy by hand */
    }
  };

  const enable = async (value: string) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      onEnabled(await api<TokenResponse>('/auth/mfa/enable', { method: 'POST', token, body: { code: value } }));
    } catch (err) {
      setError(err instanceof ApiError ? (err.problem.detail ?? err.problem.title) : 'Something went wrong. Try again.');
      setAttempt((a) => a + 1);
      setCode('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      <StepHeader
        icon={<ShieldDone set="bulk" primaryColor="#175a44" secondaryColor="#23906a" />}
        title="Protect your account"
        subtitle="Your role can approve loans and move money, so LendGrid needs a second step at sign-in. It takes a minute."
      />

      {loadError ? (
        <div className="space-y-4">
          <Alert tone="danger" title={loadError.title}>
            {loadError.detail}
          </Alert>
          <PrimaryButton type="button" onClick={start}>
            Try again
          </PrimaryButton>
        </div>
      ) : (
        <ol className="space-y-6">
          <li className="flex gap-3.5">
            <StepNumber n={1} />
            <p className="pt-0.5 text-sm leading-relaxed text-ink-soft">
              Install an authenticator app such as <b className="font-semibold text-ink">Google Authenticator</b> or{' '}
              <b className="font-semibold text-ink">Microsoft Authenticator</b> on your phone.
            </p>
          </li>
          <li className="flex gap-3.5">
            <StepNumber n={2} />
            <div className="min-w-0 flex-1">
              <p className="pt-0.5 text-sm text-ink-soft">Scan this code in the app.</p>
              <div className="mt-3 flex flex-col gap-4 sm:flex-row sm:items-center">
                <div className="grid size-[148px] shrink-0 place-items-center rounded-2xl border border-line bg-white p-2.5">
                  {setup ? (
                    <QRCodeSVG value={setup.otpauth_url} size={128} level="M" fgColor="#0b3327" className="animate-pop" />
                  ) : (
                    <Spinner className="text-forest-700" />
                  )}
                </div>
                <div className="min-w-0 text-sm">
                  <p className="text-muted">Can&apos;t scan? Enter this key instead:</p>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <code className="break-all rounded-lg bg-canvas px-2.5 py-1.5 font-mono text-[13px] tracking-wider text-ink ring-1 ring-line">
                      {setup ? setup.secret.match(/.{1,4}/g)?.join(' ') : '•••• •••• •••• ••••'}
                    </code>
                    <button
                      type="button"
                      onClick={copy}
                      disabled={!setup}
                      aria-label={copied ? 'Key copied' : 'Copy key'}
                      className={`iconly grid size-9 shrink-0 place-items-center rounded-lg transition focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-forest-600/25
                        ${copied ? 'bg-forest-50 text-forest-700' : 'text-muted hover:bg-canvas hover:text-ink'}`}
                    >
                      {copied ? <TickSquare size="small" set="bold" /> : <Paper size="small" />}
                    </button>
                  </div>
                  <p className="mt-1 h-4 text-xs font-medium text-forest-700" aria-live="polite">
                    {copied ? 'Copied to clipboard' : ''}
                  </p>
                </div>
              </div>
            </div>
          </li>
          <li className="flex gap-3.5">
            <StepNumber n={3} />
            <div className="min-w-0 flex-1">
              <p className="mb-3 pt-0.5 text-sm text-ink-soft">Enter the 6-digit code the app shows.</p>
              <OtpInput
                key={attempt}
                value={code}
                onChange={(v) => {
                  setCode(v);
                  if (error) setError(null);
                }}
                onComplete={enable}
                disabled={!setup || submitting}
                invalid={attempt > 0 && !code}
              />
              <p className="mt-2 min-h-5 text-[13px] font-medium text-danger" aria-live="polite">
                {error}
              </p>
            </div>
          </li>
        </ol>
      )}

      {!loadError ? (
        <PrimaryButton
          type="button"
          className="mt-4"
          loading={submitting}
          disabled={!setup || code.length < 6}
          onClick={() => void enable(code)}
          arrow
        >
          Turn on two-step verification
        </PrimaryButton>
      ) : null}
    </div>
  );
}

function StepNumber({ n }: { n: number }) {
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-full bg-forest-800 text-xs font-bold text-white">{n}</span>
  );
}

/* ------------------------------------------------------------------------------------------------ */

function DoneStep() {
  return (
    <div className="py-10 text-center" aria-live="polite">
      <svg viewBox="0 0 64 64" className="mx-auto size-20 animate-pop" aria-hidden="true">
        <circle cx="32" cy="32" r="30" fill="#eef7f2" stroke="#1d7355" strokeWidth="2.5" />
        <path
          d="M20 33 l8 8 l16 -18"
          fill="none"
          stroke="#175a44"
          strokeWidth="4"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray="48"
          className="animate-draw"
        />
      </svg>
      <h2 className="mt-6 text-2xl font-bold tracking-tight">You&apos;re in</h2>
      <p className="mt-1.5 flex items-center justify-center gap-2 text-muted">
        <Spinner className="size-4" /> Opening your workspace…
      </p>
    </div>
  );
}
