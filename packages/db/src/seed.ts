import { createHash, randomBytes } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { and, eq } from 'drizzle-orm';
import { CHART_OF_ACCOUNTS } from './chart-of-accounts.js';
import { newId } from './ids.js';
import {
  approvalLimits,
  applicationDocuments,
  applications,
  fraudChecks,
  fraudReviews,
  privacySettings,
  dataSubjectRequests,
  breachIncidents,
  auditLog,
  borrowerGroups,
  borrowers,
  branches,
  businesses,
  collectionActions,
  collectionCases,
  consents,
  dailyRuns,
  creditDecisions,
  decisionSignoffs,
  devices,
  farms,
  files,
  statements,
  groupMembers,
  journalEntries,
  journalLines,
  loanImports,
  loans,
  installments,
  disbursements,
  kycChecks,
  ledgerAccounts,
  loanProducts,
  notificationSettings,
  notificationTemplates,
  notifications,
  paymentChannels,
  paymentCheckouts,
  paymentImports,
  paymentLinks,
  payoutBatches,
  payments,
  portfolioSnapshots,
  exports as exportsTable,
  phoneVerifications,
  promisesToPay,
  scoreRuns,
  syncMutations,
  roles,
  sessions,
  tenantDirectory,
  tenants,
  userRoles,
  userTokens,
  users,
  webhookEvents,
} from './schema/index.js';
import { withTenant, type Db } from './tenant.js';

/** System roles from docs/02-PRODUCT.md §6.1 A. Permission strings are checked server-side. */
export const SYSTEM_ROLES: Record<string, string[]> = {
  Admin: ['*'],
  'Branch Manager': [
    'role.read', 'borrower.read', 'borrower.write', 'application.read', 'application.approve', 'loan.read', 'report.read',
    'application.score', 'application.decide', 'application.override.signoff', 'product.read', 'borrower.kyc', 'borrower.view_pii', 'device.manage', 'application.verify',
    'loan.offer', 'loan.disburse.create', 'payment.write', 'payment.link', 'collection.write', 'report.export', 'fraud.review',
  ],
  'Loan Officer': [
    'borrower.read', 'borrower.write', 'application.read', 'application.write', 'loan.read', 'application.score', 'application.decide',
    'product.read', 'loan.offer', 'payment.link', 'collection.write',
  ],
  'Credit Analyst': [
    'borrower.read', 'borrower.view_pii', 'application.read', 'application.approve', 'loan.read',
    'application.score', 'application.decide', 'application.override.signoff', 'product.read', 'borrower.kyc', 'application.verify',
    'fraud.review',
  ],
  Collections: ['borrower.read', 'loan.read', 'collection.write', 'payment.link', 'product.read'],
  Finance: [
    'loan.read', 'loan.disburse.create', 'loan.disburse.approve', 'payment.write', 'payment.link', 'payment.reverse.approve', 'report.read', 'report.export', 'product.read', 'ledger.read',
  ],
  Auditor: ['borrower.read', 'application.read', 'loan.read', 'report.read', 'report.export', 'audit.read', 'product.read', 'ledger.read'],
  // Data protection officer (docs/10-DATA-PROTECTION.md): requests, access exports (full PII), breaches, record of processing.
  'Data Protection Officer': ['privacy.manage', 'borrower.read', 'borrower.view_pii', 'application.read', 'loan.read', 'audit.read'],
};

/** Fixed ids so seeding is idempotent and tests can refer to the demo tenants. */
export const DEMO_TENANTS = [
  { id: '01926f00-0000-7000-8000-000000000001', name: 'Demo Microfinance Harare', slug: 'harare', branchCodes: ['HRE', 'CHT'] },
  { id: '01926f00-0000-7000-8000-000000000002', name: 'Demo Credit Bulawayo', slug: 'byo', branchCodes: ['BYO', 'GWE'] },
] as const;

/**
 * Seeds two demo tenants with branches, system roles, users, approval limits, a device, a session and
 * an audit entry. Run as the migration owner: the app role cannot write tenant_directory.
 * Every tenancy/identity table gets rows for both tenants so the RLS suite has something to leak.
 * Development and test only.
 */
