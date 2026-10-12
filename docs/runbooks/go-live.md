# Runbook: go-live (first pilot branch)

Goal (docs/04-PLAN.md, S12): the first design partner runs one pilot branch on LendGrid, with its live loan book
migrated and its staff trained. Each step names an owner. Tick it, date it and keep this file's copy in the ops log.

| Role | Who |
|---|---|
| Implementation lead (GhostGrid) | runs this runbook, owns the go/no-go call with the partner |
| Partner operations manager | data export, staff, borrower communication |
| Partner finance lead | reconciles control totals, signs off the opening balances |
| Partner branch manager | pilot branch readiness, first-day supervision |
| LendGrid admin (partner IT or GhostGrid) | users, roles, products, the import itself |

## 1. Readiness (from T−4 weeks)

### Platform
- [ ] Production stack deployed (deploy.md); `GET /v1/health/ready` green; TLS and HSTS on the domain.
- [ ] Backups: daily dump synced off the host, **plus** point-in-time recovery (managed Postgres or WAL archiving):
      the daily dump alone misses the RPO target (backup-restore.md).
- [ ] A restore test passed on a production dump this month (`infra/scripts/restore-test.sh`) and is in the ops log.
- [ ] Worker running (`docker compose ps worker`); a daily run shows under runs on `/collections/settings`.
- [ ] S3 + ClamAV in use (`FILE_STORAGE=s3`); `PAYOUT_PROVIDER` is not `simulator`. EcoCash wallet payouts: `PAYOUT_PROVIDER=ecopay_batch` once the lender's EcoPay account is live (docs/runbooks/payouts.md); until then cash or bank only.
- [ ] SMS provider live: eSMS Africa account topped up, sender name approved, `SMS_PROVIDER=esms` with the live key in `.env.production` (collections.md "SMS provider"), a test text received on a staff phone, and a reminder read in EN, SN and ND.
- [ ] Paynow channel switched from simulator to live with the partner's integration keys (repayments.md).
- [ ] Alerts reach the on-call phone (incident-response.md): API down, worker job failed, disk > 80 %.
- [ ] Latest `zap` and `ci` workflows green on the release commit; no open high findings in docs/security.

### Legal and compliance (docs/08)
- [ ] Data processing agreement signed; sub-processors listed (cloud, SMS, Paynow, payout provider).
- [ ] Consent wording reviewed by the partner's legal adviser; `CONSENT_VERSION` bumped if it changed.
- [ ] Shona and Ndebele SMS templates reviewed by native speakers (collections.md); tenant overrides saved.
- [ ] Partner confirmed whether RBZ needs notice of an outsourced LMS; POTRAZ cross-border notice filed if hosted abroad.

### Configuration (Admin, on `/products`, `/collections/settings`, users)
- [ ] One LendGrid product per legacy product, activated. Limits wide enough for the loans being migrated (a
      migration-only version with wider limits is fine; retire it after the import).
- [ ] Interest method, rate period, fees and allocation order match the partner's contracts. Run `/products/[id]`
      → simulate on three real contracts and compare instalment by instalment before going further.
- [ ] Branches, users and roles (Users → Invite user; at least two Admins); approval limits per role; every Admin, Finance and Credit Analyst enrolled in TOTP.
- [ ] Notification settings: contact hours, caps, sender name; reminder templates reviewed.
- [ ] Field phones registered (`/devices`) and logged in once on the branch Wi-Fi.
- [ ] Staff trained per role (docs/training) and have done the practice tasks on staging.

## 2. Preparing the loan book (T−3 weeks)

