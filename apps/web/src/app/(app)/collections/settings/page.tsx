'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import type { DailyRunDto, NotificationSettingsDto, SmsProviderDto, TemplateDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { TEMPLATE_LABEL } from '@/components/collections/bits';
import { errorText, SmallBtn } from '@/components/payments/payment-bits';
import { Alert, Spinner } from '@/components/ui';
import { formatDate } from '@/lib/format';

const LANG = { en: 'English', sn: 'Shona', nd: 'Ndebele' } as const;

export default function CollectionsSettingsPage() {
  const { call, can } = useSession();
  const manage = can('collection.manage');
  const [settings, setSettings] = useState<NotificationSettingsDto | null>(null);
  const [templates, setTemplates] = useState<TemplateDto[] | null>(null);
  const [runs, setRuns] = useState<DailyRunDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([
      call<NotificationSettingsDto>('/collections/settings').then(setSettings),
      call<{ data: TemplateDto[] }>('/notification-templates').then((r) => setTemplates(r.data)),
      call<{ data: DailyRunDto[] }>('/collections/runs').then((r) => setRuns(r.data)),
    ]).catch((e: unknown) => setError(errorText(e)));
  }, [call]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setSaved(null);
    try { await fn(); setSaved(label); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  if (!settings || !templates) return error ? <Alert tone="danger" title={error} /> : <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>;
  const set = (patch: Partial<NotificationSettingsDto>) => setSettings({ ...settings, ...patch });

  return (
    <>
      <Link href="/collections" className="text-sm font-semibold text-forest-700 hover:underline">← Collections</Link>
      <h1 className="mt-2 text-2xl font-bold tracking-tight">Reminders and contact rules</h1>
      <p className="mt-1 text-sm text-muted">Automated SMS go to the borrower’s verified number only, in their language, inside contact hours and under the limits below.</p>
      <div className="mt-4 space-y-3">
        {error ? <Alert tone="danger" title={error} /> : null}
        {saved ? <Alert tone="info" title={saved} /> : null}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1fr_1.4fr]">
        <Panel title="Contact rules">
          <fieldset disabled={!manage || busy} className="space-y-4 text-sm">
            <label className="flex items-center gap-2"><input type="checkbox" checked={settings.reminders_enabled} onChange={(e) => set({ reminders_enabled: e.target.checked })} /> Send automated reminders</label>
            <div className="flex flex-wrap gap-3">
              <TimeIn label="Not before" value={settings.send_from} onChange={(v) => set({ send_from: v })} />
              <TimeIn label="Not after" value={settings.send_until} onChange={(v) => set({ send_until: v })} />
            </div>
            <div className="flex flex-wrap gap-3">
              <NumIn label="At most per day" value={settings.max_per_day} min={1} max={5} onChange={(v) => set({ max_per_day: v })} />
              <NumIn label="At most per 7 days" value={settings.max_per_week} min={1} max={14} onChange={(v) => set({ max_per_week: v })} />
            </div>
            <label className="block"><span className="mb-1 block text-xs text-muted">Days from the due date (−3 = three days before)</span>
              <input value={settings.reminder_offsets.join(', ')} onChange={(e) => set({ reminder_offsets: e.target.value.split(',').map((x) => Number(x.trim())).filter((x) => Number.isInteger(x)) })}
                className="h-10 w-full rounded-xl border border-line-strong bg-surface px-3 font-mono" /></label>
            {manage ? <SmallBtn primary onClick={() => void run('Contact rules saved', async () => setSettings(await call<NotificationSettingsDto>('/collections/settings', { method: 'PUT', body: settings })))}>Save rules</SmallBtn>
              : <p className="text-xs text-muted">Only an administrator can change these.</p>}
          </fieldset>
        </Panel>

        <Panel title="Wording">
          <p className="mb-3 text-xs text-muted">
            Variables: <code className="font-mono">{'{{first_name}} {{amount}} {{due_on}} {{loan_number}} {{pay_link}} {{lender}}'}</code>. Keep to the amount due: no threats and nothing a third party could read into.
            The Shona and Ndebele defaults are drafts awaiting review by native speakers.
          </p>
          <div className="space-y-3">
            {templates.map((t) => <TemplateRow key={`${t.code}-${t.language}`} t={t} manage={manage} busy={busy}
              onSave={(body) => run('Wording saved', async () => { const n = await call<TemplateDto>(`/notification-templates/${t.code}/${t.language}`, body === null ? { method: 'DELETE' } : { method: 'PUT', body: { body } }); setTemplates(templates.map((x) => (x.code === n.code && x.language === n.language ? n : x))); })} />)}
          </div>
        </Panel>
      </div>

      {can('collection.manage') ? <SmsPanel /> : null}

      <Panel title="Daily job" className="mt-6">
        <p className="mb-3 text-sm text-muted">Runs every morning: interest and fees falling due, aging, penalties, cases and reminders. A missed day is caught up the next morning.</p>
        {can('collection.run') ? <div className="mb-3"><SmallBtn disabled={busy} onClick={() => void run('Daily job finished', async () => {
          await call('/collections/run', { method: 'POST', body: {} });
          setRuns((await call<{ data: DailyRunDto[] }>('/collections/runs')).data);
        })}>Run today’s job now</SmallBtn></div> : null}
        {runs.length === 0 ? <p className="text-sm text-muted">Not run yet.</p> : (
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-muted"><tr><th className="py-1 font-semibold">Date</th><th className="font-semibold">Status</th><th className="text-right font-semibold">Loans</th><th className="text-right font-semibold">Into arrears</th><th className="text-right font-semibold">Cured</th><th className="text-right font-semibold">Penalties</th><th className="text-right font-semibold">Reminders</th></tr></thead>
            <tbody className="divide-y divide-line tabular-nums">
              {runs.map((r) => (
                <tr key={r.as_of}><td className="py-1.5">{formatDate(r.as_of)}</td><td className={r.status === 'done' ? 'text-forest-700' : 'text-danger'}>{r.status}{r.error ? ` · ${r.error}` : ''}</td>
                  <td className="text-right">{r.stats.loans ?? 0}</td><td className="text-right">{r.stats.entered_arrears ?? 0}</td><td className="text-right">{r.stats.cured ?? 0}</td><td className="text-right">{r.stats.penalties ?? 0}</td><td className="text-right">{r.stats.reminders_queued ?? 0}</td></tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </>
  );
}

const PROVIDER = { esms: 'eSMS Africa', africala: 'Africala', console: 'Development (messages are only logged)', none: 'None: text messages are switched off' } as const;

/** The SMS provider in use, its balance, the last two days' delivery, and a test text to a staff phone. */
function SmsPanel() {
  const { call } = useSession();
  const [status, setStatus] = useState<SmsProviderDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [to, setTo] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    call<SmsProviderDto>('/notifications/sms-provider').then(setStatus).catch((e: unknown) => setError(errorText(e)));
  }, [call]);
  const test = async () => {
    setBusy(true);
    setResult(null);
    setError(null);
    try {
      await call('/notifications/sms-test', { method: 'POST', body: { to } });
      setResult('Sent. It should arrive within a minute.');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="Text messages (SMS)" className="mt-6">
      {!status && !error ? <Spinner /> : null}
      {status ? (
        <>
          <dl className="grid gap-3 text-sm sm:grid-cols-4">
            <div><dt className="text-xs text-muted">Provider</dt><dd className={`font-semibold ${status.provider === 'none' ? 'text-danger' : ''}`}>{PROVIDER[status.provider]}</dd></div>
            <div><dt className="text-xs text-muted">Sender name</dt><dd className="font-semibold">{status.sender_id ?? (status.provider === 'esms' ? 'Route default' : '–')}</dd></div>
            <div><dt className="text-xs text-muted">Balance</dt><dd className="font-semibold tabular-nums">{status.balance ? `${status.balance.currency} ${status.balance.amount}` : status.balance_error ? <span className="text-danger">{status.balance_error}</span> : status.provider === 'africala' ? 'See the Africala dashboard' : '–'}</dd></div>
            <div><dt className="text-xs text-muted">Last 48 hours</dt><dd className="tabular-nums">{status.last_48h.sent} sent · <span className="text-forest-700">{status.last_48h.delivered} delivered</span> · <span className={status.last_48h.failed ? 'text-danger' : ''}>{status.last_48h.failed} not delivered</span> · {status.last_48h.pending} pending</dd></div>
          </dl>
          {status.provider !== 'none' ? (
            <div className="mt-4 flex flex-wrap items-end gap-2">
              <label className="text-sm font-semibold">Send a test text to a staff phone
                <input value={to} onChange={(e) => setTo(e.target.value)} inputMode="tel" placeholder="0771 234 567" className="mt-1 block h-10 w-48 rounded-lg border border-line-strong bg-canvas px-3 font-normal" />
              </label>
              <SmallBtn disabled={busy || to.trim().length < 9} onClick={() => void test()}>{busy ? 'Sending…' : 'Send test'}</SmallBtn>
            </div>
          ) : null}
        </>
      ) : null}
      {result ? <p className="mt-3 text-sm text-forest-700">{result}</p> : null}
      {error ? <div className="mt-3"><Alert tone="danger" title={error} /></div> : null}
    </Panel>
  );
}

function TemplateRow({ t, manage, busy, onSave }: { t: TemplateDto; manage: boolean; busy: boolean; onSave(body: string | null): Promise<void> }) {
  const [body, setBody] = useState(t.body);
  useEffect(() => setBody(t.body), [t.body]);
  return (
    <div className="rounded-xl border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-semibold">{TEMPLATE_LABEL[t.code]} · {LANG[t.language]}</span>
        <span className={t.is_default ? 'text-muted' : 'font-semibold text-forest-700'}>{t.is_default ? 'platform wording' : 'your wording'} · {body.length} characters</span>
      </div>
      <textarea value={body} onChange={(e) => setBody(e.target.value)} disabled={!manage} rows={2} aria-label={`${t.code} ${t.language}`} className="mt-2 w-full rounded-lg border border-line-strong bg-surface p-2 text-sm" />
      {manage ? (
        <div className="mt-1 flex gap-2">
          {body !== t.body ? <SmallBtn primary disabled={busy} onClick={() => void onSave(body)}>Save</SmallBtn> : null}
          {!t.is_default ? <SmallBtn disabled={busy} onClick={() => void onSave(null)}>Use platform wording</SmallBtn> : null}
        </div>
      ) : null}
    </div>
  );
}

function TimeIn({ label, value, onChange }: { label: string; value: string; onChange(v: string): void }) {
  return <label><span className="mb-1 block text-xs text-muted">{label}</span><input type="time" value={value} onChange={(e) => onChange(e.target.value)} className="h-10 rounded-xl border border-line-strong bg-surface px-3" /></label>;
}

function NumIn({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange(v: number): void }) {
  return <label><span className="mb-1 block text-xs text-muted">{label}</span><input type="number" value={value} min={min} max={max} onChange={(e) => onChange(Number(e.target.value))} className="h-10 w-28 rounded-xl border border-line-strong bg-surface px-3" /></label>;
}

function Panel({ title, children, className = '' }: { title: string; children: ReactNode; className?: string }) {
  return <section className={`rounded-2xl border border-line bg-surface p-5 ${className}`}><h2 className="mb-3 font-semibold">{title}</h2>{children}</section>;
}
