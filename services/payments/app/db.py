"""Payments table and engine. SQLAlchemy Core: every value is a bound parameter."""

import os
from datetime import UTC, datetime

from sqlalchemy import (
    Column,
    DateTime,
    Engine,
    Integer,
    MetaData,
    String,
    Table,
    create_engine,
)

metadata = MetaData()

payments = Table(
    "payments",
    metadata,
    Column("id", String(36), primary_key=True),
    # One payment per order: the unique key is what makes a redelivered
    # payment.request charge once.
    Column("order_id", String(36), nullable=False, unique=True),
    Column("amount_cents", Integer, nullable=False),
    Column("currency", String(3), nullable=False),
    Column("status", String(16), nullable=False),
    Column("reason", String(40)),
    Column("created_at", DateTime(timezone=True), nullable=False, default=lambda: datetime.now(UTC)),
)


def engine_from_env() -> Engine:
    """Engine for PAYMENTS_DB_URL (postgresql+psycopg://…). The URL holds the
    password, so it is never logged."""
    url = os.environ.get("PAYMENTS_DB_URL")
    if not url:
        raise RuntimeError("PAYMENTS_DB_URL is required")
    return create_engine(url, pool_pre_ping=True, pool_size=5)


def create_schema(engine: Engine) -> None:
    metadata.create_all(engine)


def to_dict(row) -> dict:
    return {
        "paymentId": row.id,
        "orderId": row.order_id,
        "amountCents": row.amount_cents,
        "currency": row.currency,
        "status": row.status,
        "reason": row.reason,
        "createdAt": row.created_at.isoformat(),
    }
