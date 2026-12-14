import json
from types import SimpleNamespace

import pika
import pytest
from sqlalchemy.exc import OperationalError

from app import worker
from app.worker import Worker, declare_topology, handle_delivery

ORDER = "b0000000-0000-4000-8000-000000000001"
REQUEST = json.dumps({"orderId": ORDER, "amountCents": 650, "currency": "EUR", "paymentToken": "tok_ok"}).encode()


class FakeChannel:
    def __init__(self):
        self.calls = []

    def __getattr__(self, name):
        def record(*args, **kwargs):
            self.calls.append((name, args, kwargs))

        return record

    def names(self):
        return [c[0] for c in self.calls]


METHOD = SimpleNamespace(delivery_tag=7)


def test_topology_matches_the_contract():
    ch = FakeChannel()
    declare_topology(ch)
    declared = {c[1][0]: c[2] for c in ch.calls if c[0] == "queue_declare"}
    assert declared["payments.requests"]["arguments"]["x-delivery-limit"] == 5
    assert declared["orders.payment-results"]["arguments"] == declared["payments.requests"]["arguments"]
    assert declared["payments.dead-letter"] == {"durable": True}
    binds = [(c[1], c[2]) for c in ch.calls if c[0] == "queue_bind"]
    assert (("payments.requests", "payments"), {"routing_key": "payment.request"}) in binds


def test_a_valid_request_is_published_then_acked(engine):
    ch = FakeChannel()
    assert handle_delivery(ch, METHOD, REQUEST, engine) == "acked"
    assert ch.names() == ["basic_publish", "basic_ack"]
    publish = ch.calls[0]
    assert publish[1][:2] == ("payments", "payment.result")
    result = json.loads(publish[1][2])
    assert result["status"] == "APPROVED"
    assert publish[2]["properties"].delivery_mode == pika.DeliveryMode.Persistent.value
    assert publish[2]["mandatory"] is True
    assert ch.calls[1][1] == (7,)


def test_an_invalid_request_is_dead_lettered(engine):
    ch = FakeChannel()
    assert handle_delivery(ch, METHOD, b"{}", engine) == "rejected"
    assert ch.calls == [("basic_reject", (7,), {"requeue": False})]


def test_a_database_error_requeues(engine, monkeypatch):
    def boom(*_):
        raise OperationalError("SELECT", {}, Exception("down"))

    monkeypatch.setattr(worker, "process_payment_request", boom)
    ch = FakeChannel()
    assert handle_delivery(ch, METHOD, REQUEST, engine) == "requeued"
    assert ch.calls == [("basic_nack", (7,), {"requeue": True})]


class FakeConnection:
    def __init__(self, worker_ref):
        self.worker = worker_ref
        self.is_open = True
        self.chan = FakeChannel()

    def channel(self):
        return self.chan

    def process_data_events(self, time_limit):
        self.worker.stop()

    def close(self):
        self.is_open = False


def test_worker_consumes_until_stopped(engine, monkeypatch, tmp_path):
    monkeypatch.setattr(worker, "HEARTBEAT_FILE", tmp_path / "alive")
    w = Worker(engine, "amqp://guest:guest@localhost:5672/shop")
    conn = FakeConnection(w)
    monkeypatch.setattr(worker.pika, "BlockingConnection", lambda params: conn)
    w.run()
    assert "confirm_delivery" in conn.chan.names()
    consume = next(c for c in conn.chan.calls if c[0] == "basic_consume")
    assert consume[1][0] == "payments.requests"
    # The registered callback handles a delivery
    ch = FakeChannel()
    consume[1][1](ch, METHOD, None, REQUEST)
    assert ch.names() == ["basic_publish", "basic_ack"]
    assert (tmp_path / "alive").exists()
    assert conn.is_open is False


def test_worker_retries_when_rabbitmq_is_down(engine, monkeypatch):
    w = Worker(engine, "amqp://guest:guest@localhost:5672/shop")
    attempts = []

    def refuse(params):
        attempts.append(params)
        w.stop()
        raise pika.exceptions.AMQPConnectionError("refused")

    monkeypatch.setattr(worker.pika, "BlockingConnection", refuse)
    monkeypatch.setattr(worker.time, "sleep", lambda s: None)
    w.run()
    assert len(attempts) == 1


def test_engine_from_env_requires_the_url(monkeypatch):
    from app.db import engine_from_env

    monkeypatch.delenv("PAYMENTS_DB_URL", raising=False)
    with pytest.raises(RuntimeError):
        engine_from_env()
    monkeypatch.setenv("PAYMENTS_DB_URL", "postgresql+psycopg://payments:pw@postgres:5432/payments")
    engine = engine_from_env()  # lazy: nothing connects yet
    assert engine.url.database == "payments"
    assert engine.url.host == "postgres"