1. The partner exports **live** loans only (closed and written-off loans stay in the old system's archive).
2. Map the export to the template (download it on `/loans/import`). Columns:

| Column | Notes |
|---|---|
| `legacy_loan_number` | The old system's number. Unique; kept on the loan and still matched in payment references. |
| `national_id`, `first_name`, `last_name` | Required. Borrowers are matched by national ID; an existing borrower is reused, never changed. |
| `date_of_birth`, `gender`, `language` (en/sn/nd) | Optional. Gender is for fairness monitoring only. |
| `phone`, `phone_verified` | Zimbabwe mobile. `phone_verified=yes` only if the old system verified it; otherwise reminders wait until the officer verifies it. |
| `consent_data_processing` | `yes` only if the partner holds the borrower's signed consent on paper (recorded as channel `legacy_import`). Without it no SMS go out. |
| `branch_code`, `officer_email` | Optional; default no branch / the importing admin. Set them, or the officer worklists are empty. |
| `product_code`, `principal`, `term`, `disbursed_on` | Rebuild the schedule from the LendGrid product. `term` is in the product's term unit. |
| `repaid_to_date` | Everything paid up to the close of the cutover date: principal, interest and fees together. |
| `stated_principal_outstanding`, `stated_total_outstanding` | The old system's balances, for comparison only. Fill at least the principal. |

3. Clean before importing: national IDs in the printed format, one row per loan, amounts without currency text
   mixing (USD and ZiG loans are separate products), dates as YYYY-MM-DD or DD/MM/YYYY. At most 2,000 loans per file:
   split by branch.
4. **Real borrower data never goes into the repo, a ticket or chat.** Move files on the partner's machine or an
   encrypted share and delete working copies after go-live.

## 3. Rehearsal on staging (T−2 weeks)

1. Import the same export on staging with a cutover date of the export's date. Use **Check the file** (dry run).
2. Fix every rejected row in the source export (not by editing the CSV by hand, or the next export repeats it).
3. For each mismatch, find the cause. Usual ones:
   - different interest method or rounding: the product does not match the contract → fix the product;
   - penalties outstanding in the old system: **not migrated** (LendGrid has no opening penalty). Decide with
     finance: waive them, or keep a list and collect them outside the system;
   - payments posted in the old system after the export date → re-export;
   - genuinely wrong data in the old system → correct it there, or accept the computed figure (tick "import
     mismatched loans", which records the difference in the audit log).
4. Finance compares the dry run's **control totals** (loans, principal lent, repaid to date, principal outstanding,
   interest and fees due, per currency) with the old system's trial balance for the same date and signs them off.
5. Commit the import on staging, run the daily job (`POST /v1/collections/run`) for the next day and check: the
   loans show on `/loans` (search by old number works), PAR and arrears on the dashboard match the old system's ageing
   report within 0.5 %, and `/ledger` trial balance is balanced.

## 4. Cutover (go-live weekend)

| Step | Owner |
|---|---|
| 1. Close of business on the cutover date (a Friday): stop posting in the old system. Payments that arrive later are captured in LendGrid. | Operations |
| 2. Final export; take a **database backup now**: `docker compose exec postgres pg_dump -U lendgrid_owner -d lendgrid --format=custom > pre-migration.dump`, copied off the host. It is the rollback point. | Admin |
| 3. Dry run with cutover = that Friday. Rejected rows: fix and re-export, or decide to migrate them later. | Admin |
| 4. Finance agrees the control totals with the old trial balance and signs them off (name, time). | Finance |
| 5. Import. The loan tape export (`/reports`) lists each loan's new and old number, for borrower letters and the branch. | Admin |
| 6. Check: trial balance balanced; `MIGRATION_OPENING` (credit) equals principal outstanding + interest and fees due; 10 loans spot-checked against the old system, including 3 in arrears. | Finance |
| 7. The worker runs the daily job the next morning; check the run on `/collections/settings` and the dashboard PAR. | Implementation lead |
| 8. Capture any payments received after the cutover with their real dates (`/payments`, or the bank CSV import). | Finance |

Opening entries are dated the cutover; instalments due on or before it count as already recognised, so interest
earned in the old system is not booked again. The daily job skips each migrated loan's days up to its cutover.

## 5. Go-live day

- [ ] Branch staff log in (web and field app); privileged users pass TOTP.
- [ ] First new loan end to end on a small amount: borrower → consent → application → decision → offer → payout →
      first repayment receipt.
- [ ] A reminder SMS reaches a migrated borrower on the next due date (or check `/collections` → messages).
- [ ] Reconciliation (`/reconciliation`) for the day agrees with the cash book and the bank.

## 6. Hypercare (two weeks)

- Daily 15-minute check-in with the branch manager: suspense queue, failed SMS, unknown payouts, user lockouts.
- Daily reconciliation signed by finance. Any money difference is an incident (incident-response.md).
- Collect issues in one list; fix or explain within 48 hours.
- Exit criteria: ten business days with reconciled books, no open P1/P2, finance reconciles PAR to their own within
  0.5 %. Then the partner signs the pilot acceptance and the first invoice goes out.

## 7. Rollback

- **Before the import is committed:** nothing to undo; carry on in the old system.
- **After the import, before any other activity:** restore the backup taken at cutover step 2 (backup-restore.md
  "Restoring production"), fix the file, import again. Journal rows are immutable; restoring is the clean undo.
- **After real activity on migrated loans:** do not restore (it loses that activity). Correct individual loans with
  engineering: reversal of the opening entry and a corrected import of that loan (the legacy number is freed only by
  restore, so a corrected loan gets a suffix such as `OLD/123-R`). Record each correction in the ops log.
- **Abandon the pilot:** freeze LendGrid, export the loan tape and payments since cutover, post them in the old system.

## Sign-off

| Gate | Name | Date |
|---|---|---|
| Readiness (§1) complete | | |
| Rehearsal totals signed by finance (§3) | | |
| Cutover totals signed by finance (§4.4) | | |
| Go-live day checks (§5) | | |
| Pilot acceptance (§6) | | |
