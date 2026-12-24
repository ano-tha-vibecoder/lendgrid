"""Document reading (docs/11 §3). The sample texts are made up; they follow the layout of the Zimbabwe ID and common payslips."""

import pytest
from fastapi.testclient import TestClient

from lendgrid_scoring.app import app
from lendgrid_scoring.documents.fields import national_id, parse_date, read_id, read_payslip
from lendgrid_scoring.documents.read import read_document

client = TestClient(app)
AUTH = {"Authorization": "Bearer test-token"}

ID_TEXT = """REPUBLIC OF ZIMBABWE
NATIONAL REGISTRATION
ID NUMBER 63-123456 A 78
SURNAME
MOYO
FIRST NAMES
TENDAI GRACE
DATE OF BIRTH 01/04/1990
VILLAGE OF ORIGIN CHIVI
"""

PAYSLIP_TEXT = """ACME MINING (PVT) LTD
PAYSLIP FOR NOVEMBER 2026
EMPLOYEE NAME: T G MOYO
ID NO: 631234567A78
PAY DATE: 25 NOV 2026
GROSS PAY US$ 1,250.00
NET PAY US$ 980.50
"""


@pytest.fixture(autouse=True)
def token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCORING_TOKEN", "test-token")


def test_national_id_formats() -> None:
    assert national_id("63-123456 A 78") == "63-123456 A 78"
    assert national_id("631234567A78") == "63-1234567 A 78"
    assert national_id("no number here") is None


def test_dates_are_day_first() -> None:
    assert parse_date("01/04/1990") == "1990-04-01"
    assert parse_date("25 NOV 2026") == "2026-11-25"
    assert parse_date("2026-11-25") == "2026-11-25"
    assert parse_date("31/13/1990") is None


def test_reads_an_id() -> None:
    f = read_id(ID_TEXT)
    assert (f.full_name, f.national_id, f.date_of_birth) == ("TENDAI GRACE MOYO", "63-123456 A 78", "1990-04-01")


def test_reads_a_payslip() -> None:
    f = read_payslip(PAYSLIP_TEXT)
    assert f.employer == "Acme Mining (Pvt) Ltd"
    assert (f.net_pay, f.gross_pay, f.currency) == ("980.50", "1250.00", "USD")
    assert f.pay_date == "2026-11-25"
    assert f.full_name == "T G MOYO"
    assert f.national_id == "63-1234567 A 78"


def test_missing_fields_are_none() -> None:
    f = read_payslip("SOMETHING ELSE ENTIRELY\nNO LABELS")
    assert f.net_pay is None and f.employer is None and f.currency is None


def test_text_pdf_is_read_without_ocr() -> None:
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    import io

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4)
    for i, line in enumerate(PAYSLIP_TEXT.splitlines()):
        c.drawString(72, 800 - 16 * i, line)
    c.save()
    out = read_document(buf.getvalue(), "application/pdf", "payslip")
    assert out["status"] == "read" and out["engine"] == "pdf-text"
    assert out["fields"]["net_pay"] == "980.50"


def test_image_without_tesseract_is_unsupported(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("lendgrid_scoring.documents.read.shutil.which", lambda _: None)
    out = read_document(b"\x89PNG....", "image/png", "id_front")
    assert out["status"] == "unsupported"


def test_broken_pdf_is_unreadable() -> None:
    assert read_document(b"%PDF-broken", "application/pdf", "id_front")["status"] == "unreadable"


def test_endpoint_checks_token_type_and_kind() -> None:
    assert client.post("/v1/documents/read", content=b"x", headers={"Content-Type": "image/png", "X-Document-Kind": "id_front"}).status_code == 401
    assert client.post("/v1/documents/read", content=b"x", headers={**AUTH, "Content-Type": "text/plain", "X-Document-Kind": "id_front"}).status_code == 415
    assert client.post("/v1/documents/read", content=b"x", headers={**AUTH, "Content-Type": "image/png", "X-Document-Kind": "selfie"}).status_code == 422


def test_endpoint_never_logs_values(caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("lendgrid_scoring.documents.read.ocr_image", lambda _: ID_TEXT)
    with caplog.at_level("INFO", logger="lendgrid.scoring"):
        res = client.post("/v1/documents/read", content=b"\x89PNG", headers={**AUTH, "Content-Type": "image/png", "X-Document-Kind": "id_front"})
    assert res.status_code == 200 and res.json()["fields"]["national_id"] == "63-123456 A 78"
    assert "123456" not in caplog.text and "MOYO" not in caplog.text
