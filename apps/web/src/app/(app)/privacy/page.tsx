'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  DATA_CATEGORIES, DSR_CHANNELS, DSR_KINDS, type AccessExportDto, type BorrowerSummaryDto, type BreachDto, type DsrDto, type PrivacySettingsDto, type RopaDto,
} from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { errorText, SmallBtn } from '@/components/payments/payment-bits';
import { Alert, Spinner } from '@/components/ui';
import { formatDate } from '@/lib/format';

/** Data protection operations for the DPO (docs/10-DATA-PROTECTION.md). */
const TABS = [
  { key: 'requests', label: 'Data requests' },
  { key: 'breaches', label: 'Breaches' },
  { key: 'ropa', label: 'Record of processing' },
  { key: 'settings', label: 'Settings' },
] as const;
type Tab = (typeof TABS)[number]['key'];

const KIND_LABEL: Record<(typeof DSR_KINDS)[number], string> = {
  access: 'Access (copy of their data)', rectification: 'Correct their data', objection: 'Object to a use', restriction: 'Restrict use', erasure: 'Erase their data',
};
const label = (s: string) => s.replaceAll('_', ' ');
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare' }).format(new Date());
const inputCls = 'mt-1 w-full rounded-xl border border-line-strong bg-surface px-3 py-2 text-sm';

