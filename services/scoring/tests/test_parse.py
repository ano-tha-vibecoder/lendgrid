from decimal import Decimal

import pytest
from fake_statements import Row, build, make_rows, resave

from lendgrid_scoring.service import parse_statement


def expected(rows: list[Row]) -> list[tuple[str, str, str]]:
    return [(r.date.isoformat(), f"{r.amount:.2f}", f"{r.balance:.2f}") for r in rows]


def got(result) -> list[tuple[str, str, str | None]]:
    return [(t.date, t.amount, t.balance) for t in result.transactions]


@pytest.mark.parametrize("layout", ["amount", "debit_credit", "unsigned_drcr", "unsigned"])
@pytest.mark.parametrize("newest_first", [False, True])
def test_extracts_every_row_exactly(layout: str, newest_first: bool) -> None:
    rows = make_rows(70, seed=len(layout) * 7 + int(newest_first))
    r = parse_statement(build(rows, layout, newest_first=newest_first))  # type: ignore[arg-type]
    assert r.parse_status == "parsed"
    assert r.pages == 3
    assert got(r) == expected(rows)
    assert r.skipped_rows == 0
    assert r.currency == "USD"
    assert (r.period_start, r.period_end) == (rows[0].date.isoformat(), rows[-1].date.isoformat())
    assert r.tamper_flags == []


def test_wrapped_descriptions_are_joined() -> None:
    rows = make_rows(40, seed=3)
    long = [i for i, row in enumerate(rows) if len(row.description) > 52]
    assert long, "fixture should include a wrapped description"
    r = parse_statement(build(rows))
    for i in long:
        assert r.transactions[i].description == rows[i].description


def test_unsigned_amounts_take_their_sign_from_the_balance() -> None:
    rows = make_rows(30, seed=11)
    r = parse_statement(build(rows, "unsigned"))
    assert [Decimal(t.amount) < 0 for t in r.transactions] == [row.amount < 0 for row in rows]


def test_zig_currency() -> None:
    r = parse_statement(build(make_rows(10), currency_label="ZWG"))
    assert r.currency == "ZWG"


def test_not_a_pdf() -> None:
    r = parse_statement(b"hello")
    assert (r.parse_status, r.error) == ("failed", "Not a PDF file.")


def test_damaged_pdf_does_not_echo_contents() -> None:
    r = parse_statement(b"%PDF-1.4\nsecret account 123\n%%EOF")
    assert r.parse_status == "failed"
    assert "secret" not in (r.error or "")


def test_scan_without_text_is_unsupported() -> None:
    r = parse_statement(build(make_rows(5), text_layer=False))
    assert r.parse_status == "unsupported"
    assert "no text layer" in (r.error or "")


# ---- tamper checks ---------------------------------------------------------------------------------------------


def codes(r) -> set[str]:
    return {f.code for f in r.tamper_flags}


def test_clean_file_has_no_flags() -> None:
    assert codes(parse_statement(build(make_rows(30)))) == set()


def test_resaved_file_is_flagged() -> None:
    r = parse_statement(resave(build(make_rows(30))))
    assert {"incremental_update", "edited_metadata"} <= codes(r)
    inc = next(f for f in r.tamper_flags if f.code == "incremental_update")
    assert inc.severity == "high"


def test_editing_software_is_flagged() -> None:
    r = parse_statement(build(make_rows(30), producer="iLovePDF"))
    assert codes(r) == {"editing_software"}
    r = parse_statement(build(make_rows(30), producer="Microsoft® Word for Microsoft 365"))
    assert codes(r) == {"editing_software"}


def test_an_amount_in_a_different_font_is_flagged() -> None:
    r = parse_statement(build(make_rows(40), odd_font_rows=frozenset({17})))
    flag = next(f for f in r.tamper_flags if f.code == "font_anomaly")
    assert flag.severity == "high"
    assert flag.detail.startswith("1 amount(s)")


def test_flags_never_quote_contents() -> None:
    rows = make_rows(40)
    r = parse_statement(resave(build(rows, producer="iLovePDF", odd_font_rows=frozenset({3}))))
    text = " ".join(f.detail for f in r.tamper_flags)
    assert "0772" not in text and "TEST PERSON" not in text
    assert all(f"{row.amount:.2f}" not in text for row in rows)
