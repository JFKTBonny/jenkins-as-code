# How the payments service was built, step by step

> **What this file is.** A build log for `services/payments`: every step taken to create
> the service, in order, with the reason for each one. It goes from the empty sample to the
> service running in the shop and passing its pipeline. Each step points at the file it
> produced. The problems found along the way and their fixes come from the git history
> (commit ids in brackets).
>
> For what the service *does* see [README.md](README.md). For the whole shop see
> [../README.md](../README.md) and [docs/ecommerce-architecture.md](../../docs/ecommerce-architecture.md).

| | |
|---|---|
| **Role in the shop** | A **fake** payment provider: decides approved / declined from a test token, charges each order once |
| **Stack** | Python 3.13, Flask 3.1, SQLAlchemy 2.1 (Core), psycopg 3, pika (RabbitMQ), gunicorn |
| **Runs as** | Two processes from **one image**: `payments` (read-only HTTP API) and `payments-worker` (RabbitMQ consumer) |
| **Owns** | Postgres database `payments` (role `payments`) |
| **Consumes / publishes** | RabbitMQ: `payment.request` in (queue `payments.requests`), `payment.result` out (queue `orders.payment-results`) |
| **Tests** | 33 pytest tests, SQLite in memory + a fake channel, 99% coverage (verified 2026-12-15) |
| **Pipeline extras** | pytest-cov, Bandit, pip-audit |

---

## Part 1 — The ideas behind it

| Idea | What it means here |
|---|---|
| **Command over a queue** | Orders does not call payments over HTTP and wait. It puts a `payment.request` *command* on RabbitMQ and carries on. The worker answers later with a `payment.result`. If payments is down, the requests wait in the queue; nothing is lost. |
| **RabbitMQ vs Kafka in this shop** | RabbitMQ carries **commands** for one consumer ("charge this order"). Kafka carries **events** that anyone may read ("this order was paid"). |
| **Tokens, never card numbers** | The shopper picks a test method; the shop only ever sees `tok_ok`, `tok_declined` or `tok_insufficient_funds`. No card number enters the system, so there is no PCI scope. |
| **Charge once** | A request can be delivered twice (a worker crash before the ack, a redelivery). A **unique key on `order_id`** in the `payments` table makes the second insert fail, and the worker answers with the first charge's result. |
| **Ack after the work** | The message is acknowledged only after the payment is committed **and** the broker has confirmed the result message (publisher confirms). A crash in between means a redelivery, which the unique key makes harmless. |
| **Dead-letter queue** | A message that can never succeed (not JSON, no order id…) is rejected straight to `payments.dead-letter`. A message that fails for a passing reason (database down) is requeued. The **quorum queue** dead-letters it after 5 deliveries, so a "poison" message cannot loop forever. |

```mermaid
sequenceDiagram
  participant O as orders (outbox relay)
  participant X as exchange "payments" (direct)
  participant W as payments-worker
  participant DB as Postgres (payments)
  O->>X: payment.request {orderId, amountCents, currency, paymentToken}
  X->>W: queue payments.requests
  W->>DB: INSERT payment (unique order_id) — or read the existing one
  W->>X: payment.result {orderId, paymentId, status, reason} (confirmed)
  W-->>X: basic_ack (only now)
  X->>O: queue orders.payment-results
```

---

## Part 2 — The build, step by step

### Step 0 — Where it started: a sample "Tasks" API (2026-12-08)

The service began as `services/python`, one of five sample REST APIs written to exercise
the DevSecOps pipeline [e718d64]. Bringing that sample to green produced a few
Python-specific fixes that are still in place (Steps 7 and 10). It was renamed
`python → payments` on 2026-12-10 [22485c2], and on 2026-12-14 the Tasks code was
replaced by the payment provider [cdf722a].

### Step 1 — Dependencies ([requirements.txt](requirements.txt), [pyproject.toml](pyproject.toml))

```
flask==3.1.3            # the read-only HTTP API
flask-wtf==1.3.0        # CSRF protection (see Step 4)
gunicorn==27.0.1        # production WSGI server
sqlalchemy==2.1.10      # SQL with bound parameters (Core, no ORM)
psycopg[binary]==3.3.10 # Postgres driver
pika==1.5.1             # RabbitMQ client
```

Every version is **pinned** (`==`). pip-audit and Trivy check this exact file in the
pipeline, and an unpinned range could pull a different, vulnerable version tomorrow.