export default function PrivacyPage() {
  const { can } = useSession();
  const [tab, setTab] = useState<Tab>('requests');
  if (!can('privacy.manage')) return <Alert tone="warn" title="Only the data protection officer or an admin can open this page." />;
  return (
    <>
      <h1 className="text-2xl font-bold tracking-tight">Data protection</h1>
      <p className="mt-1 max-w-2xl text-sm text-muted">
        Requests from borrowers about their data, the breach register, and the record of processing for POTRAZ. Deadlines come from the settings tab;
        confirm them with your legal adviser.
      </p>
      <div role="tablist" aria-label="Section" className="mt-6 flex flex-wrap gap-1">
        {TABS.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
            className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition ${tab === t.key ? 'bg-forest-800 text-white' : 'text-ink-soft hover:bg-surface'}`}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="mt-6">
        {tab === 'requests' ? <Requests /> : tab === 'breaches' ? <Breaches /> : tab === 'ropa' ? <Ropa /> : <Settings />}
      </div>
    </>
  );
}

// ---- Data subject requests -------------------------------------------------------------------------------------

function Requests() {
  const { call } = useSession();
  const [status, setStatus] = useState<'open' | 'completed' | 'refused'>('open');
  const [rows, setRows] = useState<DsrDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setRows(null);
    call<{ data: DsrDto[] }>(`/privacy/requests?status=${status}`).then((r) => setRows(r.data)).catch((e: unknown) => setError(errorText(e)));
  }, [call, status]);
  useEffect(load, [load]);

  return (
    <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
      <div className="space-y-3">
        <div className="flex gap-1">
          {(['open', 'completed', 'refused'] as const).map((s) => (
            <button key={s} type="button" onClick={() => setStatus(s)}
              className={`rounded-lg px-2.5 py-1 text-xs font-semibold capitalize ${status === s ? 'bg-forest-800 text-white' : 'text-ink-soft hover:bg-canvas'}`}>{s}</button>
          ))}
        </div>
        {error ? <Alert tone="danger" title={error} /> : null}
        {!rows ? <Spinner className="size-5 text-forest-700" /> : rows.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line-strong bg-surface/60 p-8 text-center text-sm text-muted">No {status} requests.</p>
        ) : rows.map((r) => <RequestCard key={r.id} r={r} onChange={load} />)}
      </div>
      <NewRequest onCreated={() => { setStatus('open'); load(); }} />
    </div>
  );
}

function RequestCard({ r, onChange }: { r: DsrDto; onChange(): void }) {
  const { call, can } = useSession();
  const [outcome, setOutcome] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await fn(); onChange(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const download = () => run(async () => {
    const data = await call<AccessExportDto>(`/privacy/requests/${r.id}/export`, { method: 'POST' });
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `access-request-${r.id.slice(0, 8)}.json` });
    a.click();
    URL.revokeObjectURL(url);
  });
  const close = (status: 'completed' | 'refused') => run(() => call(`/privacy/requests/${r.id}/close`, { method: 'POST', body: { status, outcome } }));

  return (
    <section className={`rounded-2xl border bg-surface p-4 ${r.overdue ? 'border-danger/40' : 'border-line'}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-semibold">{KIND_LABEL[r.kind]}</div>
          <Link href={`/borrowers/${r.borrower.id}`} className="text-sm text-forest-700 hover:underline">{r.borrower.display_name}</Link>
          <span className="text-sm text-muted"> · received {formatDate(r.received_on)} by {r.channel}</span>
        </div>
        <span className={`text-xs font-semibold ${r.overdue ? 'text-danger' : 'text-muted'}`}>{r.status === 'open' ? `${r.overdue ? 'Overdue: was due' : 'Due'} ${formatDate(r.due_on)}` : r.status}</span>
      </div>
      <p className="mt-2 text-sm">{r.details}</p>
      {r.outcome ? <p className="mt-2 text-sm"><span className="font-semibold">Outcome</span> ({r.closed_by}): {r.outcome}</p> : null}
      {error ? <div className="mt-2"><Alert tone="danger" title={error} /></div> : null}
      {r.status === 'open' ? (
        <div className="mt-3 space-y-2">
          {r.kind === 'access' ? (
            <div className="flex flex-wrap items-center gap-2">
              {can('borrower.view_pii') ? <SmallBtn disabled={busy} onClick={download}>Download their data (JSON)</SmallBtn> : <span className="text-xs text-muted">Needs borrower.view_pii to export.</span>}
              {r.exported_at ? <span className="text-xs text-muted">Exported {formatDate(r.exported_at)}</span> : null}
            </div>
          ) : null}
          {r.kind === 'erasure' ? (
            <p className="text-xs text-warn">Erasure is not built yet. If the law requires you to keep the data (for example an active loan or the AML retention period), refuse with that reason; otherwise keep it open.</p>
          ) : null}
          <textarea value={outcome} onChange={(e) => setOutcome(e.target.value)} rows={2} maxLength={2000} placeholder="What you did, or why you refused" className={inputCls} aria-label="Outcome" />
          <div className="flex gap-2">
            {r.kind !== 'erasure' ? <SmallBtn primary disabled={busy || outcome.trim().length < 10} onClick={() => close('completed')}>Mark completed</SmallBtn> : null}
            <SmallBtn danger disabled={busy || outcome.trim().length < 10} onClick={() => close('refused')}>Refuse</SmallBtn>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function NewRequest({ onCreated }: { onCreated(): void }) {
  const { call } = useSession();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<BorrowerSummaryDto[]>([]);
  const [borrower, setBorrower] = useState<BorrowerSummaryDto | null>(null);
  const [kind, setKind] = useState<(typeof DSR_KINDS)[number]>('access');
  const [channel, setChannel] = useState<(typeof DSR_CHANNELS)[number]>('branch');
  const [receivedOn, setReceivedOn] = useState(today());
  const [details, setDetails] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (q.trim().length < 2) { setFound([]); return; }
    const t = setTimeout(() => void call<{ data: BorrowerSummaryDto[] }>(`/borrowers?q=${encodeURIComponent(q.trim())}`).then((r) => setFound(r.data.slice(0, 6))).catch(() => setFound([])), 250);
    return () => clearTimeout(t);
  }, [call, q]);

  const submit = async () => {
    if (!borrower) return;
    setBusy(true);
    setError(null);
    try {
      await call('/privacy/requests', { method: 'POST', body: { borrower_id: borrower.id, kind, channel, received_on: receivedOn, details } });
      setBorrower(null); setQ(''); setDetails('');
      onCreated();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  return (
    <Panel title="Log a new request">
      <div className="space-y-3 text-sm">
        {borrower ? (
          <div className="flex items-center justify-between rounded-xl bg-canvas px-3 py-2"><span className="font-semibold">{borrower.display_name}</span><SmallBtn onClick={() => setBorrower(null)}>Change</SmallBtn></div>
        ) : (
          <label className="block">Borrower
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name or phone" className={inputCls} />
            {found.length ? (
              <ul className="mt-1 divide-y divide-line rounded-xl border border-line">
                {found.map((b) => <li key={b.id}><button type="button" onClick={() => setBorrower(b)} className="w-full px-3 py-2 text-left hover:bg-canvas">{b.display_name}<span className="ml-2 text-xs text-muted">{b.phone}</span></button></li>)}
              </ul>
            ) : null}
          </label>
        )}
        <label className="block">What they asked for
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} className={inputCls}>{DSR_KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}</select>
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block">How
            <select value={channel} onChange={(e) => setChannel(e.target.value as typeof channel)} className={inputCls}>{DSR_CHANNELS.map((c) => <option key={c} value={c}>{c}</option>)}</select>
          </label>
          <label className="block">Received on
            <input type="date" value={receivedOn} max={today()} onChange={(e) => setReceivedOn(e.target.value)} className={inputCls} />
          </label>
        </div>
        <label className="block">Details
          <textarea value={details} onChange={(e) => setDetails(e.target.value)} rows={3} maxLength={2000} placeholder="What they asked, in their words. No ID or phone numbers." className={inputCls} />
        </label>
        {error ? <Alert tone="danger" title={error} /> : null}
        <SmallBtn primary disabled={busy || !borrower || details.trim().length < 5} onClick={submit}>Log request</SmallBtn>
      </div>
    </Panel>
  );
}

// ---- Breach register --------------------------------------------------------------------------------------------

function Breaches() {
  const { call } = useSession();
  const [rows, setRows] = useState<BreachDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { call<{ data: BreachDto[] }>('/privacy/breaches').then((r) => setRows(r.data)).catch((e: unknown) => setError(errorText(e))); }, [call]);
  useEffect(load, [load]);
  return (
    <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
      <div className="space-y-3">
        {error ? <Alert tone="danger" title={error} /> : null}
        {!rows ? <Spinner className="size-5 text-forest-700" /> : rows.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line-strong bg-surface/60 p-8 text-center text-sm text-muted">No incidents recorded.</p>
        ) : rows.map((b) => <BreachCard key={b.id} b={b} onChange={load} />)}
      </div>
      <NewBreach onCreated={load} />
    </div>
  );
}

const toLocalInput = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : '');
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);

