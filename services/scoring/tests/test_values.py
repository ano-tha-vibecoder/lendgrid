from datetime import date
from decimal import Decimal

import pytest

from lendgrid_scoring.values import money, parse_amount, parse_date, parse_time


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("12.50", "12.50"),
        ("1,234.56", "1234.56"),
        ("1 234.56", "1234.56"),
        ("-12.00", "-12.00"),
        ("−7.10", "-7.10"),
        ("(45.00)", "-45.00"),
        ("45.00 DR", "-45.00"),
        ("45.00 CR", "45.00"),
        ("45.00-", "-45.00"),
        ("US$ 5", "5.00"),
        ("ZWG 1,000.5", "1000.50"),
        ("12", "12.00"),
    ],
)
def test_amounts(text: str, expected: str) -> None:
    assert money(parse_amount(text)) == expected


@pytest.mark.parametrize("text", ["", "abc", "12.345", "(12.00", "1,23.00", "Page 1", "0772123456x"])
def test_not_amounts(text: str) -> None:
    assert parse_amount(text) is None


def test_amounts_are_exact_decimals() -> None:
    total = sum((parse_amount(x) for x in ["0.10", "0.20"]), Decimal(0))
    assert total == Decimal("0.30")


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("05/08/2026", date(2026, 8, 5)),
        ("5.8.2026", date(2026, 8, 5)),
        ("2026-08-05", date(2026, 8, 5)),
        ("05-Aug-2026", date(2026, 8, 5)),
        ("5 August 26", date(2026, 8, 5)),
        ("05/08/26 14:02", date(2026, 8, 5)),
    ],
)
def test_dates_are_day_first(text: str, expected: date) -> None:
    assert parse_date(text) == expected


@pytest.mark.parametrize("text", ["31/02/2026", "Opening", "13 Foo 2026", "", "Page 3 of 4"])
def test_not_dates(text: str) -> None:
    assert parse_date(text) is None


def test_time() -> None:
    assert parse_time("05/08/2026 14:02") == "14:02:00"
    assert parse_time("05/08/2026") is None
