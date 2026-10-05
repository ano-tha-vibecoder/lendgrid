import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { creditDecisions, decisionSignoffs, newId, scoreRuns, users, withTenant, type Db, type Tx } from '@lendgrid/db';
import type { DecisionRequest, ScoreRunRequest, SignoffRequest } from '@lendgrid/schemas';
import {
  applyPolicy, assess, BLANK_APPLICANT, CHAMPION, evaluatePolicy, SCORECARDS, whatIf, type Applicant, type Assessment, type CategoryOverrides, type DocFlag,
  type Facts, type PolicyRule, type Txn,
} from '@lendgrid/scoring';
import { AppError } from '../../common/app-error.js';
import { CryptoService } from '../../common/crypto.service.js';
import { DB } from '../../common/database.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import type { Principal } from '../identity/index.js';

/** Everything needed to replay a run. Encrypted at rest: it holds the applicant's name and statement rows. */
interface StoredInputs {
  applicant: Applicant;
  rows: Txn[] | null;
  skipped: number;
  overrides: CategoryOverrides;
  docFlags: DocFlag[];
  /** Policy rules and the pre-score facts they ran against (application runs). Absent on older runs. */
  policy?: { rules: PolicyRule[]; facts: Facts };
}

/**
 * Scorecard plus policy (docs/06 §1 steps 2–6): the policy can only make the recommendation stricter, and a decline
 * carries no limit. Used by score() and replay(), so both always combine them the same way.
 */
function finalOutcome(a: Assessment, policy: StoredInputs['policy']) {
  if (!policy) return { recommendation: a.rec, limit: a.limit, policy: null };
  const facts: Facts = {
    ...policy.facts,
    'score.value': a.score,
    'score.band': a.band,
    'affordability.max_installment': Math.round(Math.max(0, a.maxInst) * 100) / 100,
    'affordability.max_amount': Math.round(Math.max(0, a.maxAmt) * 100) / 100,
  };
  const result = evaluatePolicy(policy.rules, facts);
  const recommendation = applyPolicy(a.rec, result);
  return { recommendation, limit: recommendation === 'decline' ? 0 : a.limit, policy: result };
}

const toMinor = (usd: number) => BigInt(Math.round(usd * 100));
const toUsd = (minor: bigint) => Number(minor) / 100;
const aad = (tenantId: string, id: string) => `${tenantId}|score_run|${id}`;

export interface ScoreRunDto {
  id: string;
  applicant_ref: string;
  run_id: string;
  scorecard_version: string;
  score: number;
  band: string;
  recommendation: 'approve' | 'refer' | 'decline';
  limit: number;
  max_affordable: number;
  result: Record<string, unknown>;
  created_at: string;
}

export interface DecisionDto {
  id: string;
  score_run_id: string;
  applicant_ref: string;
  run_id: string;
  scorecard_version: string;
  decided_by: string;
  system: { recommendation: string; limit: number; score: number; band: string };
  decision: 'approve' | 'refer' | 'decline';
  amount: number;
  is_override: boolean;
  reason_category: string | null;
  reason: string;
  above_cap: boolean;
  needs_signoff: boolean;
  status: 'final' | 'awaiting sign-off' | 'sign-off refused';
  signoff: { by: string; approved: boolean; note: string; at: string } | null;
  created_at: string;
}

/** The parts of an assessment worth keeping in plain form: derived values, no names or statement text. */
function resultSummary(a: Assessment, rows: Txn[] | null, opts: { skipped: number; overrides: CategoryOverrides; docFlags: DocFlag[] }) {
  return {
    factors: a.factors.map((f) => ({ key: f.key, label: f.label, points: f.pts, max: f.max })),
    reasons_against: a.negs.map((f) => f.neg),
    reasons_for: a.poss.map((f) => f.pos),
    knock_outs: a.knock,
    warnings: a.warnings,
    input_issues: a.inputIssues,
    income_used: Math.round(a.income * 100) / 100,
    season_net: Math.round(a.seasonNet * 100) / 100,
    max_installment: Math.round(Math.max(0, a.maxInst) * 100) / 100,
    dsr_cap: a.card.dsrCap,
    statement_quality: a.F ? { level: a.F.quality.level, issues: a.F.quality.issues, corrected: a.F.quality.corrected } : null,
    what_if: whatIf(a, rows, { ...opts, card: a.card }).map((w) => ({ change: w.change, recommendation: w.rec, limit: w.limit })),
    apr_bps: a.aprBps,
  };
}

