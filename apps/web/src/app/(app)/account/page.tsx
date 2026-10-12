'use client';

import { useState, type FormEvent } from 'react';
import { NewPassword } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Alert } from '@/components/ui';
import { ApiError } from '@/lib/api';

/** The signed-in user's own account: who they are, their roles, and changing their password. */
export default function AccountPage() {
  const { me, call } = useSession();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [msg, setMsg] = useState<{ tone: 'danger' | 'info'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const input = 'mt-1 block h-10 w-full rounded-lg border border-line-strong bg-surface px-3 text-sm font-normal';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = NewPassword.safeParse(next);
    if (!parsed.success) {
      setMsg({ tone: 'danger', text: parsed.error.issues[0]!.message });
      return;
    }
    if (next !== confirm) {
      setMsg({ tone: 'danger', text: 'The two new passwords do not match' });
      return;
    }
    setBusy(true);
    try {
      await call('/auth/password', { method: 'POST', body: { current_password: current, new_password: next } });
      setCurrent('');
      setNext('');
      setConfirm('');
      setMsg({ tone: 'info', text: 'Password changed. You were signed out on your other devices.' });
    } catch (err) {
      setMsg({ tone: 'danger', text: err instanceof ApiError ? `${err.problem.title}${err.problem.detail ? `. ${err.problem.detail}` : ''}` : 'Could not change the password' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1 className="text-2xl font-bold tracking-tight">Your account</h1>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section className="rounded-2xl border border-line bg-surface p-5 text-sm">
          <h2 className="font-semibold">Profile</h2>
          <dl className="mt-3 space-y-2">
            <div><dt className="text-xs text-muted">Name</dt><dd className="font-semibold">{me.full_name}</dd></div>
            <div><dt className="text-xs text-muted">Email</dt><dd>{me.email}</dd></div>
            <div><dt className="text-xs text-muted">Organisation</dt><dd>{me.tenant.name}</dd></div>
            <div><dt className="text-xs text-muted">Roles</dt><dd>{me.roles.join(', ') || 'None'}</dd></div>
            <div><dt className="text-xs text-muted">Two-step verification</dt><dd>{me.mfa_enabled ? 'On' : 'Off'}</dd></div>
          </dl>
          <p className="mt-3 text-xs text-muted">Lost your authenticator phone? Ask an admin to reset two-step verification. Name or role changes also go through an admin.</p>
        </section>
        <form onSubmit={submit} className="rounded-2xl border border-line bg-surface p-5 text-sm" noValidate>
          <h2 className="font-semibold">Change password</h2>
          {msg ? <div className="mt-3"><Alert tone={msg.tone} title={msg.text} /></div> : null}
          <label className="mt-3 block font-semibold">Current password<input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} className={input} /></label>
          <label className="mt-3 block font-semibold">New password<input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} className={input} /></label>
          <label className="mt-3 block font-semibold">New password again<input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} className={input} /></label>
          <p className="mt-2 text-xs text-muted">At least 12 characters. Your other devices are signed out; this one stays signed in.</p>
          <button type="submit" disabled={busy || !current || !next} className="mt-4 h-10 rounded-lg bg-forest-800 px-4 font-semibold text-white disabled:opacity-60">
            Change password
          </button>
        </form>
      </div>
    </>
  );
}
