# Credit analyst guide

You verify applications, review scores and sign off decisions that need a second person. Your account needs
two-factor authentication: enrol an authenticator app at first sign-in.

## Reading a score
On an application after **Complete and score**:
- **Score and band** from the versioned scorecard, with the points each factor contributed.
- **Policy checks** (for example the debt-service ratio cap and concurrent loans). Policy only ever makes a
  recommendation stricter.
- **Affordable limit** from declared and verified cash flow, and from the statement analysis when a statement is attached.
- **Replay** recomputes the decision from the stored inputs and must match. If it does not, raise an incident.

## Statements
With the borrower's statement-analysis consent, upload an EcoCash or bank statement PDF on the borrower page. Check the
tamper flags before relying on it. Only derived figures are shown; transaction rows are never displayed.

## Fraud flags
Verification cannot complete while fraud flags are waiting for review. You can review them (Applications → **Fraud review**) unless you captured the application. Flags are prompts to investigate, not verdicts. A market location cluster or a family phone is usually innocent. Write down what you checked, because each review becomes data for future rules.

## Sign-offs
Approvals that override a decline, or go above the affordable cap, wait as *referred* with the decider's reason. Sign
off only if the reason stands up. You cannot sign off a decision you made, and your approval limit applies.

## Fairness
Gender, religion, ethnicity, marital status and home district are never inputs. Gender is stored only for the monthly
fairness report. If a reason or note relies on any of them, do not sign; report it.

## Practice tasks (staging)
1. Score an application, then use **Replay** and compare.
2. Attach the sample statement to a borrower and read its insights.
3. Sign off a referred approval; then try to sign off one you decided yourself.