function BreachCard({ b, onChange }: { b: BreachDto; onChange(): void }) {
  const { call } = useSession();
  const [edit, setEdit] = useState({
    contained_at: toLocalInput(b.contained_at), regulator_notified_at: toLocalInput(b.regulator_notified_at), people_notified_at: toLocalInput(b.people_notified_at),
    root_cause: b.root_cause ?? '', actions: b.actions ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (close: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await call(`/privacy/breaches/${b.id}`, { method: 'PATCH', body: {
        contained_at: fromLocalInput(edit.contained_at), regulator_notified_at: fromLocalInput(edit.regulator_notified_at),
        people_notified_at: fromLocalInput(edit.people_notified_at), root_cause: edit.root_cause.trim() || null, actions: edit.actions.trim() || null,
        ...(close ? { close: true } : {}),
      } });
      onChange();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const field = (k: keyof typeof edit, text: string, type: 'datetime-local' | 'textarea') => (
    <label className="block text-xs text-muted">{text}
      {type === 'textarea'
        ? <textarea value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} rows={2} maxLength={4000} className={inputCls} />
        : <input type="datetime-local" value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} className={inputCls} />}
    </label>
  );
  return (
    <section className={`rounded-2xl border bg-surface p-4 ${b.status === 'open' && b.warnings.some((w) => /overdue/.test(w)) ? 'border-danger/40' : 'border-line'}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-semibold">{b.title}</div>
          <div className="text-xs text-muted">Detected {new Date(b.detected_at).toLocaleString()} · {b.severity} severity{b.high_risk_to_people ? ' · high risk to people' : ''}{b.affected_estimate !== null ? ` · about ${b.affected_estimate} affected` : ''}</div>
        </div>
        <span className="text-xs font-semibold capitalize text-muted">{b.status}</span>
      </div>
      <p className="mt-2 text-sm">{b.description}</p>
      {b.data_categories.length ? <p className="mt-1 text-xs text-muted">Data: {b.data_categories.map(label).join(', ')}</p> : null}
      {b.warnings.length ? <div className="mt-2"><Alert tone="warn" title="Needs attention">{b.warnings.map((w) => <div key={w}>{w}</div>)}</Alert></div> : null}
      {b.status === 'open' ? (
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          {field('contained_at', 'Contained at', 'datetime-local')}
          {field('regulator_notified_at', 'POTRAZ notified at', 'datetime-local')}
          {field('people_notified_at', 'People notified at', 'datetime-local')}
          <div className="sm:col-span-3">{field('root_cause', 'Root cause', 'textarea')}</div>
          <div className="sm:col-span-3">{field('actions', 'What was done to stop it happening again', 'textarea')}</div>
          {error ? <div className="sm:col-span-3"><Alert tone="danger" title={error} /></div> : null}
          <div className="flex gap-2 sm:col-span-3">
            <SmallBtn disabled={busy} onClick={() => save(false)}>Save</SmallBtn>
            <SmallBtn primary disabled={busy} onClick={() => save(true)}>Save and close</SmallBtn>
          </div>
        </div>
      ) : (
        <div className="mt-2 text-sm">
          {b.root_cause ? <p><span className="font-semibold">Root cause:</span> {b.root_cause}</p> : null}
          {b.actions ? <p><span className="font-semibold">Actions:</span> {b.actions}</p> : null}
        </div>
      )}
    </section>
  );
}

function NewBreach({ onCreated }: { onCreated(): void }) {
  const { call } = useSession();
  const blank = { title: '', description: '', detected_at: toLocalInput(new Date().toISOString()), severity: 'medium' as 'low' | 'medium' | 'high', high_risk: false, affected: '', categories: [] as string[] };
  const [f, setF] = useState(blank);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await call('/privacy/breaches', { method: 'POST', body: {
        title: f.title, description: f.description, detected_at: fromLocalInput(f.detected_at), severity: f.severity, high_risk_to_people: f.high_risk,
        affected_estimate: f.affected ? Number(f.affected) : null, data_categories: f.categories,
      } });
      setF(blank);
      onCreated();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Panel title="Record an incident">
      <div className="space-y-3 text-sm">
        <p className="text-xs text-muted">Record it as soon as you know. The POTRAZ deadline runs from when it was detected.</p>
        <label className="block">Short title<input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={200} className={inputCls} /></label>
        <label className="block">What happened<textarea value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} rows={3} maxLength={4000} className={inputCls} /></label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block">Detected at<input type="datetime-local" value={f.detected_at} onChange={(e) => setF({ ...f, detected_at: e.target.value })} className={inputCls} /></label>
          <label className="block">Severity
            <select value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value as typeof f.severity })} className={inputCls}>
              <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option>
            </select>
          </label>
          <label className="block">People affected (estimate)<input type="number" min={0} value={f.affected} onChange={(e) => setF({ ...f, affected: e.target.value })} className={inputCls} /></label>
          <label className="mt-6 flex items-center gap-2"><input type="checkbox" checked={f.high_risk} onChange={(e) => setF({ ...f, high_risk: e.target.checked })} /> High risk to the people affected</label>
        </div>
        <fieldset>
          <legend className="text-sm">Data involved</legend>
          <div className="mt-1 flex flex-wrap gap-2">
            {DATA_CATEGORIES.map((c) => (
              <label key={c} className="flex items-center gap-1 rounded-lg border border-line px-2 py-1 text-xs">
                <input type="checkbox" checked={f.categories.includes(c)} onChange={(e) => setF({ ...f, categories: e.target.checked ? [...f.categories, c] : f.categories.filter((x) => x !== c) })} />
                {label(c)}
              </label>
            ))}
          </div>
        </fieldset>
        {error ? <Alert tone="danger" title={error} /> : null}
        <SmallBtn primary disabled={busy || f.title.trim().length < 5 || f.description.trim().length < 10} onClick={submit}>Record incident</SmallBtn>
      </div>
    </Panel>
  );
}

// ---- Record of processing ---------------------------------------------------------------------------------------

function Ropa() {
  const { call } = useSession();
  const [r, setR] = useState<RopaDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { call<RopaDto>('/privacy/ropa').then(setR).catch((e: unknown) => setError(errorText(e))); }, [call]);
  if (error) return <Alert tone="danger" title={error} />;
  if (!r) return <Spinner className="size-5 text-forest-700" />;
  return (
    <div className="space-y-6">
      <Alert tone="info" title="Generated draft">Generated from how LendGrid works and your settings. Review it with your legal adviser before you submit or rely on it. Use your browser’s print to save a PDF.</Alert>
      {r.open_items.length ? <Alert tone="warn" title="Still to do">{r.open_items.map((x) => <div key={x}>{x}</div>)}</Alert> : null}
      <Panel title={r.organisation}>
        <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[12rem_1fr]">
          <dt className="text-muted">Controller</dt><dd>{r.controller_note}</dd>
          <dt className="text-muted">Processor</dt><dd>{r.processor}</dd>
          <dt className="text-muted">Data Protection Officer</dt><dd>{r.dpo ?? 'Not named'}</dd>
          <dt className="text-muted">POTRAZ licence</dt><dd>{r.licence.reference ?? 'Not recorded'}{r.licence.expires_on ? `, expires ${formatDate(r.licence.expires_on)} (${r.licence.expires_in_days} days)` : ''}</dd>
          <dt className="text-muted">Borrowers on record</dt><dd>{r.data_subjects.borrowers_total} ({r.data_subjects.borrowers_active} active)</dd>
          <dt className="text-muted">Generated</dt><dd>{new Date(r.generated_at).toLocaleString()}</dd>
        </dl>
      </Panel>
      {r.activities.map((a) => (
        <Panel key={a.name} title={a.name}>
          <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[12rem_1fr]">
            <dt className="text-muted">Purpose</dt><dd>{a.purpose}</dd>
            <dt className="text-muted">Lawful basis</dt><dd>{a.lawful_basis}</dd>
            <dt className="text-muted">Data</dt><dd className="capitalize">{a.categories.map(label).join(', ')}</dd>
            <dt className="text-muted">Shared with</dt><dd>{a.recipients.join('; ')}</dd>
            <dt className="text-muted">Kept for</dt><dd>{a.retention}</dd>
            <dt className="text-muted">Safeguards</dt><dd><ul className="list-disc pl-4">{a.security.map((s) => <li key={s}>{s}</li>)}</ul></dd>
          </dl>
        </Panel>
      ))}
    </div>
  );
}

// ---- Settings ---------------------------------------------------------------------------------------------------

function Settings() {
  const { call } = useSession();
  const [s, setS] = useState<PrivacySettingsDto | null>(null);
  const [users, setUsers] = useState<{ id: string; full_name: string }[]>([]);
  const [msg, setMsg] = useState<{ tone: 'danger' | 'info'; text: string } | null>(null);
  useEffect(() => {
    void call<PrivacySettingsDto>('/privacy/settings').then(setS);
    void call<{ data: { id: string; full_name: string }[] }>('/users').then((r) => setUsers(r.data)).catch(() => setUsers([]));
  }, [call]);
  if (!s) return <Spinner className="size-5 text-forest-700" />;
  const save = async () => {
    setMsg(null);
    try {
      const { dpo_name: _a, updated_at: _b, ...body } = s;
      setS(await call<PrivacySettingsDto>('/privacy/settings', { method: 'PUT', body }));
      setMsg({ tone: 'info', text: 'Saved.' });
    } catch (e) { setMsg({ tone: 'danger', text: errorText(e) }); }
  };
  const num = (k: 'dsr_response_days' | 'breach_regulator_hours' | 'breach_subject_hours', text: string, hint: string) => (
    <label className="block text-sm">{text}
      <input type="number" min={1} value={s[k]} onChange={(e) => setS({ ...s, [k]: Number(e.target.value) })} className={inputCls} />
      <span className="text-xs text-muted">{hint}</span>
    </label>
  );
  return (
    <Panel title="Settings">
      <div className="grid max-w-2xl gap-4 sm:grid-cols-2">
        {num('dsr_response_days', 'Days to answer a data request', 'Placeholder: confirm the legal deadline.')}
        {num('breach_regulator_hours', 'Hours to notify POTRAZ after detection', 'Checklist value: 24 hours.')}
        {num('breach_subject_hours', 'Hours to tell affected people (high risk)', 'Checklist value: 72 hours.')}
        <label className="block text-sm">Data Protection Officer
          {users.length ? (
            <select value={s.dpo_user_id ?? ''} onChange={(e) => setS({ ...s, dpo_user_id: e.target.value || null })} className={inputCls}>
              <option value="">Not named</option>
              {users.map((u) => <option key={u.id} value={u.id}>{u.full_name}</option>)}
            </select>
          ) : <div className="mt-2">{s.dpo_name ?? 'Not named'} <span className="text-xs text-muted">(an admin can change this)</span></div>}
        </label>
        <label className="block text-sm">POTRAZ licence reference
          <input value={s.licence_reference ?? ''} maxLength={100} onChange={(e) => setS({ ...s, licence_reference: e.target.value || null })} className={inputCls} />
        </label>
        <label className="block text-sm">Licence expires on
          <input type="date" value={s.licence_expires_on ?? ''} onChange={(e) => setS({ ...s, licence_expires_on: e.target.value || null })} className={inputCls} />
        </label>
      </div>
      {msg ? <div className="mt-3"><Alert tone={msg.tone} title={msg.text} /></div> : null}
      <div className="mt-4"><SmallBtn primary onClick={save}>Save settings</SmallBtn></div>
    </Panel>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="mb-3 font-semibold">{title}</h2>
      {children}
    </section>
  );
}