`pyproject.toml` holds the tool settings: pytest's `pythonpath`, coverage with
`branch = true` (it counts both sides of every `if`), and Bandit's excluded folders.

### Step 2 — The table ([app/db.py](app/db.py))

```python
payments = Table("payments", metadata,
    Column("id", String(36), primary_key=True),
    Column("order_id", String(36), nullable=False, unique=True),   # ← charge once
    Column("amount_cents", Integer, nullable=False),
    Column("currency", String(3), nullable=False),
    Column("status", String(16), nullable=False),                  # APPROVED / DECLINED
    Column("reason", String(40)),                                  # card_declined, insufficient_funds…
    Column("created_at", DateTime(timezone=True), ...))
```

`metadata.create_all(engine)` creates the table if it is missing; there is no migration tool
for one table. `engine_from_env()` reads `PAYMENTS_DB_URL`
(`postgresql+psycopg://…`), fails fast if it is missing, never logs it (it holds the
password), and turns on `pool_pre_ping` so a connection dropped by Postgres is replaced
instead of failing a request.

### Step 3 — The payment logic ([app/processing.py](app/processing.py))

Pure logic, no RabbitMQ, so it is easy to test.

**The fake provider:**

```python
DECISIONS = {
    "tok_ok":                 ("APPROVED", None),
    "tok_declined":           ("DECLINED", "card_declined"),
    "tok_insufficient_funds": ("DECLINED", "insufficient_funds"),
}
# anything else → ("DECLINED", "invalid_token")
```

**Strict message validation** in `parse_request`. Anything wrong raises `InvalidMessage`,
which means "dead-letter it, retrying cannot help":

- `orderId` must be a UUID (lower-cased);
- `amountCents` a positive integer up to 10,000,000. `isinstance(amount, bool)` is
  refused explicitly, because in Python `True` *is* an `int`;
- `currency` three capital letters, `paymentToken` 1–64 characters.

**Charge once** in `process_payment_request`:

```python
row = _find(engine, order_id)
if row is None:
    try:
        INSERT payment(...)            # unique order_id
    except IntegrityError:
        pass                           # another worker charged it first: use its result
    row = _find(engine, order_id)
return {"messageId": uuid4(), "orderId": ..., "paymentId": row.id, "status": row.status, "reason": row.reason}
```

The `IntegrityError` branch covers the race where two workers get the same order at the
same moment: the database decides, and both answer with the winner's result.

### Step 4 — The HTTP API ([app/\_\_init\_\_.py](app/__init__.py), [wsgi.py](wsgi.py))

The API is **read-only on purpose**: charges happen only through RabbitMQ.

| Endpoint | Answers |
|---|---|
| `GET /payments/{orderId}` | the payment as JSON, `404` if unknown or malformed |
| `GET /health`, `GET /ready` | liveness; `SELECT 1` on the database (`503 DATABASE_DOWN`) |

Hardening in `create_app`:

| Code | Why |
|---|---|
| `MAX_CONTENT_LENGTH = 10 * 1024` | Bodies over 10 KB are refused |
| `CSRFProtect(app)` with a random `SECRET_KEY` | Every route is a `GET` today, but a write route added later is covered automatically. Sonar rule S4502 asked for it [cdf722a] |
| `@app.after_request` security headers | The headers ZAP checks for |
| `@app.errorhandler(HTTPException)` | Errors are JSON (`{"error": "not found"}`), never HTML pages or stack traces |

`create_app(engine)` takes the engine as a parameter (the "application factory" pattern),
so tests pass a SQLite engine.

`wsgi.py` is what gunicorn loads. It creates the schema once, builds the app, then calls
`engine.dispose()`: with `gunicorn --preload` the module is imported once in the master
before it forks its workers, and a worker must not inherit the master's database
connection.

### Step 5 — The RabbitMQ worker ([app/worker.py](app/worker.py))

**Topology.** Both payments and orders declare the same exchanges and queues, so it does
not matter which one starts first:

```python
EXCHANGE = "payments"               # direct
DLX = "payments.dlx"                # fanout → payments.dead-letter
WORK_QUEUE_ARGS = {"x-queue-type": "quorum", "x-dead-letter-exchange": DLX, "x-delivery-limit": 5}
payments.requests       ← routing key payment.request
orders.payment-results  ← routing key payment.result
```

