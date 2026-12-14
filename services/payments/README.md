# payments — Python 3.13 / Flask

The Afro Market's fake payment provider, in Postgres (database `payments`).

- **Worker** (`python -m app.worker`): consumes `payment.request` from RabbitMQ, charges once
  per order (a unique key on `order_id`), and publishes `payment.result`. Invalid messages go
  to `payments.dead-letter`; failures are retried, then dead-lettered after 5 deliveries.
- **API** (gunicorn): `GET /payments/{orderId}`, `GET /health`, `GET /ready`. Read-only:
  charges happen only through RabbitMQ.

Tokens, never card numbers: `tok_ok` is approved, `tok_declined` and
`tok_insufficient_funds` are declined, anything else is declined as `invalid_token`.
Environment: `PAYMENTS_DB_URL` (`postgresql+psycopg://…`), `RABBITMQ_URL` (worker).

## Test

```bash
pip install -r requirements.txt pytest pytest-cov && pytest --cov=app    # SQLite and a fake channel
```
