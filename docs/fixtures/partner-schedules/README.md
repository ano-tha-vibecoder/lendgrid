# Partner schedule fixtures

Real loan schedules from design partners, reproduced to the cent by `packages/loan-engine`
(see docs/04-PLAN.md §0.3: "Reproduce 5 real partner loan schedules to the cent").

**Redact before committing:** no borrower names, ID numbers, phone numbers or loan numbers.

One JSON file per schedule. `fixtures.spec.ts` in `packages/loan-engine` runs every `*.json` file here.
Amounts are decimal strings, dates are `YYYY-MM-DD`.

```json
{
  "description": "Partner A, trader loan, 4 weeks flat",
  "source": "Partner A contract template v3 (2026), redacted",
  "input": {
    "principal": "300.00",
    "currency": "USD",
    "interestMethod": "flat",
    "interestRateBps": 1000,
    "interestRatePeriod": "month",
    "repaymentFrequency": "weekly",
    "numberOfInstallments": 4,
    "disbursementDate": "2026-10-05",
    "gracePeriods": 0,
    "rounding": "half_up",
    "fees": [{ "code": "ARR", "type": "percent", "valueBps": 300, "timing": "upfront_deducted" }]
  },
  "expected": {
    "netDisbursed": "291.00",
    "installments": [
      { "dueOn": "2026-10-12", "principal": "75.00", "interest": "6.92", "fee": "0.00", "total": "81.92" }
    ],
    "aprBps": null
  }
}
```

For bullet loans use `"repaymentFrequency": "bullet"` and `"term": { "count": 6, "unit": "month" }`
instead of `numberOfInstallments`. Fixed fees use `"amount": "10.00"` instead of `valueBps`.
`aprBps` is optional; set it when the partner's key-facts statement discloses an effective annual rate.

If a partner schedule cannot be reproduced, do not change the fixture to match the engine.
Find out which convention differs (for example the day count, the monthly rate applied to weekly
schedules, or rounding) and make that convention configurable.
