'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { DECLINE_REASONS, OVERRIDE_REASONS, type ApplicationDto, type DeclineReason, type FileUrlResponse, type LoanSummaryDto, type ReplayDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { StatePill } from '@/components/applications/state-pill';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/format';

/** Labels for the scorecard form; only the fields that apply to the applicant's product are shown. */
const COMMON_FIELDS: [string, string][] = [
  ['oblig', 'Other loan repayments / month (USD)'], ['informal', 'Informal debts / month (USD)'], ['history', 'History with us'],
  ['bureau', 'Credit bureau'], ['support', 'Guarantor or group'], ['mukando', 'Saves in a mukando'],
  ['employer', 'Employer'], ['net_monthly_income', 'Take-home pay / month'],
];
const TRADER_FIELDS: [string, string][] = [
  ['sector', 'Sector'], ['premises', 'Premises'], ['tenure', 'Months trading'], ['daily', 'Daily sales (USD)'], ['days', 'Trading days / month'],
  ['stock', 'Stock value (USD)'], ['claim', 'Claimed monthly profit (USD)'], ...COMMON_FIELDS,
];
const AGRI_FIELDS: [string, string][] = [
  ['crop', 'Crop'], ['years', 'Years farming'], ['ha', 'Hectares'], ['yield', 'Expected yield (kg/ha)'], ['price', 'Price (USD/kg)'], ['costs', 'Input costs (USD)'],
  ['contract', 'Off-taker contract'], ...COMMON_FIELDS,
];

