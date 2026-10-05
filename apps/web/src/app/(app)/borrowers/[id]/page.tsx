'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import type { ApplicationSummaryDto, BorrowerDto, ConsentPurpose, FileUrlResponse } from '@lendgrid/schemas';
import { StatePill } from '@/components/applications/state-pill';
import { useSession } from '@/components/app-shell';
import { Flag, KycPill } from '@/components/borrowers/kyc-pill';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/format';
import { StatementsPanel } from '@/components/borrowers/statements-panel';
import { uploadBorrowerFile } from '@/lib/upload';

/**
 * Consent wording the officer reads out. DRAFT: the approved EN/SN/ND texts come from legal review (docs/08 §A);
 * bump the version whenever the wording changes, because each consent record stores the version it was given under.
 */
const CONSENT_VERSION = 'consent-en-2026-10-v1';
const PURPOSES: { purpose: ConsentPurpose; label: string; text: string }[] = [
  { purpose: 'data_processing', label: 'Process my information', text: 'The lender may store and use my details to assess and manage my loan.' },
  { purpose: 'statement_analysis', label: 'Analyse my statements', text: 'The lender may read my mobile-money or bank statements to understand my income.' },
  { purpose: 'credit_bureau_check', label: 'Credit bureau check', text: 'The lender may check my record with a credit bureau.' },
  { purpose: 'credit_bureau_reporting', label: 'Report to credit bureau', text: 'The lender may report how I repay to a credit bureau.' },
  { purpose: 'marketing', label: 'Offers by SMS', text: 'The lender may send me offers by SMS. I can stop this at any time.' },
];
const PHOTO_KINDS = { id_front: 'ID (front)', id_back: 'ID (back)', selfie: 'Selfie', stall_photo: 'Business premises', proof_of_residence: 'Proof of residence', signature: 'Signature' } as const;

