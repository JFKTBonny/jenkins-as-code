"""RabbitMQ worker: consumes payment.request, publishes payment.result.

    python -m app.worker

Messages are acknowledged only after the payment is committed and the
result is confirmed by the broker. An invalid message is rejected without
requeue and lands in payments.dead-letter; any other failure is requeued,
and the quorum queue dead-letters it after 5 deliveries.
"""

import json
import logging
import os
import signal
import tempfile
import time
from pathlib import Path

import pika
from sqlalchemy import Engine
from sqlalchemy.exc import SQLAlchemyError

from .db import create_schema, engine_from_env
from .processing import InvalidMessage, process_payment_request

log = logging.getLogger("payments.worker")

EXCHANGE = "payments"
DLX = "payments.dlx"
DEAD_LETTER_QUEUE = "payments.dead-letter"
REQUEST_QUEUE = "payments.requests"
RESULT_QUEUE = "orders.payment-results"
REQUEST_KEY = "payment.request"
RESULT_KEY = "payment.result"

# Must match the declaration in orders (same names, same arguments), or
# RabbitMQ refuses the second declaration.
WORK_QUEUE_ARGS = {"x-queue-type": "quorum", "x-dead-letter-exchange": DLX, "x-delivery-limit": 5}

# Touched every second while consuming; the compose healthcheck reads its age
HEARTBEAT_FILE = Path(tempfile.gettempdir()) / "payments-worker.alive"


def declare_topology(channel) -> None:
    channel.exchange_declare(EXCHANGE, exchange_type="direct", durable=True)
    channel.exchange_declare(DLX, exchange_type="fanout", durable=True)
    channel.queue_declare(DEAD_LETTER_QUEUE, durable=True)
    channel.queue_bind(DEAD_LETTER_QUEUE, DLX)
    for queue, key in ((REQUEST_QUEUE, REQUEST_KEY), (RESULT_QUEUE, RESULT_KEY)):
        channel.queue_declare(queue, durable=True, arguments=WORK_QUEUE_ARGS)
        channel.queue_bind(queue, EXCHANGE, routing_key=key)


def handle_delivery(channel, method, body: bytes, engine: Engine) -> str:
    """Processes one delivery and acks, rejects or requeues it. Returns what happened."""
    try:
        result = process_payment_request(engine, body)
    except InvalidMessage as err:
        log.warning("dead-lettering an invalid payment.request: %s", err)
        channel.basic_reject(method.delivery_tag, requeue=False)
        return "rejected"
    except SQLAlchemyError:
        log.exception("database error, requeueing the payment.request")
        channel.basic_nack(method.delivery_tag, requeue=True)
        return "requeued"
    channel.basic_publish(
        EXCHANGE,
        RESULT_KEY,
        json.dumps(result).encode(),
        properties=pika.BasicProperties(
            content_type="application/json", delivery_mode=pika.DeliveryMode.Persistent, message_id=result["messageId"]
        ),
        mandatory=True,
    )
    channel.basic_ack(method.delivery_tag)
    log.info("order %s: payment %s", result["orderId"], result["status"])
    return "acked"


class Worker:
    def __init__(self, engine: Engine, url: str) -> None:
        self.engine = engine
        self.params = pika.URLParameters(url)
        self.running = True

    def stop(self, *_):
        self.running = False

    def run_once(self) -> None:
        """One connection's lifetime: consume until stopped or disconnected."""
        connection = pika.BlockingConnection(self.params)
        try:
            channel = connection.channel()
            channel.confirm_delivery()  # basic_publish raises unless the broker confirms
            declare_topology(channel)
            channel.basic_qos(prefetch_count=10)
            channel.basic_consume(
                REQUEST_QUEUE, lambda ch, method, _props, body: handle_delivery(ch, method, body, self.engine)
            )
            log.info("consuming %s", REQUEST_QUEUE)
            while self.running:
                connection.process_data_events(time_limit=1)
                HEARTBEAT_FILE.touch()
        finally:
            if connection.is_open:
                connection.close()

    def run(self) -> None:
        while self.running:
            try:
                self.run_once()
            except (pika.exceptions.AMQPError, OSError) as err:
                log.warning("rabbitmq unavailable (%s), retrying in 3 s", type(err).__name__)
                time.sleep(3)


def main() -> None:  # pragma: no cover - process wiring, exercised by scripts/ecommerce-e2e.sh
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    engine = engine_from_env()
    while True:
        try:
            create_schema(engine)
            break
        except SQLAlchemyError:
            log.warning("waiting for postgres")
            time.sleep(2)
    worker = Worker(engine, os.environ["RABBITMQ_URL"])
    signal.signal(signal.SIGTERM, worker.stop)
    signal.signal(signal.SIGINT, worker.stop)
    worker.run()


if __name__ == "__main__":  # pragma: no cover
    main()
