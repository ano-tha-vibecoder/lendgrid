import pytest
from fake_statements import build, make_rows
from fastapi.testclient import TestClient

from lendgrid_scoring.app import app

client = TestClient(app)
AUTH = {"Authorization": "Bearer test-token"}


@pytest.fixture(autouse=True)
def token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCORING_TOKEN", "test-token")


def test_health_needs_no_token() -> None:
    assert client.get("/v1/health").json()["status"] == "ok"


def test_parse() -> None:
    res = client.post("/v1/statements/parse", content=build(make_rows(20)), headers={**AUTH, "Content-Type": "application/pdf"})
    assert res.status_code == 200
    body = res.json()
    assert body["parse_status"] == "parsed"
    assert len(body["transactions"]) == 20
    assert isinstance(body["transactions"][0]["amount"], str)


def test_requires_the_token() -> None:
    pdf = build(make_rows(5))
    assert client.post("/v1/statements/parse", content=pdf, headers={"Content-Type": "application/pdf"}).status_code == 401
    assert client.post("/v1/statements/parse", content=pdf, headers={"Authorization": "Bearer nope", "Content-Type": "application/pdf"}).status_code == 401


def test_refuses_without_configured_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SCORING_TOKEN")
    assert client.post("/v1/statements/parse", content=b"%PDF-", headers={**AUTH, "Content-Type": "application/pdf"}).status_code == 503


def test_content_type_and_size() -> None:
    assert client.post("/v1/statements/parse", content=b"x", headers={**AUTH, "Content-Type": "text/plain"}).status_code == 415
    big = b"%PDF-" + b"0" * (10 * 1024 * 1024 + 1)
    assert client.post("/v1/statements/parse", content=big, headers={**AUTH, "Content-Type": "application/pdf"}).status_code == 413
