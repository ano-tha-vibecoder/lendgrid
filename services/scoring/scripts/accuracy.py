"""
Measures extraction accuracy on real statements kept OUTSIDE the repository (default: <repo>/.data/statement-samples,
which git ignores). Prints counts and percentages only, so the output is safe to paste into a PR.

For each statement.pdf, an optional statement.csv beside it is the ground truth: the provider's own CSV/Excel export
of the same period, saved as CSV, with a date column and either an amount column or money-in/money-out columns
(balance optional). With ground truth, a transaction counts as extracted correctly when its date and signed amount
(and balance, when the truth has one) match a truth row. Without ground truth, the running-balance check is reported:
on a correctly read statement, every balance equals the previous balance plus the amount.

    uv run python scripts/accuracy.py [folder] [--misses]

--misses prints the unmatched rows themselves, for local debugging only. Never paste that output anywhere.
"""

from __future__ import annotations

import csv
import sys
from collections import Counter
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from lendgrid_scoring.service import parse_statement  # noqa: E402
from lendgrid_scoring.values import money, parse_amount, parse_date  # noqa: E402

Key = tuple[str, str, str | None]


def read_truth(path: Path) -> list[Key]:
    with path.open(newline="", encoding="utf-8-sig") as f:
        rows = list(csv.reader(f))
    head = [h.strip().lower() for h in rows[0]]

    def col(*names: str) -> int:
        return next((i for i, h in enumerate(head) if any(n in h for n in names)), -1)

    i_date = col("date")
    i_amt = next((i for i, h in enumerate(head) if h.startswith("amount")), -1)
    i_in, i_out = col("money in", "credit", "paid in", "deposit"), col("money out", "debit", "paid out", "withdraw")
    i_bal = col("balance")
    out: list[Key] = []
    for r in rows[1:]:
        d = parse_date(r[i_date]) if i_date >= 0 and i_date < len(r) else None
        if d is None:
            continue
        if i_amt >= 0:
            amt = parse_amount(r[i_amt])
        else:
            cin, cout = parse_amount(r[i_in] if i_in >= 0 else ""), parse_amount(r[i_out] if i_out >= 0 else "")
            amt = None if cin is None and cout is None else (cin or Decimal(0)) - abs(cout or Decimal(0))
        if amt is None:
            continue
        bal = parse_amount(r[i_bal]) if 0 <= i_bal < len(r) else None
        out.append((d.isoformat(), money(amt), money(bal)))  # type: ignore[arg-type]
    return out


def compare(extracted: list[Key], truth: list[Key]) -> tuple[int, list[Key], list[Key]]:
    with_bal = any(b is not None for *_, b in truth)
    norm = (lambda k: k) if with_bal else (lambda k: (k[0], k[1], None))
    left = Counter(norm(t) for t in truth)
    matched, extra = 0, []
    for e in extracted:
        k = norm(e)
        if left[k] > 0:
            left[k] -= 1
            matched += 1
        else:
            extra.append(e)
    missing = [k for k, n in left.items() for _ in range(n)]
    return matched, missing, extra


def continuity(extracted: list[Key]) -> tuple[int, int]:
    ok = checks = 0
    prev: Decimal | None = None
    for _, amt, bal in extracted:
        if bal is None:
            prev = None
            continue
        b = Decimal(bal)
        if prev is not None:
            checks += 1
            ok += abs(prev + Decimal(amt) - b) <= Decimal("0.01")  # type: ignore[arg-type]
        prev = b
    return ok, checks


def pct(a: int, b: int) -> str:
    return f"{100 * a / b:5.1f}%" if b else "   n/a"


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    show = "--misses" in sys.argv
    folder = Path(args[0]) if args else ROOT.parents[1] / ".data" / "statement-samples"
    pdfs = sorted(folder.glob("*.pdf"))
    if not pdfs:
        print(f"No PDFs in {folder}")
        return 1
    tot_match = tot_truth = tot_extracted = tot_ok = tot_checks = 0
    print(f"{'#':>3} {'parser':<14} {'status':<11} {'pages':>5} {'rows':>5} {'truth':>5} {'recall':>7} {'precis':>7} {'balance ok':>10}  flags")
    for n, pdf in enumerate(pdfs, 1):
        r = parse_statement(pdf.read_bytes())
        extracted: list[Key] = [(t.date, t.amount, t.balance) for t in r.transactions]
        ok, checks = continuity(extracted)
        tot_ok, tot_checks = tot_ok + ok, tot_checks + checks
        truth_path = pdf.with_suffix(".csv")
        recall = precision = "     -"
        truth_n = "-"
        if truth_path.exists():
            truth = read_truth(truth_path)
            matched, missing, extra = compare(extracted, truth)
            tot_match, tot_truth, tot_extracted = tot_match + matched, tot_truth + len(truth), tot_extracted + len(extracted)
            recall, precision, truth_n = pct(matched, len(truth)), pct(matched, len(extracted)), str(len(truth))
            if show and (missing or extra):
                print(f"    {pdf.name}: missing {missing[:20]}\n    extra {extra[:20]}")
        flags = ",".join(f.code for f in r.tamper_flags) or "-"
        print(f"{n:>3} {r.parser or '-':<14} {r.parse_status:<11} {r.pages:>5} {len(extracted):>5} {truth_n:>5} {recall:>7} {precision:>7} {pct(ok, checks):>10}  {flags}")
        if r.error:
            print(f"    {r.error}")
    print()
    if tot_truth:
        print(f"With ground truth: recall {pct(tot_match, tot_truth)}, precision {pct(tot_match, tot_extracted)} ({tot_match}/{tot_truth} rows). Target: recall >= 95%.")
    print(f"Running-balance check: {pct(tot_ok, tot_checks)} of {tot_checks} consecutive rows add up.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
