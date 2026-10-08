# Training materials (pilot branch)

One guide per role. Each lists what the role does in LendGrid, step by step, the rules the system enforces (so staff
know why something is refused), and practice tasks to do on **staging** with demo data before go-live. Never practise
with real borrower data.

| Guide | For | Session |
|---|---|---|
| [Loan officer](loan-officer.md) | field and branch officers | 3 h, half of it in the field app |
| [Branch manager](branch-manager.md) | branch managers | 2 h (after the officer session) |
| [Credit analyst](credit-analyst.md) | credit analysts | 1.5 h |
| [Finance](finance.md) | finance and accounts | 2 h |
| [Collections](collections.md) | collections staff | 1.5 h |
| [Administrator](admin.md) | the partner's LendGrid admin | 2 h, plus the go-live runbook |

**Trainer checklist:** staging tenant reset with demo data; one login per trainee (privileged roles enrol TOTP on
their own phone in the session); a test phone for SMS; the field app installed on the trainees' devices; printed
copies of the practice tasks. Sign each trainee off when they finish the practice tasks unaided.

Shared rules everyone should know:
- Nobody approves their own work: the person who captures something is never the one who verifies, decides,
  approves the payout or approves the reversal. The system refuses; it is not a setting.
- Amounts are never mixed across currencies. USD and ZiG loans, reports and tills are separate.
- Personal data is masked by default. Revealing a national ID is logged with your name.
- No consent, no scoring, no statement analysis, no SMS.
