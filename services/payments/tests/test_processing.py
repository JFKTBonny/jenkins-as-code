import json
import uuid

import pytest
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from app import processing
from app.db import payments
from app.processing import InvalidMessage, decide, parse_request, process_payment_request

ORDER = "b0000000-0000-4000-8000-000000000001"


def request(**overrides) -> bytes:
    msg = {
        "messageId": str(uuid.uuid4()),
        "orderId": ORDER,
        "amountCents": 4599,
        "currency": "EUR",
        "paymentToken": "tok_ok",
    }
    msg.update(overrides)
    return json.dumps(msg).encode()


def count(engine) -> int:
    with engine.connect() as conn:
        return conn.execute(select(func.count()).select_from(payments)).scalar_one()


@pytest.mark.parametrize(
    ("token", "status", "reason"),
    [
        ("tok_ok", "APPROVED", None),
        ("tok_declined", "DECLINED", "card_declined"),
        ("tok_insufficient_funds", "DECLINED", "insufficient_funds"),
        ("4111111111111111", "DECLINED", "invalid_token"),
    ],
)
def test_fake_provider_decisions(token, status, reason):
    assert decide(token) == (status, reason)


def test_charges_and_answers(engine):
    result = process_payment_request(engine, request())
    assert result["orderId"] == ORDER
    assert result["status"] == "APPROVED"
    assert result["reason"] is None
    assert uuid.UUID(result["paymentId"])
    assert count(engine) == 1


def test_a_duplicate_request_charges_once(engine):
    first = process_payment_request(engine, request())
    # Redelivered, even with another token: same payment, same answer
    second = process_payment_request(engine, request(paymentToken="tok_declined"))
    assert second["paymentId"] == first["paymentId"]
    assert second["status"] == "APPROVED"
    assert second["messageId"] != first["messageId"]
    assert count(engine) == 1


def test_a_concurrent_charge_uses_the_winner(engine, monkeypatch):
    # Simulate another worker inserting between our lookup and our insert
    real_find = processing._find
    calls = []

    def racing_find(eng, order_id):
        calls.append(order_id)
        if len(calls) == 1:
            with eng.begin() as conn:
                conn.execute(
                    payments.insert().values(
                        id="p-1", order_id=order_id, amount_cents=1, currency="EUR", status="DECLINED", reason="x"
                    )
                )
            return None
        return real_find(eng, order_id)

    monkeypatch.setattr(processing, "_find", racing_find)
    result = process_payment_request(engine, request())
    assert result["paymentId"] == "p-1"
    assert count(engine) == 1
    with pytest.raises(IntegrityError), engine.begin() as conn:
        conn.execute(payments.insert().values(id="p-2", order_id=ORDER, amount_cents=1, currency="EUR", status="X"))


@pytest.mark.parametrize(
    "body",
    [
        b"not json",
        b"\xff\xfe",
        b"[1, 2]",
        request(orderId="42"),
        request(orderId=None),
        request(amountCents=0),
        request(amountCents=True),
        request(amountCents="45.99"),
        request(amountCents=10_000_001),
        request(currency="eur"),
        request(paymentToken=""),
        request(paymentToken="x" * 65),
    ],
)
def test_invalid_requests_are_refused(body):
    with pytest.raises(InvalidMessage):
        parse_request(body)


def test_order_ids_are_normalised():
    assert parse_request(request(orderId=ORDER.upper()))["order_id"] == ORDER