These must match the declaration in orders
([../orders/src/DotnetApp/Messaging.cs](../orders/src/DotnetApp/Messaging.cs),
`RabbitTopology`) exactly. RabbitMQ refuses a second declaration with different
arguments, and a test checks the names and arguments against the contract.

**One delivery** (`handle_delivery`):

| What happened | Action |
|---|---|
| Processed | `basic_publish` the result (`mandatory=True`, persistent, under `confirm_delivery`, so it raises unless the broker confirms), then `basic_ack` |
| `InvalidMessage` | `basic_reject(requeue=False)` → dead-letter queue |
| `SQLAlchemyError` | `basic_nack(requeue=True)` → tried again; dead-lettered after 5 deliveries |

**The loop** (`Worker.run`): `prefetch_count=10`, process events one second at a time,
touch a heartbeat file each second, and reconnect after 3 s if RabbitMQ goes away. SIGTERM
sets `running = False` for a clean stop.

**The heartbeat** is how compose knows the worker is alive: the worker has no HTTP port to
probe. Its health check fails if `/tmp/payments-worker.alive` is older than 30 s. The path
comes from `tempfile.gettempdir()`, not a hard-coded `"/tmp"`, which Bandit flags as B108
[cdf722a].

### Step 6 — Tests ([tests/](tests/))

[tests/conftest.py](tests/conftest.py) builds an in-memory SQLite engine with `StaticPool`
(one shared connection, so every query sees the same in-memory database) and a Flask test
client.

| File | What it proves |
|---|---|
| `test_api.py` (6) | health/ready, a database outage is a 503, headers and JSON errors, `GET /payments/{id}`, **no way to charge over HTTP**, CSRF protection is on |
| `test_processing.py` (6 functions, some parametrized) | each token's decision, a charge and its answer, a duplicate request charges once, the concurrent-charge race uses the winner, invalid requests refused, ids normalised |
| `test_worker.py` (7) | the topology matches the contract, publish-then-ack, invalid → dead-letter, database error → requeue, the worker loop stops cleanly, it retries while RabbitMQ is down, the URL is required |

The `main()` function has `# pragma: no cover`: it is process wiring, exercised by the
compose end-to-end check instead.

```bash
cd services/payments
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD":/src -w /src santonix/ci-python:local \
  sh -c 'python -m venv --system-site-packages /tmp/v && . /tmp/v/bin/activate \
         && pip install -q -r requirements.txt && python -m pytest -q --cov=app'
# 2026-12-15: 33 passed, TOTAL coverage 99%
```

### Step 7 — The container image ([Dockerfile](Dockerfile))

```dockerfile
FROM python:3.13-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
RUN pip install -r requirements.txt && pip uninstall -y pip
COPY app ./app
COPY wsgi.py .
USER 10001:10001
CMD ["gunicorn", "--bind", "0.0.0.0:8080", "--workers", "2", "--worker-tmp-dir", "/dev/shm",
     "--preload", "--access-logfile", "-", "wsgi:app"]
```

| Line | Why |
|---|---|
| `apt-get upgrade` | The base image lagged behind Debian security updates (openssl, zstd, glibc HIGH CVEs with fixes available) and failed the Trivy image gate [f9beb77] |
| `pip uninstall -y pip` | pip is only needed to install. Removing it shrinks the image, and its vendored setuptools entry in the SBOM was tripping Trivy [f9beb77] |
| `PYTHONDONTWRITEBYTECODE=1` | No `.pyc` writes: the root filesystem is read-only |
| `--worker-tmp-dir /dev/shm` | gunicorn's worker heartbeat files go to memory, not the read-only disk |
| `--bind 0.0.0.0:8080` **in the command** | Binding to all interfaces in Python code is a Bandit finding (B104). Here it is the server's configuration, where it belongs [README: How each stage is satisfied] |
| `--preload` | Imports `wsgi.py` once, so the schema is created once, before forking |

The **worker** uses the same image with another command, `python -m app.worker` (see
Step 9).

### Step 8 — Kubernetes manifest ([k8s/deployment.yaml](k8s/deployment.yaml))