export default function BorrowerPage() {
  const { id } = useParams<{ id: string }>();
  const flaggedOnCreate = useSearchParams().get('duplicates') === '1';
  const { call, can } = useSession();
  const [b, setB] = useState<BorrowerDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    async (reveal = false) => {
      try {
        setB(await call<BorrowerDto>(`/borrowers/${id}${reveal ? '?reveal=pii' : ''}`));
      } catch (e) {
        setError(e instanceof ApiError ? e.message : 'Could not load this borrower');
      }
    },
    [call, id],
  );
  useEffect(() => {
    void load();
  }, [load]);

  /** Runs an action that returns the updated borrower, with one busy flag and error/notice handling. */
  const run = async (key: string, fn: () => Promise<BorrowerDto | void>, done?: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const updated = await fn();
      if (updated) setB(updated);
      if (done) setNotice(done);
    } catch (e) {
      setError(e instanceof ApiError ? (e.problem.detail ? `${e.problem.title}. ${e.problem.detail}` : e.problem.title) : 'Something went wrong');
    } finally {
      setBusy(null);
    }
  };

  if (!b) return error ? <Alert tone="danger" title={error} /> : <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>;

  const canWrite = can('borrower.write');
  const activeConsent = (p: ConsentPurpose) => b.consents.find((c) => c.purpose === p && c.active);
  return (
    <>
      <Link href="/borrowers" className="text-sm font-semibold text-forest-700 hover:underline">← Borrowers</Link>
      <div className="mt-2 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight">{b.display_name}</h1>
            <KycPill status={b.kyc_status} />
            {b.risk_flags.includes('possible_duplicate') ? <Flag>Possible duplicate</Flag> : null}
          </div>
          <p className="mt-1 text-sm text-muted">
            {b.type === 'individual' ? 'Individual' : b.type === 'business' ? 'Business' : 'Group'} · onboarded {formatDate(b.created_at)}
            {b.assigned_officer ? ` · officer ${b.assigned_officer.name}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {can('borrower.view_pii') && !b.pii_visible ? (
            <button type="button" onClick={() => run('reveal', async () => void (await load(true)))} className="h-10 rounded-xl border border-line-strong px-4 text-sm font-semibold hover:bg-canvas">
              Show full ID and phone
            </button>
          ) : null}
          {can('application.write') && b.type !== 'group' ? (
            <Link href={`/applications/new?borrower=${b.id}`} className="inline-flex h-10 items-center rounded-xl bg-forest-800 px-4 text-sm font-semibold text-white hover:bg-forest-700">
              New application
            </Link>
          ) : null}
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {flaggedOnCreate && b.risk_flags.includes('possible_duplicate') ? (
          <Alert tone="warn" title="This borrower may already exist">Another record shares this phone number or name and date of birth. Check before lending.</Alert>
        ) : null}
        {b.pii_visible ? <Alert tone="info" title="Full personal details are showing. This view has been recorded in the audit log." /> : null}
        {error ? <Alert tone="danger" title={error} /> : null}
        {notice ? <Alert tone="info" title={notice} /> : null}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1fr_1.1fr]">
        <div className="space-y-6">
          <Panel title="Details">
            <Rows rows={[
              b.type === 'individual' ? ['National ID', b.national_id ?? 'Not captured'] : null,
              b.type === 'individual' ? ['Date of birth', b.date_of_birth ?? '—'] : null,
              ['Phone', b.phone ? `${b.phone}${b.phone_verified ? ' (verified)' : ' (not verified)'}` : 'None'],
              ['District', b.district ?? '—'],
              ['Address', b.address ?? '—'],
              ['SMS language', { en: 'English', sn: 'Shona', nd: 'Ndebele' }[b.preferred_language]],
            ]} />
          </Panel>

          {b.business ? (
            <Panel title="Business">
              <Rows rows={[
                ['Name', b.business.name ?? '—'],
                ['Sector', b.business.sector.replace(/_/g, ' ')],
                ['Premises', b.business.premises?.replace(/_/g, ' ') ?? '—'],
                ['Daily sales (officer)', b.business.verified_daily_sales ? formatMoney(b.business.verified_daily_sales, b.business.currency) : '—'],
              ]} />
            </Panel>
          ) : null}

          {b.group ? (
            <Panel title="Group">
              <p className="text-sm text-muted">{b.group.liability === 'joint' ? 'Joint liability' : 'Individual with guarantee'}{b.group.meeting_day ? ` · meets ${b.group.meeting_day}` : ''}</p>
              <ul className="mt-3 divide-y divide-line text-sm">
                {b.group.members.length === 0 ? <li className="py-2 text-muted">No members yet.</li> : null}
                {b.group.members.map((m) => (
                  <li key={m.borrower_id} className="flex justify-between py-2">
                    <Link href={`/borrowers/${m.borrower_id}`} className="font-semibold hover:underline">{m.display_name}</Link>
                    <span className="capitalize text-muted">{m.role}</span>
                  </li>
                ))}
              </ul>
              {canWrite ? <AddMember groupId={b.id} onAdded={setB} /> : null}
            </Panel>
          ) : null}

          <Panel title="Phone verification">
            {!b.phone ? (
              <p className="text-sm text-muted">No phone number on file.</p>
            ) : b.phone_verified ? (
              <p className="text-sm text-forest-800">Verified by one-time code.</p>
            ) : canWrite ? (
              <PhoneVerify busy={busy} onSend={() => run('otp-send', async () => void (await call(`/borrowers/${b.id}/phone/verify/start`, { method: 'POST' })), 'Code sent. Ask the borrower to read it back.')}
                onConfirm={(code) => run('otp-confirm', () => call<BorrowerDto>(`/borrowers/${b.id}/phone/verify/confirm`, { method: 'POST', body: { code } }), 'Phone verified.')} />
            ) : (
              <p className="text-sm text-muted">Not verified.</p>
            )}
          </Panel>

          <Panel title="KYC checks">
            {b.kyc_checks.length === 0 ? <p className="text-sm text-muted">No checks yet.</p> : (
              <ul className="divide-y divide-line text-sm">
                {b.kyc_checks.map((c) => (
                  <li key={c.id} className="py-2">
                    <span className="font-semibold capitalize">{c.check_type.replace('_', ' ')}</span>: {c.result}
                    <span className="text-muted"> · {c.performed_by ?? 'system'} · {formatDate(c.performed_at)}</span>
                    {c.notes ? <div className="text-xs text-muted">{c.notes}</div> : null}
                  </li>
                ))}
              </ul>
            )}
            {can('borrower.kyc') ? (
              <div className="mt-3 flex flex-wrap gap-2">
                {(['pass', 'review', 'fail'] as const).map((result) => (
                  <button key={result} type="button" disabled={busy !== null}
                    onClick={() => run(`kyc-${result}`, () => call<BorrowerDto>(`/borrowers/${b.id}/kyc`, { method: 'POST', body: { check_type: 'document', result } }), 'KYC check recorded.')}
                    className="h-9 rounded-lg border border-line-strong px-3 text-sm font-semibold hover:bg-canvas disabled:opacity-60">
                    ID document: {result}
                  </button>
                ))}
              </div>
            ) : null}
          </Panel>
        </div>

        <div className="space-y-6">
          <Panel title="Consent" aside={<span className="font-mono text-xs text-muted">{CONSENT_VERSION}</span>}>
            <p className="mb-3 text-xs text-muted">Read each statement to the borrower and record their answer. Scoring, statement analysis and bureau checks only run with an active consent.</p>
            <ul className="space-y-3">
              {PURPOSES.map(({ purpose, label, text }) => {
                const active = activeConsent(purpose);
                const latest = b.consents.find((c) => c.purpose === purpose);
                return (
                  <li key={purpose} className="rounded-xl border border-line p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold">{label}</span>
                      {active ? <span className="text-xs font-semibold text-forest-800">Given {formatDate(active.captured_at)}</span>
                        : latest ? <span className="text-xs font-semibold text-muted">{latest.revoked_at ? `Withdrawn ${formatDate(latest.revoked_at)}` : 'Refused'}</span> : null}
                    </div>
                    <p className="mt-1 text-sm text-ink-soft">“{text}”</p>
                    {canWrite ? (
                      <div className="mt-2 flex gap-2">
                        {active ? (
                          <button type="button" disabled={busy !== null} className="h-8 rounded-lg px-3 text-xs font-semibold text-danger hover:bg-danger-soft disabled:opacity-60"
                            onClick={() => run(`revoke-${purpose}`, () => call<BorrowerDto>(`/borrowers/${b.id}/consents/${active.id}/revoke`, { method: 'POST' }), 'Consent withdrawn.')}>
                            Withdraw
                          </button>
                        ) : (
                          <>
                            {[true, false].map((granted) => (
                              <button key={String(granted)} type="button" disabled={busy !== null}
                                className={`h-8 rounded-lg px-3 text-xs font-semibold disabled:opacity-60 ${granted ? 'bg-forest-800 text-white hover:bg-forest-700' : 'border border-line-strong hover:bg-canvas'}`}
                                onClick={() => run(`consent-${purpose}`, () => call<BorrowerDto>(`/borrowers/${b.id}/consents`, {
                                  method: 'POST',
                                  body: { purpose, granted, text_version: CONSENT_VERSION, language: b.preferred_language, channel: 'branch', evidence_file_id: b.files.find((f) => f.kind === 'signature' && f.status === 'uploaded')?.id ?? null },
                                }), granted ? 'Consent recorded.' : 'Refusal recorded.')}>
                                {granted ? 'Borrower agrees' : 'Borrower declines'}
                              </button>
                            ))}
                          </>
                        )}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </Panel>

          {can('application.read') ? <BorrowerApplications borrowerId={b.id} /> : null}

          <StatementsPanel borrower={b} canWrite={canWrite} />

          <Panel title="Photos and documents">
            <Photos borrower={b} canWrite={canWrite} onChange={() => load(b.pii_visible)} />
          </Panel>
        </div>
      </div>
    </>
  );
}

function BorrowerApplications({ borrowerId }: { borrowerId: string }) {
  const { call } = useSession();
  const [apps, setApps] = useState<ApplicationSummaryDto[] | null>(null);
  useEffect(() => {
    void call<{ data: ApplicationSummaryDto[] }>(`/applications?borrower_id=${borrowerId}`).then((r) => setApps(r.data)).catch(() => setApps([]));
  }, [call, borrowerId]);
  return (
    <Panel title="Applications">
      {!apps ? <Spinner /> : apps.length === 0 ? <p className="text-sm text-muted">None yet.</p> : (
        <ul className="divide-y divide-line text-sm">
          {apps.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-2 py-2">
              <Link href={`/applications/${a.id}`} className="font-semibold hover:underline">{formatMoney(a.requested_amount, a.currency)} · {a.product.name}</Link>
              <StatePill state={a.state} />
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function Panel({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <div className="mb-3 flex items-center justify-between gap-3"><h2 className="font-semibold">{title}</h2>{aside}</div>
      {children}
    </section>
  );
}

function Rows({ rows }: { rows: ([string, string] | null)[] }) {
  return (
    <dl className="divide-y divide-line text-sm">
      {rows.filter((r): r is [string, string] => r !== null).map(([k, v]) => (
        <div key={k} className="grid grid-cols-[150px_1fr] gap-2 py-2"><dt className="text-muted">{k}</dt><dd className="break-words">{v}</dd></div>
      ))}
    </dl>
  );
}

function PhoneVerify({ busy, onSend, onConfirm }: { busy: string | null; onSend(): void; onConfirm(code: string): void }) {
  const [code, setCode] = useState('');
  return (
    <div className="flex flex-wrap items-end gap-2">
      <button type="button" onClick={onSend} disabled={busy !== null} className="h-10 rounded-xl border border-line-strong px-4 text-sm font-semibold hover:bg-canvas disabled:opacity-60">
        {busy === 'otp-send' ? 'Sending…' : 'Send code'}
      </button>
      <label className="text-sm font-semibold">
        <span className="sr-only">Code</span>
        <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" placeholder="6-digit code"
          className="h-10 w-36 rounded-xl border border-line-strong px-3 font-mono font-normal tracking-widest" />
      </label>
      <button type="button" onClick={() => onConfirm(code)} disabled={code.length !== 6 || busy !== null} className="h-10 rounded-xl bg-forest-800 px-4 text-sm font-semibold text-white hover:bg-forest-700 disabled:opacity-50">
        Confirm
      </button>
    </div>
  );
}

function AddMember({ groupId, onAdded }: { groupId: string; onAdded(b: BorrowerDto): void }) {
  const { call } = useSession();
  const [q, setQ] = useState('');
  const [options, setOptions] = useState<{ id: string; display_name: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (q.trim().length < 2) return setOptions([]);
    const t = setTimeout(() => {
      call<{ data: { id: string; display_name: string; type: string }[] }>(`/borrowers?q=${encodeURIComponent(q)}`)
        .then((r) => setOptions(r.data.filter((x) => x.type === 'individual')))
        .catch(() => setOptions([]));
    }, 250);
    return () => clearTimeout(t);
  }, [call, q]);
  const add = async (memberId: string) => {
    setError(null);
    try {
      onAdded(await call<BorrowerDto>(`/borrowers/${groupId}/group-members`, { method: 'POST', body: { member_borrower_id: memberId, joined_on: new Date().toISOString().slice(0, 10) } }));
      setQ('');
    } catch (e) {
      setError(e instanceof ApiError ? e.problem.title : 'Could not add member');
    }
  };
  return (
    <div className="mt-3">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Add member: search by name" className="h-10 w-full rounded-xl border border-line-strong px-3 text-sm" />
      {options.length ? (
        <ul className="mt-1 rounded-xl border border-line text-sm">
          {options.map((o) => <li key={o.id}><button type="button" onClick={() => add(o.id)} className="w-full px-3 py-2 text-left hover:bg-canvas">{o.display_name}</button></li>)}
        </ul>
      ) : null}
      {error ? <p className="mt-1 text-xs text-danger">{error}</p> : null}
    </div>
  );
}

function Photos({ borrower, canWrite, onChange }: { borrower: BorrowerDto; canWrite: boolean; onChange(): void }) {
  const { call } = useSession();
  const [kind, setKind] = useState<keyof typeof PHOTO_KINDS>('id_front');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Record<string, string>>({});
  const input = useRef<HTMLInputElement>(null);

  const upload = async (file: File) => {
    setUploading(true);
    setError(null);
    try {
      const f = await uploadBorrowerFile(call, borrower.id, kind, file);
      if (f.status === 'rejected') setError(`That file was rejected (${f.reject_reason?.replace(/_/g, ' ')}).`);
      onChange();
    } catch (e) {
      setError(e instanceof ApiError ? (e.problem.errors?.[0]?.message ?? e.problem.title) : 'Upload failed');
    } finally {
      setUploading(false);
      if (input.current) input.current.value = '';
    }
  };
  const show = async (id: string) => {
    try {
      const r = await call<FileUrlResponse>(`/files/${id}/url`);
      setPreview((p) => ({ ...p, [id]: r.url }));
    } catch (e) {
      setError(e instanceof ApiError ? e.problem.title : 'Could not open the file');
    }
  };

  const usable = borrower.files.filter((f) => f.status !== 'pending_upload');
  return (
    <>
      {usable.length === 0 ? <p className="text-sm text-muted">Nothing uploaded yet.</p> : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {usable.map((f) => (
            <li key={f.id} className="rounded-xl border border-line p-3 text-sm">
              <div className="flex justify-between gap-2">
                <span className="font-semibold">{PHOTO_KINDS[f.kind as keyof typeof PHOTO_KINDS] ?? f.kind.replace(/_/g, ' ')}</span>
                <span className={`text-xs ${f.status === 'rejected' ? 'text-danger' : 'text-muted'}`}>{f.status === 'rejected' ? 'Rejected' : f.scan_status === 'clean' ? 'Scanned' : f.scan_status === 'not_scanned' ? 'Not scanned (dev)' : f.scan_status}</span>
              </div>
              {preview[f.id] ? (
                f.mime.startsWith('image/') ? (
                  // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL, not a static asset
                  <img src={preview[f.id]} alt={f.kind} className="mt-2 max-h-48 w-full rounded-lg object-contain" />
                ) : <a href={preview[f.id]} target="_blank" rel="noreferrer" className="mt-2 inline-block text-forest-700 underline">Open PDF</a>
              ) : f.status === 'uploaded' ? (
                <button type="button" onClick={() => show(f.id)} className="mt-2 text-xs font-semibold text-forest-700 hover:underline">View (logged)</button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {canWrite ? (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <select value={kind} onChange={(e) => setKind(e.target.value as keyof typeof PHOTO_KINDS)} className="h-10 rounded-xl border border-line-strong bg-surface px-3 text-sm">
            {Object.entries(PHOTO_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <input ref={input} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" capture="environment" className="hidden"
            onChange={(e) => { const file = e.target.files?.[0]; if (file) void upload(file); }} />
          <button type="button" disabled={uploading} onClick={() => input.current?.click()} className="h-10 rounded-xl bg-forest-800 px-4 text-sm font-semibold text-white hover:bg-forest-700 disabled:opacity-60">
            {uploading ? 'Uploading…' : 'Add photo or PDF'}
          </button>
        </div>
      ) : null}
      {error ? <p className="mt-2 text-sm text-danger" role="alert">{error}</p> : null}
    </>
  );
}
