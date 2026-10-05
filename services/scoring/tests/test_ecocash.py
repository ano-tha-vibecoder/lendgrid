from fake_statements import build, build_ecocash, ecocash_expected, make_rows, resave

from lendgrid_scoring.service import parse_statement


def test_detects_and_reads_every_line_in_posting_order() -> None:
    rows = make_rows(40, seed=5)
    r = parse_statement(build_ecocash(rows))
    assert (r.parser, r.source, r.parse_status, r.currency) == ("ecocash", "ecocash", "parsed", "USD")
    assert [(t.date, t.amount, t.balance) for t in r.transactions] == ecocash_expected(rows)
    assert r.skipped_rows == 0
    assert r.tamper_flags == []


def test_descriptions_follow_the_money() -> None:
    rows = make_rows(20, seed=9)
    r = parse_statement(build_ecocash(rows))
    for t in r.transactions:
        if t.description.endswith(("- fee", "- tax (IMTT)")):
            assert t.amount.startswith("-") and t.reference is None
        elif t.amount.startswith("-"):
            assert t.description.startswith("Send money to 0772") and t.reference
        else:
            assert t.description.startswith("Received from 0772")


def test_generic_statements_do_not_go_to_the_ecocash_parser() -> None:
    assert parse_statement(build(make_rows(10))).parser == "generic_table"


def test_issuer_producer_and_reused_ids() -> None:
    rows = make_rows(20, seed=2)
    assert {f.code for f in parse_statement(build_ecocash(rows, producer="Microsoft Print to PDF")).tamper_flags} == {"pdf_producer_mismatch"}
    assert {f.code for f in parse_statement(build_ecocash(rows, duplicate_id=True)).tamper_flags} == {"duplicate_reference"}
    assert "incremental_update" in {f.code for f in parse_statement(resave(build_ecocash(rows))).tamper_flags}
