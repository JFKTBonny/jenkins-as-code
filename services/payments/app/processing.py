"""Handles one payment.request: validate, charge once, build the payment.result."""

import json
import re
import uuid

from sqlalchemy import Engine, select
from sqlalchemy.exc import IntegrityError

from .db import payments

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
CURRENCY_RE = re.compile(r"^[A-Z]{3}$")
MAX_AMOUNT_CENTS = 10_000_000

# The fake provider. Tokens stand in for cards, so no card number ever
# enters the system (no PCI scope). See docs/ecommerce-architecture.md.
DECISIONS = {
    "tok_ok": ("APPROVED", None),
    "tok_declined": ("DECLINED", "card_declined"),
    "tok_insufficient_funds": ("DECLINED", "insufficient_funds"),
}


class InvalidMessage(ValueError):
    """The message can never succeed: it goes to the dead-letter queue."""


def decide(token: str) -> tuple[str, str | None]:
    return DECISIONS.get(token, ("DECLINED", "invalid_token"))


def parse_request(body: bytes) -> dict:
    try:
        msg = json.loads(body)
    except (ValueError, UnicodeDecodeError) as err:
        raise InvalidMessage("not JSON") from err
    if not isinstance(msg, dict):
        raise InvalidMessage("not an object")
    order_id = msg.get("orderId")
    if not isinstance(order_id, str) or not UUID_RE.match(order_id.lower()):
        raise InvalidMessage("orderId must be a UUID")
    amount = msg.get("amountCents")
    # bool is an int in Python: refuse it explicitly
    if not isinstance(amount, int) or isinstance(amount, bool) or not 0 < amount <= MAX_AMOUNT_CENTS:
        raise InvalidMessage("amountCents must be a positive integer")
    currency = msg.get("currency")
    if not isinstance(currency, str) or not CURRENCY_RE.match(currency):
        raise InvalidMessage("currency must be 3 capital letters")
    token = msg.get("paymentToken")
    if not isinstance(token, str) or not 0 < len(token) <= 64:
        raise InvalidMessage("paymentToken is required")
    return {"order_id": order_id.lower(), "amount_cents": amount, "currency": currency, "token": token}


def process_payment_request(engine: Engine, body: bytes) -> dict:
    """Charges the order once and returns the payment.result message.

    A redelivered request (same orderId) does not charge again: it answers
    with the result of the first charge.
    """
    req = parse_request(body)
    row = _find(engine, req["order_id"])
    if row is None:
        status, reason = decide(req["token"])
        try:
            with engine.begin() as conn:
                conn.execute(
                    payments.insert().values(
                        id=str(uuid.uuid4()),
                        order_id=req["order_id"],
                        amount_cents=req["amount_cents"],
                        currency=req["currency"],
                        status=status,
                        reason=reason,
                    )
                )
        except IntegrityError:
            pass  # another worker charged this order first: use its result
        row = _find(engine, req["order_id"])
    return {
        "messageId": str(uuid.uuid4()),
        "orderId": row.order_id,
        "paymentId": row.id,
        "status": row.status,
        "reason": row.reason,
    }


def _find(engine: Engine, order_id: str):
    with engine.connect() as conn:
        return conn.execute(select(payments).where(payments.c.order_id == order_id)).first()
