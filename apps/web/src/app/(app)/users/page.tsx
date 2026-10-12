'use client';

import { useCallback, useEffect, useState } from 'react';
import type { RoleAssignment, UserDto, UserLinkResponse, UsersResponse } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';

const STATUS: Record<UserDto['status'], string> = { invited: 'Invited', active: 'Active', locked: 'Locked', disabled: 'Disabled' };
const errorText = (e: unknown) => (e instanceof ApiError ? `${e.problem.title}${e.problem.detail ? `. ${e.problem.detail}` : ''}` : 'Something went wrong');

type Confirm = { user: UserDto; kind: 'disable' | 'mfa-reset' } | null;

/** Staff accounts: invite, roles per branch, disable/enable, unlock, invite or reset links, lost-phone MFA reset. */
export default function UsersPage() {
  const { call, can, me } = useSession();
  const [data, setData] = useState<UsersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<UserLinkResponse | null>(null);
  const [editing, setEditing] = useState<UserDto | 'new' | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => call<UsersResponse>('/users').then(setData).catch((e: unknown) => setError(errorText(e))), [call]);
  useEffect(() => {
    if (can('user.manage')) void load();
  }, [can, load]);

  if (!can('user.manage')) return <Alert tone="warn" title="You don't have permission to manage users." />;

  const replace = (u: UserDto) => setData((d) => (d ? { ...d, data: d.data.map((x) => (x.id === u.id ? u : x)) } : d));
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const action = (u: UserDto, kind: 'enable' | 'unlock' | 'disable' | 'mfa-reset') =>
    run(async () => {
      replace(await call<UserDto>(`/users/${u.id}/${kind}`, { method: 'POST' }));
      setConfirm(null);
    });
  const newLink = (u: UserDto) => run(async () => setLink(await call<UserLinkResponse>(`/users/${u.id}/link`, { method: 'POST' })));

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Users</h1>
          <p className="mt-1 text-sm text-muted">Staff who can sign in to {me.tenant.name}. Invite someone, then send them the link: they choose their own password.</p>
        </div>
        <button type="button" onClick={() => { setEditing('new'); setLink(null); }} className="h-10 rounded-lg bg-forest-800 px-4 text-sm font-semibold text-white hover:bg-forest-700">
          Invite user
        </button>
      </div>

      <div className="mt-4 space-y-3">
        {error ? <Alert tone="danger" title={error} /> : null}
        {link ? <LinkPanel link={link} onClose={() => setLink(null)} /> : null}
        {confirm ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gold-400/50 bg-warn-soft px-4 py-3 text-sm text-warn">
            <span>
              {confirm.kind === 'disable'
                ? `${confirm.user.full_name} is signed out everywhere at once and can't sign in until enabled again.`
                : `${confirm.user.full_name}'s authenticator is removed and they're signed out. If their role needs two-step verification, they set it up again at their next sign-in.`}
            </span>
            <span className="flex gap-2">
              <button type="button" onClick={() => setConfirm(null)} className="h-9 rounded-lg border border-line-strong px-3 font-semibold text-ink hover:bg-canvas">Cancel</button>
              <button type="button" disabled={busy} onClick={() => action(confirm.user, confirm.kind)} className="h-9 rounded-lg bg-danger px-3 font-semibold text-white disabled:opacity-60">
                {confirm.kind === 'disable' ? 'Yes, disable' : 'Yes, reset'}
              </button>
            </span>
          </div>
        ) : null}
        {editing && data ? (
          <UserEditor
            data={data}
            user={editing === 'new' ? null : editing}
            busy={busy}
            onCancel={() => setEditing(null)}
            onInvite={(body) => run(async () => {
              const res = await call<UserLinkResponse>('/users', { method: 'POST', body });
              setData((d) => (d ? { ...d, data: [...d.data, res.user].sort((a, b) => a.full_name.localeCompare(b.full_name)) } : d));
              setLink(res);
              setEditing(null);
            })}
            onSaveRoles={(u, roles) => run(async () => {
              replace(await call<UserDto>(`/users/${u.id}/roles`, { method: 'PUT', body: { roles } }));
              setEditing(null);
            })}
          />
        ) : null}
      </div>

      {!data ? (
        <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-2xl border border-line bg-surface">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="border-b border-line text-xs uppercase tracking-wider text-muted">
              <tr>
                <th className="px-4 py-3 font-semibold">Name</th>
                <th className="px-4 py-3 font-semibold">Roles</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold">Last sign-in</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {data.data.map((u) => {
                const self = u.id === me.id;
                return (
                  <tr key={u.id} className={u.status === 'disabled' ? 'text-muted' : ''}>
                    <td className="px-4 py-3">
                      <span className="font-semibold">{u.full_name}</span>{self ? <span className="ml-1.5 text-xs text-muted">(you)</span> : null}
                      <div className="text-xs text-muted">{u.email}</div>
                    </td>
                    <td className="px-4 py-3">
                      {u.roles.map((r) => (
                        <span key={`${r.role_id}${r.branch_id}`} className="mb-1 mr-1 inline-block rounded-md bg-forest-50 px-2 py-0.5 text-xs font-semibold text-forest-800">
                          {r.role}{r.branch ? ` · ${r.branch}` : ''}
                        </span>
                      ))}
                    </td>
                    <td className="px-4 py-3">
                      {STATUS[u.status]}
                      {u.locked_until ? <div className="text-xs font-semibold text-danger">Locked until {new Date(u.locked_until).toLocaleTimeString()}</div> : null}
                      {u.status === 'active' ? <div className="text-xs text-muted">{u.mfa_enabled ? 'Two-step on' : 'Two-step off'}</div> : null}
                    </td>
                    <td className="px-4 py-3">{u.last_login_at ? formatDate(u.last_login_at) : 'Never'}</td>
                    <td className="px-4 py-3 text-right">
                      {self ? (
                        <span className="text-xs text-muted">Another admin changes your account</span>
                      ) : (
                        <span className="inline-flex flex-wrap justify-end gap-1">
                          {u.status !== 'disabled' ? <Btn onClick={() => { setEditing(u); setLink(null); }}>Roles</Btn> : null}
                          {u.status === 'invited' ? <Btn onClick={() => newLink(u)}>New invite link</Btn> : null}
                          {u.status === 'active' ? <Btn onClick={() => newLink(u)}>Reset password</Btn> : null}
                          {u.locked_until ? <Btn onClick={() => action(u, 'unlock')}>Unlock</Btn> : null}
                          {u.mfa_enabled ? <Btn tone="warn" onClick={() => setConfirm({ user: u, kind: 'mfa-reset' })}>Reset two-step</Btn> : null}
                          {u.status === 'disabled'
                            ? <Btn onClick={() => action(u, 'enable')}>Enable</Btn>
                            : <Btn tone="danger" onClick={() => setConfirm({ user: u, kind: 'disable' })}>Disable</Btn>}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Btn({ children, onClick, tone }: { children: string; onClick(): void; tone?: 'warn' | 'danger' }) {
  const color = tone === 'danger' ? 'text-danger hover:bg-danger-soft' : tone === 'warn' ? 'text-warn hover:bg-warn-soft' : 'text-forest-700 hover:bg-forest-50';
  return <button type="button" onClick={onClick} className={`rounded-lg px-2 py-1 text-xs font-semibold ${color}`}>{children}</button>;
}

/** Shown once: the link is not stored anywhere readable, so the admin copies it now and sends it (WhatsApp, in person). */
function LinkPanel({ link, onClose }: { link: UserLinkResponse; onClose(): void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link.link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="rounded-xl border border-forest-100 bg-forest-50 px-4 py-3 text-sm text-forest-800" role="status">
      <p className="font-semibold">
        {link.purpose === 'invite' ? `Invite link for ${link.user.full_name}` : `Password reset link for ${link.user.full_name}`}
      </p>
      <p className="mt-0.5">
        Send it to them privately. It works once and expires {formatDate(link.expires_at)}. This is the only time it is shown; you can always make a new one.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <input readOnly value={link.link} onFocus={(e) => e.currentTarget.select()} className="h-10 min-w-0 flex-1 rounded-lg border border-forest-100 bg-white px-3 font-mono text-xs text-ink" aria-label="Link" />
        <button type="button" onClick={copy} className="h-10 rounded-lg bg-forest-800 px-3 font-semibold text-white">{copied ? 'Copied' : 'Copy'}</button>
        <button type="button" onClick={onClose} className="h-10 rounded-lg px-3 font-semibold hover:bg-white/60">Done</button>
      </div>
    </div>
  );
}

function UserEditor(props: {
  data: UsersResponse;
  user: UserDto | null;
  busy: boolean;
  onCancel(): void;
  onInvite(body: { email: string; full_name: string; roles: RoleAssignment[] }): void;
  onSaveRoles(user: UserDto, roles: RoleAssignment[]): void;
}) {
  const { data, user } = props;
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [rows, setRows] = useState<RoleAssignment[]>(
    user ? user.roles.map((r) => ({ role_id: r.role_id, branch_id: r.branch_id })) : [{ role_id: data.roles.find((r) => r.name === 'Loan Officer')?.id ?? data.roles[0]!.id, branch_id: null }],
  );
  const set = (i: number, patch: Partial<RoleAssignment>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const input = 'h-10 rounded-lg border border-line-strong bg-surface px-3 text-sm';

  return (
    <div className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="font-semibold">{user ? `Roles for ${user.full_name}` : 'Invite a user'}</h2>
      {!user ? (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="text-sm font-semibold">Full name<input value={name} onChange={(e) => setName(e.target.value)} className={`${input} mt-1 block w-full font-normal`} /></label>
          <label className="text-sm font-semibold">Work email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className={`${input} mt-1 block w-full font-normal`} /></label>
        </div>
      ) : null}
      <p className="mt-4 text-sm font-semibold">Roles</p>
      <p className="text-xs text-muted">A role can apply to one branch or to all. Admin, Finance and Credit Analyst must use two-step verification.</p>
      <div className="mt-2 space-y-2">
        {rows.map((r, i) => (
          <div key={i} className="flex flex-wrap gap-2">
            <select aria-label="Role" value={r.role_id} onChange={(e) => set(i, { role_id: e.target.value })} className={input}>
              {data.roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
            </select>
            <select aria-label="Branch" value={r.branch_id ?? ''} onChange={(e) => set(i, { branch_id: e.target.value || null })} className={input}>
              <option value="">All branches</option>
              {data.branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
            </select>
            {rows.length > 1 ? <button type="button" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))} className="rounded-lg px-2 text-xs font-semibold text-danger hover:bg-danger-soft">Remove</button> : null}
          </div>
        ))}
        <button type="button" onClick={() => setRows((rs) => [...rs, { role_id: data.roles[0]!.id, branch_id: null }])} className="rounded-lg px-2 py-1 text-xs font-semibold text-forest-700 hover:bg-forest-50">+ Add a role</button>
      </div>
      <div className="mt-4 flex gap-2">
        <button
          type="button"
          disabled={props.busy || (!user && (!email.trim() || name.trim().length < 2))}
          onClick={() => (user ? props.onSaveRoles(user, rows) : props.onInvite({ email: email.trim(), full_name: name.trim(), roles: rows }))}
          className="h-10 rounded-lg bg-forest-800 px-4 text-sm font-semibold text-white hover:bg-forest-700 disabled:opacity-60"
        >
          {user ? 'Save roles' : 'Invite and get link'}
        </button>
        <button type="button" onClick={props.onCancel} className="h-10 rounded-lg border border-line-strong px-4 text-sm font-semibold hover:bg-canvas">Cancel</button>
      </div>
    </div>
  );
}