The pattern shared by every service: a Deployment `payments` with a container named `app`
(the pipeline's `kubectl set image` target), a ClusterIP Service on port 80 → 8080, and a
default-deny NetworkPolicy. Non-root UID 10001, read-only root filesystem, all capabilities
dropped, seccomp `RuntimeDefault`, no service-account token. Resources are 128 Mi
requested and a 500m / 256 Mi limit, with ephemeral storage on `/tmp` [fa21254].

> Not there yet: the worker as a **second Deployment** (same image, `command:
> ["python","-m","app.worker"]`) with its RabbitMQ Secret. That is part of the move to
> Kubernetes ("Known gaps" in [../README.md](../README.md)).

### Step 9 — Wiring it into the shop ([../compose.yaml](../compose.yaml))

Two services, one image:

```yaml
payments:                       # the HTTP API, builds shop/payments:local
  build: ./payments
  environment:
    PAYMENTS_DB_URL: postgresql+psycopg://payments:${PAYMENTS_DB_PASSWORD:?…}@postgres:5432/payments
  networks: [services, data]

payments-worker:                # same image, another command
  image: shop/payments:local
  command: ["python", "-m", "app.worker"]
  environment:
    PAYMENTS_DB_URL: ...
    RABBITMQ_URL: amqp://${RABBITMQ_USER:?…}:${RABBITMQ_PASSWORD:?…}@rabbitmq:5672/shop
  healthcheck:
    test: ["CMD", "python", "-c", "...heartbeat file younger than 30 s..."]
  networks: [data]              # only Postgres and RabbitMQ: no other service can reach it
  depends_on:
    payments: {condition: service_healthy}   # builds the image and creates the schema first
    rabbitmq: {condition: service_healthy}
```

The worker sits on the internal `data` network only. It needs nothing but Postgres and
RabbitMQ, so no other service can reach it [4e1473b].

### Step 10 — The pipeline ([Jenkinsfile](Jenkinsfile))

The shared 17 stages. What is specific to Python:

| Stage | Command | Notes |
|---|---|---|
| Build image | `santonix/ci-python:local` | `python:3.13-slim` plus pinned pytest, pytest-cov, Bandit and pip-audit (`agents/build/python`), instead of `pip install` on every run [061c339] |
| 4 Build | `python -m venv --system-site-packages .venv`, `pip install -r requirements.txt`, `python -m compileall` | `--system-site-packages` lets the venv see the image's pytest |
| 5 Tests | `python -m pytest --junitxml=reports/pytest.xml --cov=. --cov-report=xml:coverage.xml` | `python -m pytest`, not `pytest`: the image's `pytest` script runs on the system interpreter and does not see the project's packages (reproduced) [061c339] |
| 6 SAST | Semgrep `p/python` ∥ **Bandit** (`-ll`, medium and above, SARIF) ∥ SonarQube | |
| 8 SCA | **pip-audit** `-r requirements.txt --strict` ∥ Trivy FS | `--cache-dir "$PIP_CACHE_DIR/pip-audit"`: the container runs with an unwritable `HOME`, and pip-audit crashed creating `~/.cache` [ac4dc0b] |

[sonar-project.properties](sonar-project.properties) tells the scanner where the sources,
tests, coverage (`coverage.xml`) and test report are.

---

## Part 3 — Check it yourself

```bash
cd services
docker compose ps payments payments-worker            # both (healthy)
docker compose logs -f payments-worker                # "order … : payment APPROVED"
```

Buy something on http://localhost:8084, then look up its payment through the gateway
container (payments is not published):

```bash
ORDER=<an order id from the order page>
docker compose exec -T gateway node -e "fetch('http://payments:8080/payments/$ORDER').then(r=>r.text()).then(console.log)"
docker compose exec postgres psql -U postgres -d payments -c 'select order_id, status, reason from payments order by created_at desc limit 5'
```

Open the RabbitMQ UI at http://localhost:15672 (user and password from `.env`), vhost
`shop`: you will see `payments.requests`, `orders.payment-results` and
`payments.dead-letter`.

Trip a gate on purpose (throwaway branch): add `import pickle` and
`pickle.loads(request.data)` to a route, and Bandit fails the SAST stage.

## File map

| File | Created in step |
|---|---|
| `requirements.txt`, `pyproject.toml` | 1 |
| `app/db.py` | 2 |
| `app/processing.py` | 3 |
| `app/__init__.py`, `wsgi.py` | 4 |
| `app/worker.py` | 5 |
| `tests/` | 6 |
| `Dockerfile`, `.dockerignore` | 7 |
| `k8s/deployment.yaml` | 8 |
| `../compose.yaml` (`payments`, `payments-worker`) | 9 |
| `Jenkinsfile`, `sonar-project.properties` | 10 |