@Injectable()
export class DecisioningService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
  ) {}

  /**
   * `link.applicationId` links the run to an application. The applications module checks consent on the server:
   * `statementConsent` is its statement_analysis check, separate from `body.consent` (the bureau check).
   */
  async score(
    p: Principal, body: ScoreRunRequest, meta: RequestMeta,
    link: { applicationId?: string; policy?: { rules: PolicyRule[]; facts: Facts }; statementId?: string; statementConsent?: boolean } = {},
  ): Promise<ScoreRunDto> {
    const card = SCORECARDS[body.scorecard_version ?? CHAMPION.version];
    if (!card) throw new AppError(422, 'SCORECARD_UNKNOWN', 'Unknown scorecard version', `Available: ${Object.keys(SCORECARDS).join(', ')}`);
    // Consent gate (CLAUDE.md rule 8): no consent, no statement analysis and no bureau data.
    if (!(link.statementConsent ?? body.consent.given) && body.statement) throw new AppError(422, 'CONSENT_REQUIRED', 'Consent is required to analyse a statement');
    const applicant: Applicant = { ...BLANK_APPLICANT, ...body.applicant, ...(body.consent.given ? {} : { bureau: 'nofile' as const }) };
    const rows = body.statement?.rows ?? null;
    const opts = {
      skipped: body.statement?.skipped ?? 0,
      overrides: Object.fromEntries(Object.entries(body.statement?.overrides ?? {}).map(([k, c]) => [Number(k), c])) as CategoryOverrides,
      docFlags: body.statement?.doc_flags ?? [],
    };
    const a = assess(applicant, rows, { ...opts, card });
    const id = newId();
    const inputs: StoredInputs = { applicant, rows, ...opts, ...(link.policy ? { policy: link.policy } : {}) };
    const inputsEnc = this.crypto.encrypt(new TextEncoder().encode(JSON.stringify(inputs)), aad(p.tenantId, id));
    const final = finalOutcome(a, inputs.policy);
    const result = { ...resultSummary(a, rows, opts), scorecard_recommendation: a.rec, ...(final.policy ? { policy: final.policy } : {}) };

    const [row] = await withTenant(this.db, p.tenantId, async (tx) => {
      const inserted = await tx
        .insert(scoreRuns)
        .values({
          id, tenantId: p.tenantId, applicantRef: body.applicant_ref, runId: a.runId, scorecardVersion: a.version, inputsEnc,
          consentGiven: body.consent.given, consentVersion: body.consent.version, score: a.score, band: a.band, recommendation: final.recommendation,
          limitMinor: toMinor(final.limit), maxAffordableMinor: toMinor(Math.floor(a.maxAmt * 100) / 100),
          inputErrors: a.inputIssues.filter((i) => i.level === 'error').length, result, createdBy: p.userId,
          applicationId: link.applicationId ?? null,
          statementId: link.statementId ?? null,
        })
        .returning();
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'score_run.create', entityType: 'score_run', entityId: id,
        after: { scorecard_version: a.version, run_id: a.runId, score: a.score, band: a.band, recommendation: final.recommendation, limit: final.limit, policy: final.policy?.outcome ?? null }, meta,
      });
      return inserted;
    });
    return this.runDto(row!);
  }

  async decide(p: Principal, body: DecisionRequest, meta: RequestMeta): Promise<DecisionDto> {
    const id = newId();
    await withTenant(this.db, p.tenantId, async (tx) => {
      const [run] = await tx.select().from(scoreRuns).where(eq(scoreRuns.id, body.score_run_id));
      if (!run) throw new AppError(404, 'NOT_FOUND', 'Score run not found');
      const [existing] = await tx.select({ id: creditDecisions.id }).from(creditDecisions).where(eq(creditDecisions.scoreRunId, run.id));
      if (existing) throw new AppError(409, 'ALREADY_DECIDED', 'This score run already has a decision', `Decision ${existing.id}`);

      // Recomputed here from the stored run; the client's view of override/cap is never trusted.
      const amountMinor = toMinor(body.amount);
      const isOverride = body.decision !== run.recommendation || amountMinor !== run.limitMinor;
      if (isOverride && (!body.reason_category || body.reason.length < 20))
        throw new AppError(422, 'OVERRIDE_REASON_REQUIRED', 'An override needs a reason category and an explanation of at least 20 characters');
      if (body.decision === 'approve' && run.inputErrors > 0)
        throw new AppError(422, 'INPUT_CHECK_FAILED', 'Inputs failed plausibility checks', 'Correct the inputs and score again before approving.');
      const aboveCap = body.decision === 'approve' && amountMinor > run.maxAffordableMinor;
      const needsSignoff = isOverride && body.decision === 'approve' && (aboveCap || run.recommendation === 'decline');

      await tx.insert(creditDecisions).values({
        id, tenantId: p.tenantId, scoreRunId: run.id, decidedBy: p.userId, decision: body.decision, amountMinor, isOverride,
        reasonCategory: isOverride ? body.reason_category : null, reason: isOverride ? body.reason : '', aboveCap, needsSignoff,
      });
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'decision.create', entityType: 'credit_decision', entityId: id,
        after: { score_run_id: run.id, system: run.recommendation, decision: body.decision, amount: body.amount, is_override: isOverride, above_cap: aboveCap, needs_signoff: needsSignoff },
        meta,
      });
    });
    return this.getDecision(p, id);
  }

  async signoff(p: Principal, decisionId: string, body: SignoffRequest, meta: RequestMeta): Promise<DecisionDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const [d] = await tx.select().from(creditDecisions).where(eq(creditDecisions.id, decisionId));
      if (!d) throw new AppError(404, 'NOT_FOUND', 'Decision not found');
      if (!d.needsSignoff) throw new AppError(409, 'SIGNOFF_NOT_REQUIRED', 'This decision does not need a sign-off');
      if (d.decidedBy === p.userId) throw new AppError(403, 'MAKER_CHECKER', 'You cannot sign off your own decision');
      const [prior] = await tx.select({ id: decisionSignoffs.id }).from(decisionSignoffs).where(eq(decisionSignoffs.decisionId, d.id));
      if (prior) throw new AppError(409, 'ALREADY_SIGNED_OFF', 'This decision has already been signed off');
      const id = newId();
      await tx.insert(decisionSignoffs).values({ id, tenantId: p.tenantId, decisionId: d.id, signedBy: p.userId, approved: body.approved, note: body.note });
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: body.approved ? 'decision.signoff.approve' : 'decision.signoff.refuse',
        entityType: 'credit_decision', entityId: d.id, after: { approved: body.approved }, meta,
      });
    });
    return this.getDecision(p, decisionId);
  }

  async listDecisions(p: Principal, limit = 50): Promise<DecisionDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      // The explicit tenant filter duplicates RLS on purpose: it lets the planner use (tenant_id, created_at).
      const ds = await tx
        .select()
        .from(creditDecisions)
        .where(eq(creditDecisions.tenantId, p.tenantId))
        .orderBy(desc(creditDecisions.createdAt))
        .limit(Math.min(Math.max(1, limit), 200));
      return this.decorate(tx, ds);
    });
  }

  async getDecision(p: Principal, id: string): Promise<DecisionDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const ds = await tx.select().from(creditDecisions).where(eq(creditDecisions.id, id));
      if (!ds.length) throw new AppError(404, 'NOT_FOUND', 'Decision not found');
      return (await this.decorate(tx, ds))[0]!;
    });
  }

  /** Re-runs a stored score run on its original scorecard version and compares the result. */
  async replay(p: Principal, runId: string) {
    const run = await withTenant(this.db, p.tenantId, async (tx) => (await tx.select().from(scoreRuns).where(eq(scoreRuns.id, runId)))[0]);
    if (!run) throw new AppError(404, 'NOT_FOUND', 'Score run not found');
    const card = SCORECARDS[run.scorecardVersion];
    if (!card) throw new AppError(422, 'SCORECARD_UNKNOWN', `Scorecard ${run.scorecardVersion} is not available to replay`);
    let inputs: StoredInputs;
    try {
      inputs = JSON.parse(this.crypto.decrypt(run.inputsEnc, aad(p.tenantId, run.id)).toString('utf8')) as StoredInputs;
    } catch {
      throw new AppError(409, 'INPUTS_UNREADABLE', 'The stored inputs for this run cannot be decrypted');
    }
    const now = assess(inputs.applicant, inputs.rows, { card, skipped: inputs.skipped, overrides: inputs.overrides, docFlags: inputs.docFlags });
    const final = finalOutcome(now, inputs.policy);
    const diffs: string[] = [];
    if (now.runId !== run.runId) diffs.push(`run ID ${now.runId} ≠ ${run.runId}`);
    if (now.score !== run.score) diffs.push(`score ${now.score} ≠ ${run.score}`);
    if (now.band !== run.band) diffs.push(`band ${now.band} ≠ ${run.band}`);
    if (final.recommendation !== run.recommendation) diffs.push(`recommendation ${final.recommendation} ≠ ${run.recommendation}`);
    if (toMinor(final.limit) !== run.limitMinor) diffs.push(`offer ${final.limit} ≠ ${toUsd(run.limitMinor)}`);
    const stored = (run.result as { policy?: { outcome: string } }).policy?.outcome ?? null;
    if ((final.policy?.outcome ?? null) !== stored) diffs.push(`policy ${final.policy?.outcome ?? 'none'} ≠ ${stored ?? 'none'}`);
    return { score_run_id: run.id, scorecard_version: run.scorecardVersion, status: diffs.length ? 'differs' : 'match', diffs };
  }

  private async decorate(tx: Tx, ds: (typeof creditDecisions.$inferSelect)[]): Promise<DecisionDto[]> {
    if (!ds.length) return [];
    // Summary columns only: inputs_enc holds the whole statement and is never needed for a list.
    const runs = await tx
      .select({
        id: scoreRuns.id, applicantRef: scoreRuns.applicantRef, runId: scoreRuns.runId, scorecardVersion: scoreRuns.scorecardVersion,
        recommendation: scoreRuns.recommendation, limitMinor: scoreRuns.limitMinor, score: scoreRuns.score, band: scoreRuns.band,
      })
      .from(scoreRuns)
      .where(inArray(scoreRuns.id, ds.map((d) => d.scoreRunId)));
    const signs = await tx.select().from(decisionSignoffs).where(inArray(decisionSignoffs.decisionId, ds.map((d) => d.id)));
    const people = await tx
      .select({ id: users.id, name: users.fullName })
      .from(users)
      .where(and(inArray(users.id, [...ds.map((d) => d.decidedBy), ...signs.map((s) => s.signedBy)])));
    const name = (id: string) => people.find((u) => u.id === id)?.name ?? id;
    return ds.map((d) => {
      const run = runs.find((r) => r.id === d.scoreRunId)!;
      const s = signs.find((x) => x.decisionId === d.id) ?? null;
      return {
        id: d.id,
        score_run_id: d.scoreRunId,
        applicant_ref: run.applicantRef,
        run_id: run.runId,
        scorecard_version: run.scorecardVersion,
        decided_by: name(d.decidedBy),
        system: { recommendation: run.recommendation, limit: toUsd(run.limitMinor), score: run.score, band: run.band },
        decision: d.decision,
        amount: toUsd(d.amountMinor),
        is_override: d.isOverride,
        reason_category: d.reasonCategory,
        reason: d.reason,
        above_cap: d.aboveCap,
        needs_signoff: d.needsSignoff,
        status: !d.needsSignoff ? 'final' : !s ? 'awaiting sign-off' : s.approved ? 'final' : 'sign-off refused',
        signoff: s ? { by: name(s.signedBy), approved: s.approved, note: s.note, at: s.createdAt.toISOString() } : null,
        created_at: d.createdAt.toISOString(),
      };
    });
  }

  /** The decision made on a score run, if any (lets callers recover idempotently). */
  async decisionForRun(p: Principal, scoreRunId: string): Promise<DecisionDto | null> {
    const [d] = await withTenant(this.db, p.tenantId, (tx) => tx.select({ id: creditDecisions.id }).from(creditDecisions).where(eq(creditDecisions.scoreRunId, scoreRunId)));
    return d ? this.getDecision(p, d.id) : null;
  }

  /** Summary of one run for other modules' read models (no inputs). Null if it does not exist. */
  async scoreRunSummary(p: Principal, id: string): Promise<ScoreRunDto | null> {
    const [row] = await withTenant(this.db, p.tenantId, (tx) => tx.select().from(scoreRuns).where(eq(scoreRuns.id, id)));
    return row ? this.runDto(row) : null;
  }

  private runDto(r: typeof scoreRuns.$inferSelect): ScoreRunDto {
    return {
      id: r.id, applicant_ref: r.applicantRef, run_id: r.runId, scorecard_version: r.scorecardVersion, score: r.score, band: r.band,
      recommendation: r.recommendation, limit: toUsd(r.limitMinor), max_affordable: toUsd(r.maxAffordableMinor),
      result: r.result as Record<string, unknown>, created_at: r.createdAt.toISOString(),
    };
  }
}
