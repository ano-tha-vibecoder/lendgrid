# Administrator guide

You set up the organisation (users, products, payment channels, notification settings) and run the loan-book
migration at go-live. You can do everything, so do as little day-to-day work as possible; the maker-checker rules
still apply to you. Two-factor authentication is required.

## Users and roles
One account per person, never shared. Roles: Loan Officer, Branch Manager, Credit Analyst, Collections, Finance,
Auditor, Data Protection Officer, Admin. Set approval limits per role. Disable leavers the same day.

**Users** (top menu):
- **Invite user**: name, work email, one or more roles, each for one branch or all. You get a link: send it to the
  person privately (WhatsApp, in person). It works once, for 7 days, and is shown only once; make a new one any time.
  They open it, choose a password (12+ characters) and sign in. Admin, Finance and Credit Analyst then set up
  two-step verification.
- **Roles**: change what someone can do. It takes effect on their next click.
- **Reset password**: a reset link (valid 24 hours). When they use it they are signed out everywhere.
- **Unlock**: after five wrong passwords an account locks for 15 minutes; unlock it early once you know it was them.
- **Reset two-step**: for a lost or changed phone. They set up a new authenticator at their next sign-in.
- **Disable**: signs the person out everywhere at once. Their history stays; **Enable** brings the account back.

You can't change your own account (roles, disable, resets): another admin does. And the last active Admin can't be
disabled or lose the role, so there is always someone who can manage users. Keep at least two admins.
Everyone changes their own password under their name (top right) → **Change password**.

## Data protection
Give the DPO the **Data Protection Officer** role (two-factor sign-in required), and name them under **Privacy → Settings**. Record the POTRAZ licence reference and expiry date there too, so the record of processing can warn before it lapses. The DPO logs borrower requests and breaches under **Privacy**. See `docs/10-DATA-PROTECTION.md`.

## Products
**Products**: drafts are editable; **Activate** makes a version live and retires the previous one. To change a live
product, **Revise**, edit the draft and activate it. Loans keep the version and terms they were offered. Before
activating, **Simulate** a few real contracts and compare them instalment by instalment.

## Payment channels and notifications
- Paynow channel: the integration id and key from the partner's Paynow account; switch from simulator to live only at go-live.
- **Collections → Settings**: contact hours, daily and weekly caps, reminder templates per language, and the daily
  job's runs (it runs each morning; running it by hand catches up missed days in order).

## Loan-book migration
Follow docs/runbooks/go-live.md. In short: **Loans → Migrate a loan book**, download the template, upload the
partner's file with the cutover date, **Check the file**, fix rejected rows at the source, resolve mismatches with
finance, get finance's sign-off on the control totals, take a backup, then **Import**. Re-running a file skips loans
that are already migrated.

## Security housekeeping
- Review users and roles monthly; review the audit log for PII reveals and exports.
- Keep backups and the monthly restore test going (docs/runbooks/backup-restore.md).
- Lost device: **Devices → Revoke**.

## Practice tasks (staging)
1. Revise a product, change the rate, simulate and activate it; check that an existing loan kept its old terms.
2. Run the sample loan book through **Check the file**, read the mismatches, import, and find a migrated loan by its
   old number.
3. Revoke a test device.
