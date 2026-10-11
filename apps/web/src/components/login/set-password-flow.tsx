'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Hide, Lock, Show } from 'react-iconly';
import { NewPassword, type LinkInfoResponse } from '@lendgrid/schemas';
import { api, ApiError } from '@/lib/api';
import { Alert, Field, PrimaryButton, Spinner } from '../ui';

const ORG_KEY = 'lendgrid.organisation';

type State =
  | { kind: 'checking' }
  | { kind: 'invalid'; title: string; detail?: string | undefined }
  | { kind: 'ready'; token: string; info: LinkInfoResponse }
  | { kind: 'done'; email: string; organisation: string | null };

/** Invite or reset link: shows whose account it is, then sets the password. */
export function SetPasswordFlow() {
  const [state, setState] = useState<State>({ kind: 'checking' });
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const token = window.location.hash.replace(/^#/, '');
    // Drop the token from the address bar and history straight away.
    window.history.replaceState(null, '', window.location.pathname);
    if (!token) {
      setState({ kind: 'invalid', title: 'This link is incomplete', detail: 'Open the full link your admin sent you.' });
      return;
    }
    api<LinkInfoResponse>('/auth/link/inspect', { method: 'POST', body: { token } })
      .then((info) => setState({ kind: 'ready', token, info }))
      .catch((e: unknown) =>
        setState({
          kind: 'invalid',
          title: e instanceof ApiError ? e.problem.title : 'This link does not work',
          detail: e instanceof ApiError ? e.problem.detail : undefined,
        }),
      );
  }, []);

  if (state.kind === 'checking') {
    return (
      <div className="grid place-items-center py-16 text-forest-700">
        <Spinner className="size-6" />
      </div>
    );
  }
  if (state.kind === 'invalid') {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold tracking-tight">Set your password</h1>
        <Alert tone="danger" title={state.title}>
          {state.detail}
        </Alert>
        <Link href="/login" className="text-sm font-semibold text-forest-700">
          Go to sign in
        </Link>
      </div>
    );
  }
  if (state.kind === 'done') {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold tracking-tight">Password set</h1>
        <Alert tone="info" title="You can sign in now.">
          Use {state.email}
          {state.organisation ? (
            <>
              {' '}
              with organisation code <b>{state.organisation}</b>
            </>
          ) : null}
          .
        </Alert>
        <Link href="/login" className="inline-flex h-12 w-full items-center justify-center rounded-xl bg-forest-800 font-semibold text-white">
          Go to sign in
        </Link>
      </div>
    );
  }

  const ready = state;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = NewPassword.safeParse(password);
    if (!parsed.success) {
      setError(parsed.error.issues[0]!.message);
      return;
    }
    if (password !== confirm) {
      setError('The two passwords do not match');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ organisation_slug: string | null; email: string }>('/auth/link/set-password', {
        method: 'POST',
        body: { token: ready.token, password },
      });
      try {
        if (res.organisation_slug) localStorage.setItem(ORG_KEY, res.organisation_slug);
      } catch {
        /* remembering the organisation is best-effort */
      }
      setState({ kind: 'done', email: res.email, organisation: res.organisation_slug });
    } catch (err) {
      setError(err instanceof ApiError ? `${err.problem.title}${err.problem.detail ? `. ${err.problem.detail}` : ''}` : 'Could not set the password');
    } finally {
      setBusy(false);
    }
  };

  const toggle = (
    <button type="button" onClick={() => setShow((s) => !s)} aria-label={show ? 'Hide password' : 'Show password'} className="iconly rounded-lg p-2 text-muted hover:text-ink">
      {show ? <Hide size="small" /> : <Show size="small" />}
    </button>
  );
  return (
    <form onSubmit={submit} className="space-y-5" noValidate>
      <div>
        <h1 className="text-2xl font-bold tracking-tight">
          {ready.info.purpose === 'invite' ? `Welcome, ${ready.info.full_name.split(' ')[0]}` : 'Choose a new password'}
        </h1>
        <p className="mt-1 text-sm text-muted">
          {ready.info.purpose === 'invite'
            ? `You have been invited to ${ready.info.organisation} on LendGrid.`
            : `For ${ready.info.email} at ${ready.info.organisation}.`}{' '}
          Use at least 12 characters; a few unrelated words are easy to remember and hard to guess.
        </p>
      </div>
      {error ? <Alert tone="danger" title={error} /> : null}
      <Field
        label="New password"
        icon={<Lock size="small" />}
        type={show ? 'text' : 'password'}
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        trailing={toggle}
      />
      <Field
        label="Type it again"
        icon={<Lock size="small" />}
        type={show ? 'text' : 'password'}
        autoComplete="new-password"
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
      />
      <PrimaryButton type="submit" loading={busy} arrow>
        Set password
      </PrimaryButton>
    </form>
  );
}