export async function seedDemoTenants(db: Db, password: string): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to seed demo data in production');
  const passwordHash = await hash(password);

  for (const t of DEMO_TENANTS) {
    await withTenant(db, t.id, async (tx) => {
      const existing = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, t.id));
      if (existing.length > 0) return;

      await tx.insert(tenants).values({ id: t.id, name: t.name, status: 'trial' });
      await tx.insert(tenantDirectory).values({ slug: t.slug, tenantId: t.id });

      const branchIds = t.branchCodes.map(() => newId());
      await tx.insert(branches).values(
        t.branchCodes.map((code, i) => ({ id: branchIds[i]!, tenantId: t.id, code, name: `${code} branch` })),
      );

      const roleIds: Record<string, string> = {};
      await tx.insert(roles).values(
        Object.entries(SYSTEM_ROLES).map(([name, permissions]) => {
          roleIds[name] = newId();
          return { id: roleIds[name]!, tenantId: t.id, name, permissions, isSystem: true };
        }),
      );

      const adminId = newId();
      const officerId = newId();
      const managerId = newId();
      await tx.insert(users).values([
        { id: adminId, tenantId: t.id, email: `admin@${t.slug}.demo`, fullName: 'Demo Admin', passwordHash, status: 'active' },
        { id: officerId, tenantId: t.id, email: `officer@${t.slug}.demo`, fullName: 'Demo Officer', passwordHash, status: 'active' },
        { id: managerId, tenantId: t.id, email: `manager@${t.slug}.demo`, fullName: 'Demo Branch Manager', passwordHash, status: 'active' },
      ]);
      await tx.insert(userRoles).values([
        { id: newId(), tenantId: t.id, userId: adminId, roleId: roleIds.Admin! },
        { id: newId(), tenantId: t.id, userId: officerId, roleId: roleIds['Loan Officer']!, branchId: branchIds[0]! },
        { id: newId(), tenantId: t.id, userId: managerId, roleId: roleIds['Branch Manager']!, branchId: branchIds[0]! },
      ]);
      await tx.insert(approvalLimits).values([
        { id: newId(), tenantId: t.id, roleId: roleIds['Loan Officer']!, action: 'application.approve', currency: 'USD', maxAmountMinor: 50_000n },
        { id: newId(), tenantId: t.id, roleId: roleIds['Credit Analyst']!, action: 'application.approve', currency: 'USD', maxAmountMinor: 500_000n },
        { id: newId(), tenantId: t.id, roleId: roleIds['Branch Manager']!, action: 'application.approve', currency: 'USD', maxAmountMinor: 200_000n },
        { id: newId(), tenantId: t.id, roleId: roleIds['Branch Manager']!, action: 'application.approve', currency: 'ZWG', maxAmountMinor: 5_000_000n },
      ]);

      const deviceId = newId();
      await tx.insert(devices).values({ id: deviceId, tenantId: t.id, userId: officerId, platform: 'android', appVersion: '0.0.0', name: 'Seed phone' });
      await tx.insert(sessions).values({
        id: newId(),
        tenantId: t.id,
        userId: officerId,
        deviceId,
        refreshTokenHash: createHash('sha256').update(randomBytes(32)).digest('hex'),
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
      });
      await tx.insert(auditLog).values({ tenantId: t.id, actorType: 'system', action: 'tenant.seed', entityType: 'tenant', entityId: t.id });
      // A used invite link for the officer, so user_tokens has rows for the RLS suite (the hash matches no real secret).
      await tx.insert(userTokens).values({
        id: newId(), tenantId: t.id, userId: officerId, purpose: 'invite', tokenHash: createHash('sha256').update(randomBytes(32)).digest('hex'),
        createdBy: adminId, expiresAt: new Date(Date.now() + 7 * 86_400_000), usedAt: new Date(),
      });
      // An empty, closed EcoPay batch, so payout_batches has rows for the RLS suite.
      await tx.insert(payoutBatches).values({
        id: newId(), tenantId: t.id, channel: 'ecocash', currency: 'USD', itemCount: 0, totalMinor: 0n, status: 'closed', createdBy: adminId, closedAt: new Date(),
      });

      // One overridden decision with its sign-off, so the decisioning tables have rows for the RLS suite.
      // inputs_enc is a marker, not real ciphertext: replaying a seed run reports INPUTS_UNREADABLE.
      const runId = newId();
      const decisionId = newId();
      await tx.insert(scoreRuns).values({
        id: runId, tenantId: t.id, applicantRef: 'SEED-0001', runId: 'seed0000', scorecardVersion: 'expert-0.2.0',
        inputsEnc: new TextEncoder().encode('seed'), consentGiven: true, consentVersion: 'seed', score: 500, band: 'E',
        recommendation: 'decline', limitMinor: 0n, maxAffordableMinor: 30_000n, result: { seed: true }, createdBy: officerId,
      });
      await tx.insert(creditDecisions).values({
        id: decisionId, tenantId: t.id, scoreRunId: runId, decidedBy: officerId, decision: 'approve', amountMinor: 20_000n,
        isOverride: true, reasonCategory: 'Policy exception', reason: 'Seed row: committee exception for a long-standing client',
        aboveCap: false, needsSignoff: true,
      });
      await tx.insert(decisionSignoffs).values({ id: newId(), tenantId: t.id, decisionId, signedBy: managerId, approved: true, note: 'seed' });

      // Borrowers: an individual trader with a business and farm profile, and a solidarity group she belongs to.
      // No national ID or phone: those need the API's encryption and blind-index keys, which the seed does not have.
      const traderId = newId();
      const groupId = newId();
      await tx.insert(borrowers).values([
        {
          id: traderId, tenantId: t.id, branchId: branchIds[0]!, type: 'individual', displayName: 'Tendai Moyo', firstName: 'Tendai',
          lastName: 'Moyo', nameKey: 'moyo tendai', dateOfBirth: '1988-04-12', gender: 'female', district: 'Harare', province: 'Harare',
          assignedOfficerId: officerId, createdBy: officerId,
        },
        { id: groupId, tenantId: t.id, branchId: branchIds[0]!, type: 'group', displayName: 'Mbare Market Women', createdBy: officerId },
      ]);
      await tx.insert(businesses).values({
        id: newId(), tenantId: t.id, borrowerId: traderId, name: 'Tendai Vegetables', sector: 'retail_food', premises: 'market_stall',
        registrationStatus: 'council_licence', startedOn: '2019-02-01', employees: 1, currency: 'USD', verifiedDailySalesMinor: 4_500n,
      });
      await tx.insert(farms).values({
        id: newId(), tenantId: t.id, borrowerId: traderId, hectares: '0.50', tenure: 'communal', irrigation: false,
        crops: [{ crop: 'maize', ha: 0.5, season: '2026/27' }],
      });
      await tx.insert(borrowerGroups).values({ borrowerId: groupId, tenantId: t.id, meetingDay: 'thu', meetingLocation: 'Mbare Musika', liability: 'joint' });
      await tx.insert(groupMembers).values({ tenantId: t.id, groupBorrowerId: groupId, memberBorrowerId: traderId, role: 'chair', joinedOn: '2025-01-01' });
      const signatureId = newId();
      await tx.insert(files).values({
        id: signatureId, tenantId: t.id, ownerType: 'borrower', ownerId: traderId, kind: 'signature', storageKey: `seed/${t.id}/${signatureId}`,
        mime: 'image/png', sizeBytes: 4, sha256: new Uint8Array(32), status: 'uploaded', scanStatus: 'not_scanned', createdBy: officerId,
        uploadedAt: new Date(),
      });
      await tx.insert(consents).values(
        (['data_processing', 'statement_analysis'] as const).map((purpose) => ({
          id: newId(), tenantId: t.id, borrowerId: traderId, purpose, granted: true, textVersion: 'consent-en-2026-10-v1', language: 'en' as const,
          channel: 'branch' as const, evidenceFileId: signatureId, capturedBy: officerId,
        })),
      );
      // A statement upload the analyser could not read (a phone photo saved as PDF). Parsed analyses need the data
      // key to encrypt their rows, so the seed only has this one.
      const statementFileId = newId();
      await tx.insert(files).values({
        id: statementFileId, tenantId: t.id, ownerType: 'borrower', ownerId: traderId, kind: 'statement', storageKey: `seed/${t.id}/${statementFileId}`,
        mime: 'application/pdf', sizeBytes: 5, sha256: new Uint8Array(32), status: 'uploaded', scanStatus: 'not_scanned', createdBy: officerId,
        uploadedAt: new Date(),
      });
      await tx.insert(statements).values({
        id: newId(), tenantId: t.id, borrowerId: traderId, fileId: statementFileId, sourceHint: 'ecocash', parseStatus: 'unsupported', pages: 1,
        error: 'The PDF has no text layer (a scan or photo). Ask for the original statement download.', createdBy: officerId,
      });
      await tx.insert(phoneVerifications).values({
        id: newId(), tenantId: t.id, borrowerId: traderId, phoneBidx: new Uint8Array(32), codeHash: new Uint8Array(32),
        expiresAt: new Date(Date.now() - 60_000), createdBy: officerId,
      });
      await tx.insert(kycChecks).values({
        id: newId(), tenantId: t.id, borrowerId: traderId, provider: 'manual', checkType: 'document', result: 'review',
        notes: 'Seed: ID photo awaiting branch check', performedBy: managerId,
      });

      // One synced mutation from the officer's phone (the borrower above, as if captured offline).
      await tx.insert(syncMutations).values({
        tenantId: t.id, mutationId: newId(), deviceId, userId: officerId, batchId: newId(), type: 'borrower.create', status: 'applied',
        result: { server_ids: { borrower_id: traderId } },
      });

      // Products: a live weekly trader loan with a draft repricing, and a monthly SME loan in ZiG.
      const activatedAt = new Date();
      const traderV1 = newId();
      const trader = {
        tenantId: t.id, code: 'TRADER-WK', name: 'Market trader weekly', segment: 'informal_trader' as const, currency: 'USD',
        borrowerTypes: ['individual', 'business'], minAmountMinor: 5_000n, maxAmountMinor: 100_000n, minTerm: 4, maxTerm: 26,
        termUnit: 'week' as const, repaymentFrequency: 'weekly' as const, interestMethod: 'flat' as const, interestRateBps: 1_000,
        interestRatePeriod: 'month' as const,
        fees: [{ code: 'ARR', type: 'percent' as const, value_bps: 300, timing: 'upfront_deducted' as const }],
        penalty: { type: 'percent_of_arrears' as const, value_bps: 500, per: 'month' as const, grace_days: 3, cap_bps_of_principal: 10_000 },
        allocationOrder: ['penalty', 'fee', 'interest', 'principal'], policy: { dsr_cap_bps: 5_000, max_concurrent_loans: 1, required_documents: ['id_front', 'stall_photo'] },
        createdBy: adminId,
      };
      await tx.insert(loanProducts).values([
        { ...trader, id: traderV1, version: 1, status: 'active', activatedBy: adminId, activatedAt },
        { ...trader, id: newId(), version: 2, name: 'Market trader weekly (2027 pricing)', interestRateBps: 900 },
        {
          id: newId(), tenantId: t.id, code: 'SME-ZWG', version: 1, name: 'SME working capital (ZiG)', segment: 'sme', currency: 'ZWG',
          borrowerTypes: ['business'], minAmountMinor: 500_000n, maxAmountMinor: 10_000_000n, minTerm: 3, maxTerm: 12, termUnit: 'month',
          repaymentFrequency: 'monthly', interestMethod: 'declining_equal_installment', interestRateBps: 6_000, interestRatePeriod: 'year',
          gracePeriods: 1, fees: [{ code: 'ADMIN', type: 'fixed', amount_minor: '50000', timing: 'upfront_added' }],
          allocationOrder: ['penalty', 'fee', 'interest', 'principal'], createdBy: adminId, status: 'active', activatedBy: adminId, activatedAt,
        },
      ]);

      // A draft application from Tendai for the live trader product, with its document checklist.
      const applicationId = newId();
      await tx.insert(applications).values({
        id: applicationId, tenantId: t.id, branchId: branchIds[0]!, borrowerId: traderId, productId: traderV1, officerId: officerId, currency: 'USD',
        requestedAmountMinor: 30_000n, requestedTerm: 8, purpose: 'Restock vegetables for the festive season', formVersion: 'trader-v1',
        data: { seed: true },
      });
      await tx.insert(applicationDocuments).values({ id: newId(), tenantId: t.id, applicationId, kind: 'id_front' });
      // A flagged fraud check on it, cleared by the manager (fraud tables need rows in both tenants for the RLS suite).
      const fraudCheckId = newId();
      await tx.insert(fraudChecks).values({
        id: fraudCheckId, tenantId: t.id, applicationId, rulesVersion: 'fraud-1.0', trigger: 'manual', runBy: managerId, outcome: 'flagged',
        facts: { seed: true },
        flags: [{ code: 'SHARED_PHONE', severity: 'medium', message: 'Seed flag', related: { borrower_ids: [], application_ids: [] } }],
      });
      await tx.insert(fraudReviews).values({
        id: newId(), tenantId: t.id, applicationId, fraudCheckId, outcome: 'cleared', note: 'Seed: phone belongs to a family member', reviewedBy: managerId,
      });

      // Data protection (0019): default deadlines, one closed access request and one closed breach drill per tenant.
      await tx.insert(privacySettings).values({ tenantId: t.id, dpoUserId: adminId, updatedBy: adminId });
      await tx.insert(dataSubjectRequests).values({
        id: newId(), tenantId: t.id, borrowerId: traderId, kind: 'access', channel: 'branch', receivedOn: '2026-10-01', dueOn: '2026-10-31',
        details: 'Seed: asked for a copy of her records', status: 'completed', outcome: 'Seed: export handed over at the branch', createdBy: managerId,
        closedBy: adminId, closedAt: new Date('2026-10-03T10:00:00Z'),
      });
      await tx.insert(breachIncidents).values({
        id: newId(), tenantId: t.id, title: 'Seed: breach drill', description: 'Seed: tabletop exercise, lost field phone (encrypted, wiped)',
        detectedAt: new Date('2026-10-05T08:00:00Z'), severity: 'low', containedAt: new Date('2026-10-05T09:00:00Z'), dataCategories: ['contact'],
        affectedEstimate: 0, rootCause: 'Seed: drill only', status: 'closed', closedAt: new Date('2026-10-05T12:00:00Z'), reportedBy: adminId, updatedBy: adminId,
      });

      // Chart of accounts in both currencies, an opening-float entry and its reversal.
      const accountIds = new Map<string, string>();
      await tx.insert(ledgerAccounts).values(
        (['USD', 'ZWG'] as const).flatMap((currency) =>
          CHART_OF_ACCOUNTS.map((a) => {
            const id = newId();
            accountIds.set(`${a.code}|${currency}`, id);
            return { id, tenantId: t.id, code: a.code, currency, type: a.type, name: a.name };
          }),
        ),
      );
      const usd = (code: string) => accountIds.get(`${code}|USD`)!;
      const openingId = newId();
      const reversalId = newId();
      await tx.insert(journalEntries).values([
        {
          id: openingId, tenantId: t.id, entryType: 'ADJUSTMENT', effectiveOn: '2026-01-01', memo: 'Seed: opening float',
          postedBy: adminId, idempotencyKey: 'seed:opening', fingerprint: 'seed',
        },
        {
          id: reversalId, tenantId: t.id, entryType: 'REVERSAL', effectiveOn: '2026-01-02', reversesEntryId: openingId,
          memo: 'Seed: reversal', postedBy: adminId, idempotencyKey: 'seed:reversal', fingerprint: 'seed',
        },
      ]);
      await tx.insert(journalLines).values([
        { tenantId: t.id, entryId: openingId, accountId: usd('DISBURSEMENT_CLEARING:BANK'), currency: 'USD', debitMinor: 1_000_000n },
        { tenantId: t.id, entryId: openingId, accountId: usd('OWNER_EQUITY'), currency: 'USD', creditMinor: 1_000_000n },
        { tenantId: t.id, entryId: reversalId, accountId: usd('DISBURSEMENT_CLEARING:BANK'), currency: 'USD', creditMinor: 1_000_000n },
        { tenantId: t.id, entryId: reversalId, accountId: usd('OWNER_EQUITY'), currency: 'USD', debitMinor: 1_000_000n },
      ]);

      // A loan migrated from the lender's old book (no application): active, paid out in cash, with its schedule.
      // The figures are illustrative seed data, not loan-engine output.
      const loanId = newId();
      const loanImportId = newId();
      await tx.insert(loanImports).values({
        id: loanImportId, tenantId: t.id, cutoverOn: '2026-09-01', filename: 'seed-loan-book.csv', idempotencyKey: 'seed:loan-import', rowsTotal: 1, rowsImported: 1,
        rowsDuplicate: 0, rowsRejected: 0, borrowersCreated: 0, totals: { USD: { loans: 1, principal: '200.00', principal_outstanding: '200.00', interest_fees_due: '0.00', repaid_to_date: '0.00' } },
        createdBy: adminId,
      });
      await tx.insert(loans).values({
        id: loanId, tenantId: t.id, branchId: branchIds[0]!, loanNumber: `${t.branchCodes[0]}-2026-SEED01`, borrowerId: traderId, productId: traderV1,
        officerId, currency: 'USD', principalMinor: 20_000n, term: 4, termUnit: 'week', termsSnapshot: { seed: true }, offer: { seed: true },
        aprBps: 0, state: 'ACTIVE', offeredBy: managerId, offerExpiresAt: new Date('2026-09-08T00:00:00Z'), acceptedAt: new Date('2026-09-01T08:00:00Z'),
        acceptedRecordedBy: officerId, disbursedOn: '2026-09-01', maturityOn: '2026-09-29',
        legacyNumber: `OLD/${t.branchCodes[0]}/0001`, importId: loanImportId,
      });
      await tx.insert(installments).values(
        [1, 2, 3, 4].map((seq) => ({
          id: newId(), tenantId: t.id, loanId, seq, dueOn: `2026-09-${String(1 + seq * 7).padStart(2, '0')}`, principalDueMinor: 5_000n, interestDueMinor: 500n,
        })),
      );
      const disbursementEntryId = newId();
      await tx.insert(journalEntries).values({
        id: disbursementEntryId, tenantId: t.id, entryType: 'DISBURSEMENT', effectiveOn: '2026-09-01', loanId, sourceType: 'seed',
        memo: 'Seed: migrated loan paid out in cash', postedBy: managerId, idempotencyKey: 'seed:disbursement', fingerprint: 'seed',
      });
      await tx.insert(journalLines).values([
        { tenantId: t.id, entryId: disbursementEntryId, accountId: usd('LOAN_PRINCIPAL_RECEIVABLE'), loanId, currency: 'USD', debitMinor: 20_000n },
        { tenantId: t.id, entryId: disbursementEntryId, accountId: usd('DISBURSEMENT_CLEARING:CASH'), loanId, currency: 'USD', creditMinor: 20_000n },
      ]);
      await tx.insert(disbursements).values({
        id: newId(), tenantId: t.id, loanId, channel: 'cash', amountMinor: 20_000n, currency: 'USD', status: 'confirmed', idempotencyKey: 'seed:disbursement',
        makerId: managerId, checkerId: adminId, approvedAt: new Date('2026-09-01T09:00:00Z'), providerRef: 'CASH-SEED-01', confirmedAt: new Date('2026-09-01T09:30:00Z'),
        confirmedBy: managerId, journalEntryId: disbursementEntryId,
      });

      // Repayments: a Paynow gateway in simulator mode, a cash payment that cleared instalment 1, a bank receipt
      // nobody could match (in suspense), a CSV import, an expired pay link with a failed checkout and its webhook.
      const channelId = newId();
      await tx.insert(paymentChannels).values({
        id: channelId, tenantId: t.id, provider: 'paynow', name: 'Paynow (sandbox)', currency: 'USD', mode: 'simulator',
        config: { auth_email: `payments@${t.slug}.demo` }, createdBy: adminId,
      });
      const paymentId = newId();
      const repaymentEntryId = newId();
      await tx.insert(journalEntries).values({
        id: repaymentEntryId, tenantId: t.id, entryType: 'REPAYMENT', effectiveOn: '2026-09-08', loanId, sourceType: 'payment', sourceId: paymentId,
        memo: 'Seed: instalment 1 paid in cash', postedBy: managerId, idempotencyKey: 'seed:repayment', fingerprint: 'seed',
      });
      await tx.insert(journalLines).values([
        { tenantId: t.id, entryId: repaymentEntryId, accountId: usd('COLLECTION_CLEARING:CASH'), loanId, currency: 'USD', debitMinor: 5_500n },
        { tenantId: t.id, entryId: repaymentEntryId, accountId: usd('LOAN_PRINCIPAL_RECEIVABLE'), loanId, currency: 'USD', creditMinor: 5_000n },
        { tenantId: t.id, entryId: repaymentEntryId, accountId: usd('INTEREST_RECEIVABLE'), loanId, currency: 'USD', creditMinor: 500n },
      ]);
      await tx.update(installments).set({ principalPaidMinor: 5_000n, interestPaidMinor: 500n, status: 'paid', paidOn: '2026-09-08' })
        .where(and(eq(installments.loanId, loanId), eq(installments.seq, 1)));
      await tx.insert(payments).values({
        id: paymentId, tenantId: t.id, loanId, provider: 'cash', source: 'manual', amountMinor: 5_500n, currency: 'USD',
        receivedAt: new Date('2026-09-08T10:00:00Z'), receivedOn: '2026-09-08', referenceText: 'Instalment 1', idempotencyKey: 'seed:repayment', status: 'allocated',
        allocation: { lines: [{ seq: 1, component: 'interest', amount: '5.00' }, { seq: 1, component: 'principal', amount: '50.00' }], by_component: { penalty: '0.00', fee: '0.00', interest: '5.00', principal: '50.00' }, overpayment: '0.00' },
        receiptNumber: `RCT-${t.branchCodes[0]}-SEED01`, journalEntryId: repaymentEntryId, capturedBy: managerId,
      });

      const importId = newId();
      await tx.insert(paymentImports).values({
        id: importId, tenantId: t.id, provider: 'bank', currency: 'USD', filename: 'seed-statement.csv', idempotencyKey: 'seed:import', rowsTotal: 1, rowsAllocated: 0,
        rowsUnmatched: 1, rowsDuplicate: 0, rowsRejected: 0, amountMinor: 2_000n, createdBy: managerId,
      });
      const suspenseId = newId();
      const suspenseEntryId = newId();
      await tx.insert(journalEntries).values({
        id: suspenseEntryId, tenantId: t.id, entryType: 'REPAYMENT', effectiveOn: '2026-09-15', sourceType: 'payment', sourceId: suspenseId,
        memo: 'Seed: unmatched bank receipt', postedBy: managerId, idempotencyKey: 'seed:suspense', fingerprint: 'seed',
      });
      await tx.insert(journalLines).values([
        { tenantId: t.id, entryId: suspenseEntryId, accountId: usd('COLLECTION_CLEARING:BANK'), currency: 'USD', debitMinor: 2_000n },
        { tenantId: t.id, entryId: suspenseEntryId, accountId: usd('SUSPENSE'), currency: 'USD', creditMinor: 2_000n },
      ]);
      await tx.insert(payments).values({
        id: suspenseId, tenantId: t.id, provider: 'bank', providerRef: `SEED-BANK-${t.slug}`, importId, source: 'import', amountMinor: 2_000n, currency: 'USD',
        receivedAt: new Date('2026-09-15T08:00:00Z'), receivedOn: '2026-09-15', referenceText: 'T MOYO PAYMENT', status: 'unmatched',
        unmatchedReason: 'No loan number in the reference', journalEntryId: suspenseEntryId, capturedBy: managerId,
      });

      const linkId = newId();
      await tx.insert(paymentLinks).values({
        id: linkId, tenantId: t.id, loanId, tokenHash: createHash('sha256').update(`seed-link:${t.id}`).digest(), expiresAt: new Date('2026-09-22T00:00:00Z'),
        createdBy: officerId, sentToMasked: '****0001',
      });
      const checkoutId = newId();
      await tx.insert(paymentCheckouts).values({
        id: checkoutId, tenantId: t.id, loanId, linkId, channelId, method: 'ecocash', amountMinor: 5_500n, currency: 'USD', payerMasked: '****4444',
        pollUrl: `sim://paynow/${checkoutId}`, status: 'failed', lastError: 'Insufficient balance',
      });
      await tx.insert(webhookEvents).values({
        id: newId(), tenantId: t.id, channelId, provider: 'paynow', externalRef: checkoutId, providerStatus: 'Failed',
        payload: { reference: checkoutId, status: 'Failed' }, processedAt: new Date('2026-09-16T08:00:00Z'), outcome: 'failed',
      });

      // Collections: contact rules, a Shona wording override, a reminder that went out, the last daily run, and a
      // case for the seed loan (instalment 2 was missed) with a call and a broken promise.
      await tx.insert(notificationSettings).values({ tenantId: t.id, updatedBy: adminId });
      await tx.insert(notificationTemplates).values({
        id: newId(), tenantId: t.id, code: 'REMINDER_DUE', language: 'sn', updatedBy: adminId,
        body: 'Mhoro {{first_name}}, nhasi ({{due_on}}) mubhadharo we{{amount}} wechikwereti {{loan_number}}. Bhadharai pano: {{pay_link}}',
      });
      await tx.insert(notifications).values({
        id: newId(), tenantId: t.id, borrowerId: traderId, loanId, templateCode: 'REMINDER_DUE', language: 'en', dedupeKey: `seed:reminder:${loanId}`,
        bodyRendered: 'Seed reminder', status: 'sent', scheduledFor: new Date('2026-09-15T06:00:00Z'), expiresAt: new Date('2026-09-15T16:00:00Z'),
        sentAt: new Date('2026-09-15T06:00:01Z'), attempts: 1,
      });
      await tx.insert(dailyRuns).values({ tenantId: t.id, asOf: '2026-01-31', status: 'done', finishedAt: new Date('2026-01-31T04:00:00Z'), stats: { loans: 1 } });
      const caseId = newId();
      await tx.insert(collectionCases).values({
        id: caseId, tenantId: t.id, loanId, borrowerId: traderId, assignedTo: officerId, priorityScore: 10, status: 'open', openedOn: '2026-09-16',
        lastActionAt: new Date('2026-09-18T09:00:00Z'),
      });
      await tx.insert(collectionActions).values({
        id: newId(), tenantId: t.id, caseId, type: 'call', outcome: 'ptp', note: 'Will pay after market day', userId: officerId, performedAt: new Date('2026-09-18T09:00:00Z'),
      });
      // Reporting: an illustrative past snapshot and export (dated well before any real history, so a daily run never
      // mistakes the seed's day for one it has done), and an export record with its CSV file.
      await tx.insert(portfolioSnapshots).values({
        id: newId(), tenantId: t.id, asOf: '2026-01-31', branchId: branchIds[0]!, productCode: 'TRADER-WK', officerId, currency: 'USD', activeLoans: 1,
        outstandingPrincipalMinor: 15_000n, arrearsMinor: 11_000n, par1Minor: 15_000n, par30Minor: 0n, par90Minor: 0n, par1Loans: 1, par30Loans: 0, par90Loans: 0,
        femaleActiveLoans: 0, disbursedCount: 0, disbursedMinor: 0n, dueMinor: 0n, collectedMinor: 0n, closedLoans: 0,
      });
      const exportId = newId();
      const exportFileId = newId();
      await tx.insert(files).values({
        id: exportFileId, tenantId: t.id, ownerType: 'export', ownerId: exportId, kind: 'export', storageKey: `seed/${t.slug}/export.csv`, mime: 'text/csv',
        sizeBytes: 64, sha256: createHash('sha256').update('seed-export').digest(), createdBy: managerId, status: 'uploaded', scanStatus: 'not_scanned', uploadedAt: new Date('2026-09-30T05:00:00Z'),
      });
      await tx.insert(exportsTable).values({
        id: exportId, tenantId: t.id, type: 'arrears', params: { as_of: '2026-01-31', currency: 'USD' }, status: 'ready', fileId: exportFileId, rowCount: 1,
        totals: { outstanding_principal: '150.00' }, createdBy: managerId,
      });

      await tx.insert(promisesToPay).values({
        id: newId(), tenantId: t.id, caseId, loanId, amountMinor: 5_500n, currency: 'USD', promisedOn: '2026-09-20', madeOn: '2026-09-18', status: 'broken',
        settledOn: '2026-09-21', createdBy: officerId,
      });
    });
  }
}