export default function ApplicationPage() {
  const { id } = useParams<{ id: string }>();
  const { call, can, me } = useSession();
  const [a, setA] = useState<ApplicationDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => call<ApplicationDto>(`/applications/${id}`).then(setA).catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load')), [call, id]);
  useEffect(() => void load(), [load]);

  const act = async (path: string, body?: unknown) => {
    setBusy(true);
    setError(null);
    try {
      setA(await call<ApplicationDto>(`/applications/${id}/${path}`, { method: 'POST', ...(body !== undefined ? { body } : {}) }));
    } catch (e) {
      setError(e instanceof ApiError ? (e.problem.errors?.length ? e.problem.errors.map((x) => x.message).join(' ') : e.problem.detail ? `${e.problem.title}. ${e.problem.detail}` : e.problem.title) : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  if (!a) return error ? <Alert tone="danger" title={error} /> : <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>;

  const mine = a.officer.id === me.id;
  const money = (d: string) => formatMoney(d, a.currency);
  return (
    <>
      <Link href="/applications" className="text-sm font-semibold text-forest-700 hover:underline">← Applications</Link>
      <div className="mt-2 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight">{money(a.requested_amount)} for {a.requested_term} {a.term_unit}s</h1>
            <StatePill state={a.state} />
          </div>
          <p className="mt-1 text-sm text-muted">
            <Link href={`/borrowers/${a.borrower.id}`} className="font-semibold text-forest-700 hover:underline">{a.borrower.display_name}</Link> · {a.product.name} (v{a.product.version}) · captured by {a.officer.name}
            {a.source === 'field' ? ' in the field' : ''} · {formatDate(a.created_at)}
          </p>
          <p className="mt-1 text-sm">“{a.purpose}”</p>
        </div>
        {!['APPROVED', 'DECLINED', 'WITHDRAWN'].includes(a.state) && can('application.write') ? (
          <button type="button" disabled={busy} onClick={() => act('withdraw')} className="h-10 rounded-xl border border-line-strong px-4 text-sm font-semibold text-ink-soft hover:bg-canvas">Withdraw</button>
        ) : null}
      </div>

      <div className="mt-4 space-y-3">
        {error ? <Alert tone="danger" title={error} /> : null}
        {a.blockers.length ? <Alert tone="warn" title="Before the next step">{a.blockers.map((b) => <div key={b}>{b}</div>)}</Alert> : null}
        {mine && ['SUBMITTED', 'IN_VERIFICATION', 'IN_REVIEW', 'REFERRED'].includes(a.state) ? (
          <Alert tone="info" title="You captured this application, so someone else verifies and decides it." />
        ) : null}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1fr_1.1fr]">
        <div className="space-y-6">
          {a.state === 'DRAFT' && can('application.write') ? (
            <Panel title="Ready to submit?">
              <p className="text-sm text-muted">Submitting freezes the amount, term and answers, and creates the document checklist.</p>
              <Btn primary disabled={busy || a.blockers.length > 0} onClick={() => act('submit')}>Submit for verification</Btn>
            </Panel>
          ) : null}

          {a.state === 'SUBMITTED' && can('application.verify') && !mine ? (
            <Panel title="Verification">
              <Btn primary disabled={busy} onClick={() => act('verification/start')}>Start verification</Btn>
            </Panel>
          ) : null}

          {a.fraud.status !== 'not_checked' ? (
            <FraudPanel
              fraud={a.fraud} busy={busy}
              canReview={can('fraud.review') && !mine && ['SUBMITTED', 'IN_VERIFICATION', 'IN_REVIEW', 'REFERRED'].includes(a.state)}
              canRerun={can('application.verify') && ['SUBMITTED', 'IN_VERIFICATION', 'IN_REVIEW', 'REFERRED'].includes(a.state)}
              onRerun={() => act('fraud-checks')} onReview={(body) => act('fraud-review', body)}
            />
          ) : null}

          {a.documents.length ? (
            <Panel title="Document checklist">
              <ul className="divide-y divide-line text-sm">
                {a.documents.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <div>
                      <span className="font-semibold capitalize">{d.kind.replace(/_/g, ' ')}</span>
                      <span className={`ml-2 text-xs font-semibold ${d.status === 'verified' ? 'text-forest-700' : d.status === 'rejected' ? 'text-danger' : 'text-warn'}`}>{d.status}</span>
                      {d.verified_by ? <div className="text-xs text-muted">{d.verified_by}{d.note ? `: ${d.note}` : ''}</div> : null}
                      {!d.file_id ? <div className="text-xs text-danger">Not uploaded yet</div> : null}
                      {d.reading ? <ReadingChecks reading={d.reading} currency={a.currency} /> : null}
                    </div>
                    <span className="flex gap-1">
                      {d.file_id ? <ViewFile fileId={d.file_id} /> : null}
                      {a.state === 'IN_VERIFICATION' && can('application.verify') && !mine ? (
                        <>
                          {READABLE.has(d.kind) ? (
                            <Btn small disabled={busy || !d.file_id} onClick={() => act(`documents/${d.id}/read`)}>{d.reading ? 'Read again' : 'Read'}</Btn>
                          ) : null}
                          <Btn small disabled={busy || !d.file_id} onClick={() => act(`documents/${d.id}`, { status: 'verified' })}>Verify</Btn>
                          <Btn small danger disabled={busy} onClick={() => act(`documents/${d.id}`, { status: 'rejected', note: 'Not acceptable' })}>Reject</Btn>
                        </>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
              {a.state === 'IN_VERIFICATION' && can('application.verify') && !mine ? (
                <div className="mt-3"><Btn primary disabled={busy || a.blockers.length > 0} onClick={() => act('verification/complete')}>Complete verification and score</Btn></div>
              ) : null}
            </Panel>
          ) : null}

          <Panel title="Applicant answers">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
              {(a.form.product === 'agri' ? AGRI_FIELDS : TRADER_FIELDS).filter(([k]) => a.form[k] !== undefined).map(([k, label]) => (
                <div key={k} className="contents"><dt className="text-muted">{label}</dt><dd>{String(a.form[k])}</dd></div>
              ))}
              {Array.isArray(a.form.checks) ? <div className="contents"><dt className="text-muted">Site checks (1–5)</dt><dd>{(a.form.checks as number[]).join(' · ')}</dd></div> : null}
            </dl>
          </Panel>
        </div>

        <div className="space-y-6">
          {a.instant_decision ? <InstantDecisionPanel decision={a.instant_decision} /> : null}

          {a.score ? (
            <Panel title="Score" aside={<span className="font-mono text-xs text-muted">{a.score.scorecard_version}</span>}>
              <div className="grid grid-cols-3 gap-3 text-center">
                <Stat label="Score" value={String(a.score.score)} />
                <Stat label="Band" value={a.score.band} />
                <Stat label="Recommends" value={a.score.recommendation} />
              </div>
              <p className="mt-3 text-sm">Recommended limit: <strong>{formatMoney(a.score.limit, 'USD')}</strong></p>
              {a.score.reasons_against.length ? (
                <ul className="mt-2 list-disc pl-5 text-sm text-ink-soft">{a.score.reasons_against.map((r) => <li key={r}>{r}</li>)}</ul>
              ) : null}
              <p className="mt-2 text-sm text-ink-soft">
                {a.score.statement ? `Statement used (${a.score.statement.level} quality).` : 'Scored without a statement: income rests on the field check and the applicant’s claim.'}
              </p>
              {a.score.warnings.length ? <ul className="mt-2 list-disc pl-5 text-sm text-warn">{a.score.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : null}
              {a.score.scorecard_recommendation !== a.score.recommendation ? (
                <p className="mt-2 text-sm text-ink-soft">The scorecard alone recommends <strong>{a.score.scorecard_recommendation}</strong>; the policy rules below changed it.</p>
              ) : null}
            </Panel>
          ) : null}

          {a.state === 'APPROVED' && can('loan.read') ? <OfferPanel appId={a.id} canOffer={can('loan.offer')} /> : null}

          {a.score?.policy ? <PolicyPanel policy={a.score.policy} /> : null}
          {a.score && can('application.read') ? <ReplayPanel appId={a.id} /> : null}

          {(a.state === 'IN_REVIEW' || (a.state === 'REFERRED' && !a.decision?.needs_signoff)) && can('application.decide') && !mine && a.score ? (
            <DecisionPanel app={a} busy={busy} onDecide={(body) => act('decision', body)} />
          ) : null}

          {a.state === 'REFERRED' && a.decision?.needs_signoff && can('application.override.signoff') && !mine ? (
            <SignoffPanel busy={busy} amount={a.decision.approved_amount ? money(a.decision.approved_amount) : ''} onSignoff={(body) => act('signoff', body)} />
          ) : null}

          {a.decision && a.state !== 'REFERRED' ? (
            <Panel title="Decision">
              <p className="text-sm">
                <strong className="capitalize">{a.decision.decision}</strong>
                {a.decision.approved_amount ? ` · ${money(a.decision.approved_amount)} for ${a.decision.approved_term} ${a.term_unit}s` : ''}
                {a.decision.decided_by ? ` · by ${a.decision.decided_by}` : ''}{a.decision.decided_at ? ` · ${formatDate(a.decision.decided_at)}` : ''}
                {a.decision.is_override ? ' · override of the scorecard' : ''}
              </p>
              {a.decision.decline_reasons.length ? <ul className="mt-2 list-disc pl-5 text-sm">{a.decision.decline_reasons.map((r) => <li key={r.code}>{r.text}</li>)}</ul> : null}
            </Panel>
          ) : null}
        </div>
      </div>
    </>
  );
}

function DecisionPanel({ app, busy, onDecide }: { app: ApplicationDto; busy: boolean; onDecide(body: unknown): void }) {
  const [decision, setDecision] = useState<'approve' | 'decline' | 'refer'>(app.score?.recommendation === 'decline' ? 'decline' : 'approve');
  const limit = app.score ? Number(app.score.limit) : 0;
  const [amount, setAmount] = useState(String(Math.min(Number(app.requested_amount), limit > 0 ? limit : Number(app.requested_amount)).toFixed(2)));
  const [reasons, setReasons] = useState<DeclineReason[]>([]);
  const [category, setCategory] = useState<string>('');
  const [note, setNote] = useState('');
  const override = app.score && (decision !== app.score.recommendation || (decision === 'approve' && Number(amount) !== limit));
  return (
    <Panel title="Decision">
      <div role="radiogroup" aria-label="Decision" className="inline-flex rounded-xl border border-line-strong p-1">
        {(['approve', 'decline', 'refer'] as const).map((d) => (
          <button key={d} type="button" role="radio" aria-checked={decision === d} onClick={() => setDecision(d)}
            className={`rounded-lg px-4 py-1.5 text-sm font-semibold capitalize ${decision === d ? 'bg-forest-800 text-white' : 'hover:bg-canvas'}`}>{d}</button>
        ))}
      </div>
      {decision === 'approve' ? (
        <label className="mt-4 block text-sm font-semibold">
          Approved amount ({app.currency})
          <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className="mt-1.5 block h-11 w-48 rounded-xl border border-line-strong px-3 font-normal" />
        </label>
      ) : null}
      {decision === 'decline' ? (
        <fieldset className="mt-4">
          <legend className="text-sm font-semibold">Reasons (shared with the borrower)</legend>
          <div className="mt-2 space-y-1.5">
            {(Object.keys(DECLINE_REASONS) as DeclineReason[]).map((r) => (
              <label key={r} className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-0.5 size-4 accent-forest-700" checked={reasons.includes(r)} onChange={(e) => setReasons((x) => (e.target.checked ? [...x, r] : x.filter((y) => y !== r)))} />
                {DECLINE_REASONS[r]}
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      {override && decision !== 'refer' ? (
        <label className="mt-4 block text-sm font-semibold">
          Override reason (differs from the scorecard)
          <select value={category} onChange={(e) => setCategory(e.target.value)} className="mt-1.5 block h-11 w-full rounded-xl border border-line-strong px-3 font-normal">
            <option value="">Choose…</option>
            {OVERRIDE_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        </label>
      ) : null}
      <label className="mt-4 block text-sm font-semibold">
        Note{override && decision !== 'refer' ? ' (at least 20 characters)' : ''}
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} className="mt-1.5 block w-full rounded-xl border border-line-strong p-3 font-normal" />
      </label>
      <div className="mt-4">
        <Btn primary disabled={busy} onClick={() => onDecide({
          decision, ...(decision === 'approve' ? { amount } : {}), decline_reasons: decision === 'decline' ? reasons : [],
          override_reason_category: category || null, note,
        })}>
          {decision === 'approve' ? 'Approve' : decision === 'decline' ? 'Decline' : 'Refer to a higher limit'}
        </Btn>
      </div>
    </Panel>
  );
}

function SignoffPanel({ busy, amount, onSignoff }: { busy: boolean; amount: string; onSignoff(body: unknown): void }) {
  const [note, setNote] = useState('');
  return (
    <Panel title="Sign-off needed">
      <p className="text-sm">An approval of <strong>{amount}</strong> overrides the scorecard and needs a second person.</p>
      <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Note" className="mt-3 block w-full rounded-xl border border-line-strong p-3 text-sm" />
      <div className="mt-3 flex gap-2">
        <Btn primary disabled={busy} onClick={() => onSignoff({ approved: true, note })}>Sign off</Btn>
        <Btn danger disabled={busy} onClick={() => onSignoff({ approved: false, note, decline_reasons: ['POLICY_KNOCKOUT'] })}>Refuse (declines)</Btn>
      </div>
    </Panel>
  );
}

/** Approved: make the loan offer (key facts + acceptance code by SMS), or go to the loan already made. */
function OfferPanel({ appId, canOffer }: { appId: string; canOffer: boolean }) {
  const { call } = useSession();
  const router = useRouter();
  const [loans, setLoans] = useState<LoanSummaryDto[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void call<{ data: LoanSummaryDto[] }>(`/loans?application_id=${appId}`).then((r) => setLoans(r.data)).catch(() => setLoans([]));
  }, [call, appId]);
  const live = loans?.find((l) => l.state !== 'CANCELLED');
  const offer = async () => {
    setBusy(true);
    setErr(null);
    try {
      const loan = await call<{ id: string }>(`/applications/${appId}/offer`, { method: 'POST' });
      router.push(`/loans/${loan.id}`);
    } catch (e) {
      setErr(e instanceof ApiError ? (e.problem.detail ? `${e.problem.title}. ${e.problem.detail}` : e.problem.title) : 'Could not make the offer');
      setBusy(false);
    }
  };
  return (
    <Panel title="Loan">
      {!loans ? <Spinner /> : live ? (
        <p className="text-sm">Loan <Link href={`/loans/${live.id}`} className="font-mono font-semibold text-forest-700 hover:underline">{live.loan_number}</Link> ({live.state.replace('_', ' ').toLowerCase()}).</p>
      ) : canOffer ? (
        <>
          <p className="text-sm text-muted">Sends the borrower the key facts (amount paid out, schedule, total cost, APR) and a code to accept by SMS.</p>
          {err ? <p className="mt-2 text-sm text-danger">{err}</p> : null}
          <div className="mt-3"><Btn primary disabled={busy} onClick={() => void offer()}>Make the loan offer</Btn></div>
        </>
      ) : <p className="text-sm text-muted">Approved. A loan officer makes the offer.</p>}
    </Panel>
  );
}

const FRAUD_STATUS: Record<ApplicationDto['fraud']['status'], { label: string; tone: string }> = {
  not_checked: { label: 'Not checked', tone: 'text-muted' },
  clear: { label: 'No flags', tone: 'text-forest-700' },
  pending_review: { label: 'Needs review', tone: 'text-warn' },
  cleared: { label: 'Cleared by reviewer', tone: 'text-forest-700' },
  confirmed: { label: 'Fraud confirmed', tone: 'text-danger' },
};

/** Phase 1 fraud flags (docs/09-FRAUD-CHECKS.md): counts and links only; a reviewer who did not capture the application decides. */
function FraudPanel({ fraud, busy, canReview, canRerun, onRerun, onReview }: {
  fraud: ApplicationDto['fraud']; busy: boolean; canReview: boolean; canRerun: boolean; onRerun(): void; onReview(body: { outcome: 'cleared' | 'confirmed'; note: string }): void;
}) {
  const [note, setNote] = useState('');
  const status = FRAUD_STATUS[fraud.status];
  return (
    <Panel title="Fraud checks" aside={<span className={`text-xs font-semibold ${status.tone}`}>{status.label}</span>}>
      {fraud.flags.length ? (
        <ul className="space-y-2.5 text-sm">
          {fraud.flags.map((f) => (
            <li key={f.code}>
              <span className={`mr-2 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${f.severity === 'high' ? 'bg-danger-soft text-danger' : 'bg-canvas text-ink-soft'}`}>{f.severity}</span>
              {f.message}
              {f.related.borrower_ids.length || f.related.application_ids.length ? (
                <div className="mt-1 flex flex-wrap gap-x-3 text-xs">
                  {f.related.borrower_ids.map((b, i) => <Link key={b} href={`/borrowers/${b}`} className="text-forest-700 hover:underline">Borrower {i + 1}</Link>)}
                  {f.related.application_ids.map((x, i) => <Link key={x} href={`/applications/${x}`} className="text-forest-700 hover:underline">Application {i + 1}</Link>)}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted">No rule fired.</p>}
      {fraud.checked_at ? <p className="mt-3 text-xs text-muted">Checked {formatDate(fraud.checked_at)} · rules {fraud.rules_version}</p> : null}
      {fraud.review ? (
        <p className="mt-2 text-sm"><span className="font-semibold">{fraud.review.outcome === 'confirmed' ? 'Confirmed' : 'Cleared'}</span> by {fraud.review.reviewed_by ?? 'a reviewer'}: {fraud.review.note}</p>
      ) : null}
      {fraud.status === 'pending_review' && canReview ? (
        <div className="mt-4">
          <label htmlFor="fraud-note" className="text-sm font-semibold">What did you check?</label>
          <textarea id="fraud-note" value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={1000}
            placeholder="e.g. Called both borrowers: they are sisters sharing one phone."
            className="mt-1 w-full rounded-xl border border-line-strong bg-surface p-2.5 text-sm" />
          <div className="flex gap-2">
            <Btn primary disabled={busy || note.trim().length < 10} onClick={() => onReview({ outcome: 'cleared', note })}>Clear flags</Btn>
            <Btn danger disabled={busy || note.trim().length < 10} onClick={() => onReview({ outcome: 'confirmed', note })}>Confirm fraud</Btn>
          </div>
          <p className="mt-2 text-xs text-muted">Confirmed fraud blocks approval; decline the application with “suspected fraud”.</p>
        </div>
      ) : null}
      {canRerun && fraud.status !== 'confirmed' ? <Btn small disabled={busy} onClick={onRerun}>Run checks again</Btn> : null}
    </Panel>
  );
}

function PolicyPanel({ policy }: { policy: NonNullable<NonNullable<ApplicationDto['score']>['policy']> }) {
  const fired = policy.rules.filter((r) => r.fired);
  const [all, setAll] = useState(false);
  const tone = policy.outcome === 'decline' ? 'text-danger' : policy.outcome === 'refer' ? 'text-warn' : 'text-forest-700';
  return (
    <Panel title="Policy rules" aside={<span className={`text-xs font-bold uppercase ${tone}`}>{policy.outcome}</span>}>
      {fired.length ? null : <p className="text-sm text-muted">All {policy.rules.length} rules passed.</p>}
      <ul className="divide-y divide-line text-sm">
        {(all ? policy.rules : fired).map((r) => (
          <li key={r.id} className="py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-xs font-semibold">{r.id}</span>
              <span className={`text-xs font-semibold ${r.fired ? (r.outcome === 'decline' ? 'text-danger' : 'text-warn') : 'text-muted'}`}>{r.fired ? r.outcome : 'passed'}</span>
            </div>
            {r.fired ? <div className="text-ink-soft">{r.reason_text}</div> : null}
            <div className="text-xs text-muted">{Object.entries(r.values).map(([k, v]) => `${k} = ${v === null ? 'unknown' : String(v)}`).join(' · ')}</div>
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => setAll(!all)} className="mt-2 text-xs font-semibold text-forest-700 hover:underline">{all ? 'Show fired rules only' : `Show all ${policy.rules.length} rules`}</button>
    </Panel>
  );
}

/** Re-runs the stored score run (inputs, scorecard version, rules and facts) and compares it with what was recorded. */
function ReplayPanel({ appId }: { appId: string }) {
  const { call } = useSession();
  const [r, setR] = useState<ReplayDto | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = () => {
    setErr(null);
    call<ReplayDto>(`/applications/${appId}/replay`).then(setR).catch((e: unknown) => setErr(e instanceof ApiError ? e.message : 'Replay failed'));
  };
  return (
    <Panel title="Replay" aside={<Btn small onClick={run}>Replay score</Btn>}>
      <p className="text-sm text-muted">Re-runs the stored inputs through the same scorecard version and rules.</p>
      {err ? <p className="mt-2 text-sm text-danger">{err}</p> : null}
      {r ? (
        r.status === 'match' ? (
          <p className="mt-2 text-sm font-semibold text-forest-700">Identical result ({r.scorecard_version}).</p>
        ) : (
          <div className="mt-2 text-sm text-danger">
            <p className="font-semibold">The replay differs from the recorded result:</p>
            <ul className="list-disc pl-5">{r.diffs.map((d) => <li key={d}>{d}</li>)}</ul>
          </div>
        )
      ) : null}
    </Panel>
  );
}

const READABLE = new Set<string>(['id_front', 'payslip']);
const CHECK_TONE = { match: 'text-forest-700', mismatch: 'text-danger', not_found: 'text-warn', not_compared: 'text-muted' } as const;

/** What the document reading found (docs/11 §3). It never decides: the officer still verifies or rejects the document. */
function ReadingChecks({ reading, currency }: { reading: NonNullable<ApplicationDto['documents'][number]['reading']>; currency: string }) {
  if (reading.status !== 'read') {
    return <div className="mt-1 text-xs text-warn">{reading.status === 'unreadable' ? 'Could not read this document. Check it by eye.' : 'This file type cannot be read. Check it by eye.'}</div>;
  }
  return (
    <div className="mt-1 space-y-0.5 text-xs">
      {reading.stale ? <div className="text-warn">A newer file was uploaded after this reading. Read it again.</div> : null}
      {reading.checks.map((c) => <div key={c.field} className={CHECK_TONE[c.result]}>{c.message}</div>)}
      {reading.payslip?.net_pay ? (
        <div className="text-muted">Payslip: net {formatMoney(reading.payslip.net_pay, reading.payslip.currency ?? currency)}{reading.payslip.pay_date ? ` · paid ${formatDate(reading.payslip.pay_date)}` : ''}</div>
      ) : null}
      <div className="text-muted">Read {reading.read_at ? formatDate(reading.read_at) : ''}{reading.read_by ? ` by ${reading.read_by}` : ''}. Check each value against the document before you verify it.</div>
    </div>
  );
}

/** The product's instant-decision rule (docs/11 §1): a fixed rule on the scorecard result, not a model. */
function InstantDecisionPanel({ decision }: { decision: NonNullable<ApplicationDto['instant_decision']> }) {
  const title = decision.applied ? (decision.outcome === 'approve' ? 'Approved instantly' : 'Declined instantly') : 'Sent for a person to decide';
  return (
    <Panel title={title} aside={<span className="font-mono text-xs text-muted">{decision.version}</span>}>
      <ul className="list-disc pl-5 text-sm text-ink-soft">{decision.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
    </Panel>
  );
}

function ViewFile({ fileId }: { fileId: string }) {
  const { call } = useSession();
  return (
    <button type="button" className="rounded-lg px-2 py-1 text-xs font-semibold text-forest-700 hover:bg-forest-50"
      onClick={async () => window.open((await call<FileUrlResponse>(`/files/${fileId}/url`)).url, '_blank', 'noopener')}>
      View
    </button>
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

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-canvas p-3">
      <div className="text-xs font-semibold uppercase tracking-wider text-muted">{label}</div>
      <div className="mt-1 text-xl font-bold capitalize">{value}</div>
    </div>
  );
}

function Btn({ children, onClick, primary, danger, small, disabled }: { children: ReactNode; onClick(): void; primary?: boolean; danger?: boolean; small?: boolean; disabled?: boolean }) {
  const tone = primary ? 'bg-forest-800 text-white hover:bg-forest-700' : danger ? 'border border-danger/30 text-danger hover:bg-danger-soft' : 'border border-line-strong hover:bg-canvas';
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={`${small ? 'h-8 px-2.5 text-xs' : 'mt-3 h-10 px-4 text-sm'} rounded-xl font-semibold transition disabled:opacity-50 ${tone}`}>
      {children}
    </button>
  );
}
