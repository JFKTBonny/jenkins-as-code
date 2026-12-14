import json

from sqlalchemy import create_engine

from app import create_app
from app.processing import process_payment_request

ORDER = "b0000000-0000-4000-8000-000000000001"


def test_index_health_ready(client):
    assert client.get("/").get_json()["service"] == "payments"
    assert client.get("/health").get_json() == {"status": "UP"}
    assert client.get("/ready").get_json() == {"status": "READY"}


def test_ready_reports_a_database_outage():
    broken = create_engine("sqlite:////nonexistent-dir/x.db")
    res = create_app(broken).test_client().get("/ready")
    broken.dispose()
    assert res.status_code == 503
    assert res.get_json() == {"status": "DATABASE_DOWN"}


def test_security_headers_and_json_errors(client):
    res = client.get("/nope")
    assert res.status_code == 404
    assert res.get_json() == {"error": "not found"}
    assert res.headers["X-Content-Type-Options"] == "nosniff"
    assert res.headers["Cache-Control"] == "no-store"


def test_get_payment(client, engine):
    assert client.get(f"/payments/{ORDER}").status_code == 404
    assert client.get("/payments/not-a-uuid").status_code == 404
    body = {"orderId": ORDER, "amountCents": 1290, "currency": "EUR", "paymentToken": "tok_insufficient_funds"}
    process_payment_request(engine, json.dumps(body).encode())
    res = client.get(f"/payments/{ORDER.upper()}")
    assert res.status_code == 200
    data = res.get_json()
    assert data["status"] == "DECLINED"
    assert data["reason"] == "insufficient_funds"
    assert data["amountCents"] == 1290
    assert "createdAt" in data


def test_charges_are_not_possible_over_http(client):
    assert client.post(f"/payments/{ORDER}", json={}).status_code == 405


def test_csrf_protection_is_on(engine):
    app = create_app(engine)
    assert "csrf" in app.extensions
    assert len(app.config["SECRET_KEY"]) == 64
