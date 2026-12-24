# Statement service (`services/scoring`)

Stateless FastAPI service that reads mobile-money and bank statement PDFs into rows and runs document-level tamper
checks (docs/06-SCORING.md §6, §9). It never reads the main database or fetches URLs: the API sends the PDF bytes
after checking consent and the virus scan. Categorisation, balance continuity and features run in the API
(`packages/scoring/src/statement.ts`) so they match what the scorecard sees.

```
python -m pip install --user uv        # once, if uv is missing
cd services/scoring
uv sync && uv run pytest               # tests use synthetic PDFs only
SCORING_TOKEN=<32+ chars> uv run uvicorn lendgrid_scoring.app:app --port 8000
```
Then set `SCORING_URL=http://localhost:8000` and the same `SCORING_TOKEN` in the root `.env`.

## Documents (`POST /v1/documents/read`)
Reads a national ID (`X-Document-Kind: id_front`) or payslip (`payslip`) sent as JPEG, PNG, WebP or PDF, and returns
the fields it found (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md §3). PDFs with a text layer are read with pdfplumber;
photos and scans go through Tesseract (`apt install tesseract-ocr`, included in `infra/docker/scoring.Dockerfile`)
over stdin and stdout, so no copy of the image is written. Values are returned, never logged. Without Tesseract,
photos come back `unsupported` and text PDFs still work. Field parsers in `src/lendgrid_scoring/documents/fields.py`
are pure functions of the text and are tested with made-up layouts only; measure them on real samples before relying
on them (real IDs and payslips never go in the repository).

## Parsers
- `ecocash` (1.0.0): EcoCash wallet statement as downloaded in 2026 (JasperReports layout). Fee and tax lines
  printed out of posting order are put back in order by their running balance (`chain_same_time`).
- `generic_table` (1.0.0): any statement with a header row naming date / description / amount or debit+credit /
  balance. Fallback for unknown formats.

Add a parser: a class with `name`, `version`, `source`, `expected_producers`, `detect(doc)` and `parse(doc)` in
`src/lendgrid_scoring/parsers/`, registered in `parsers/__init__.py` before the generic one, with a synthetic
layout in `tests/fake_statements.py` and tests. Bump `version` whenever the output for the same file can change.

## Accuracy on real statements
Real statements never go in the repository. Put them in `<repo>/.data/statement-samples/` (git-ignored); for ground
truth, save the provider's CSV export of the same period next to each PDF with the same name (`x.pdf` + `x.csv`).
```
uv run python scripts/accuracy.py              # counts and percentages only; safe to paste
uv run python scripts/accuracy.py --misses     # also prints unmatched rows: local debugging only
```
Without a CSV the running-balance check is reported instead: every balance equals the previous one plus the amount.

## Tamper checks
`editing_software` (producer/creator is an editor), `pdf_producer_mismatch` (not the issuer's known producer),
`edited_metadata` (modified > 10 min after creation), `incremental_update` (saved again after it was written),
`font_anomaly` (a few amounts in a different font), `duplicate_reference` (a transaction ID repeated). The API adds
`balance_discontinuity` when two or more balances do not add up. A careful edit that rewrites the whole file is not
caught by the file checks, but breaks the running balance unless every later balance is changed too.
