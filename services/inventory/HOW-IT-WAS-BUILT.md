# How the inventory service was built, step by step

> **What this file is.** A build log for `services/inventory`: every step taken to create
> the service, in order, with the reason for each one. It goes from the empty sample to the
> service running in the shop and passing its pipeline. Each step points at the file it
> produced. The problems found along the way and their fixes come from the git history
> (commit ids in brackets).
>
> For what the service *does* (endpoints, environment) see [README.md](README.md). For the
> whole shop see [../README.md](../README.md) and
> [docs/ecommerce-architecture.md](../../docs/ecommerce-architecture.md).

| | |
|---|---|
| **Role in the shop** | Stock, reservations for orders waiting for payment, expiry, restock |
| **Stack** | Go 1.26, standard `net/http` (Go 1.22+ routing), `pgx/v5`, `segmentio/kafka-go` |
| **Owns** | Postgres database `inventory` (role `inventory`) |
| **Listens to** | Kafka topic `orders.events`, consumer group `inventory` (`OrderPaid`, `OrderCancelled`) |
| **Called by** | orders (`POST /reservations` at checkout), gateway (stock badges, back-office restock) |
| **Tests** | 27 test functions, run with `-race`; handlers on a fake store, SQL pinned with a scripted fake DB |
| **Pipeline extras** | gotestsum (JUnit XML), gosec, govulncheck |

---

## Part 1 — The ideas behind it

| Idea | What it means here |
|---|---|
| **Reservation** | At checkout, orders does not *sell* stock, it *holds* it: `available` goes down and `reserved` goes up. The payment's outcome then decides: paid → **COMMITTED** (the units leave `reserved`), cancelled → **RELEASED** (they go back to `available`), no answer in 15 minutes → **EXPIRED** (also back). |
| **All or nothing** | An order with three products reserves all three or none. Everything runs in one database transaction. If one line is short, the whole transaction rolls back. |
| **Never oversell** | Two shoppers buying the last djembe at the same moment: only one may win. The stock update is **conditional**, `UPDATE … WHERE available >= quantity`, and Postgres runs it under the row lock. The second update finds no row to change, so its reservation fails with `409`. |
| **No deadlocks** | If checkout A locks product 1 then 2 while checkout B locks 2 then 1, each waits for the other forever. Sorting the lines by product id before locking means everyone locks in the same order. |
| **Idempotent API** | `POST /reservations` for the same `orderId` twice returns the first reservation (`200`), not a second one. A retried HTTP call from orders cannot hold stock twice. |
| **Idempotent consumer** | Kafka may deliver an event twice. The `eventId` is inserted in `processed_events` in the same transaction as its effect; a duplicate inserts nothing and changes nothing. |
| **Safety net** | Orders cancels unpaid orders after 10 minutes, which releases the stock through `OrderCancelled`. The 15-minute expiry in inventory only matters if that event never comes. |

```mermaid
stateDiagram-v2
  [*] --> HELD: POST /reservations (stock: available → reserved)
  HELD --> COMMITTED: OrderPaid (reserved → sold)
  HELD --> RELEASED: OrderCancelled (reserved → available)
  HELD --> EXPIRED: 15 min, no answer (reserved → available)
```

---

## Part 2 — The build, step by step

### Step 0 — Where it started: a sample "Tasks" API (2026-12-08)

The service began as `services/golang`, one of five identical sample REST APIs written to
exercise the DevSecOps pipeline [e718d64]. While it was being verified, `PORT` was made
to accept only an integer (with tests), and two gosec findings on the loopback health
probe were suppressed **with a written reason** rather than by turning gosec off.

On 2026-12-10 the folder was renamed `golang → inventory` [22485c2], and on 2026-12-14
the Tasks code was replaced by the stock keeper [84f6ea3].

### Step 1 — The Go module ([go.mod](go.mod))

```
module example.com/inventory
go 1.26.0
require (
    github.com/jackc/pgx/v5 v5.13.0        // Postgres driver + connection pool
    github.com/segmentio/kafka-go v0.4.51  // Kafka consumer
)
```

Only two direct dependencies; the HTTP server and router are the standard library. Since Go
1.22, `http.ServeMux` understands methods and path variables
(`"POST /stock/{productId}/restock"`), so no web framework is needed.

`klauspost/compress` (indirect, pulled in by kafka-go) was bumped to **1.21.0** because
govulncheck reported GO-2026-6865 [84f6ea3].

### Step 2 — The schema ([schema.sql](schema.sql))

Four tables, all `CREATE TABLE IF NOT EXISTS`, so the file is **applied at every start**:

| Table | Holds |
|---|---|
| `stock` | `product_id`, `available CHECK (>= 0)`, `reserved CHECK (>= 0)` |
| `reservations` | `order_id` (primary key = one reservation per order), `status` (`HELD`/`COMMITTED`/`RELEASED`/`EXPIRED`), `expires_at` |
| `reservation_items` | the lines of a reservation (`order_id`, `product_id`, `quantity > 0`) |
| `processed_events` | Kafka event ids already applied |

A **partial index** keeps the expiry job cheap: it covers only the rows it ever looks for.

```sql
CREATE INDEX IF NOT EXISTS reservations_held_idx ON reservations (expires_at) WHERE status = 'HELD';
```

The seed gives stock to the 18 catalog products, using **the same ids as catalog's
`V2__seed_products.sql`**, with `ON CONFLICT DO NOTHING` so a restart never resets the
stock. Some quantities are deliberately low (djembe 4, kente 6, bogolan 8), so the
storefront's "Only N left" badge and the back-office low-stock alert have something to
show.

The file is compiled into the binary with `//go:embed schema.sql` (see `pgstore.go`). The
distroless runtime image has no files besides the binary, and doesn't need any.

### Step 3 — Configuration ([config.go](config.go))

`loadConfig(getenv)` reads `INVENTORY_DB_URL` (required), `KAFKA_BOOTSTRAP_SERVERS`
(default `localhost:9092`), `INTERNAL_API_TOKEN` and `RESERVATION_TTL` (default `15m`,
at least `1m`). It takes `getenv` as a parameter, so tests pass a fake environment instead
of setting real variables. The database URL carries the password, so it is never logged.

`waitFor` retries a step with a growing pause (0.5 s, doubling up to 5 s, 30 attempts). In
compose, Postgres may still be starting when inventory starts.

### Step 4 — The domain and the `Store` interface ([store.go](store.go))

```go
type Store interface {
    Ping(ctx) error
    ListStock(ctx) ([]Stock, error)
    GetStock(ctx, productID) (Stock, error)
    Restock(ctx, productID, quantity) (Stock, error)
    Reserve(ctx, orderID, items, expiresAt) (res Reservation, created bool, err error)
    ApplyOrderEvent(ctx, eventID, orderID, status) (applied bool, err error)
    ExpireDue(ctx, now) (int, error)
}
```

Everything else (the HTTP handlers, the Kafka consumer, the expiry job) depends on this
interface, not on Postgres. The tests give them an in-memory fake instead
([fake_store_test.go](fake_store_test.go)).

`normalizeItems` validates a reservation's lines (1–50 lines, quantity 1–100, UUID
product ids) and **merges duplicates**, so each product is locked and updated once.

### Step 5 — The Postgres store ([pgstore.go](pgstore.go), [pgx.go](pgx.go))

This is the heart of the service. `Reserve`, abridged:

```go
sort.Slice(sorted, ...by ProductID...)            // lock in id order: no deadlocks
InTx(func(tx) {
    INSERT INTO reservations (order_id, status, expires_at) VALUES ($1,'HELD',$2)
        ON CONFLICT (order_id) DO NOTHING
    if 0 rows → this order already has a reservation: return it (created=false)
    for each item:
        UPDATE stock SET available = available - $2, reserved = reserved + $2
         WHERE product_id = $1 AND available >= $2      // the conditional update
        if 0 rows → return errShort{productID}          // rolls EVERYTHING back
        INSERT INTO reservation_items ...
})
```

`settle` moves a `HELD` reservation to its final state, again with a condition
(`WHERE status = 'HELD'`), so a late or duplicate event cannot settle it twice.
`ApplyOrderEvent` inserts the event id first (`ON CONFLICT DO NOTHING`); 0 rows means a
duplicate, so nothing else runs. `ExpireDue` takes at most 100 due reservations per pass
and expires each in its own transaction.

**Why there is a `DB` interface between the store and pgx.** The plan was to test the SQL
with `pgxmock`, but pgxmock does not support pgx 5.12+. Pinning an old driver just to keep
a test helper was not acceptable (old drivers fail the SCA gate), so the store is written
against a small `DB` interface (`Exec`, `QueryRow`, `QueryEach`, `InTx`, `Ping`).
`pgx.go` adapts a real pgx pool to it in about 70 lines of forwarding code, and the tests
use a scripted fake [84f6ea3].

### Step 6 — The HTTP API ([handlers.go](handlers.go), [main.go](main.go))

| Endpoint | Answers |
|---|---|
| `GET /stock`, `GET /stock/{productId}` | `{productId, available, reserved}`; a malformed id is a `404` |
| `POST /reservations` | `201` created · `200` same order again · `409 {"error":"insufficient stock","productId":…}` · `400` invalid |
| `POST /stock/{productId}/restock` | `{quantity: 1..10000}`, admin only (`X-Admin-Token`, compared with `subtle.ConstantTimeCompare`) |
| `GET /health` / `GET /ready` | Liveness / database ping (`503 DATABASE_DOWN`) |

Input handling in `decode`: `http.MaxBytesReader` (10 KB cap) and
`DisallowUnknownFields`, so a typo in a field name is a `400` instead of being silently
ignored. Every response gets the security headers ZAP checks for (`withSecurityHeaders`).

`main.go` wires everything up, and is hardened where gosec looks:

```go
// gosec G112/G114: no bare http.ListenAndServe — explicit timeouts
&http.Server{ReadHeaderTimeout: 5s, ReadTimeout: 10s, WriteTimeout: 10s, IdleTimeout: 60s, MaxHeaderBytes: 1<<16}
```

- `signal.NotifyContext(SIGINT, SIGTERM)` plus `srv.Shutdown`: a graceful stop during a
  rolling update.
- `-healthcheck` flag: the binary probes its own `/health` (distroless has no curl). The
  URL is a loopback address built from a validated integer port, which is why the
  `#nosec G704` comments carry a reason.

### Step 7 — The Kafka consumer and the expiry job ([events.go](events.go))

```go
var eventStatus = map[string]string{"OrderPaid": "COMMITTED", "OrderCancelled": "RELEASED"}
```

`HandleOrderEvent` returns an outcome: `applied`, `duplicate`, `ignored` (for example
`OrderPlaced`) or `invalid`. An error means "the database failed, try again later".

`RunConsumer` uses `FetchMessage` + `CommitMessages` (not auto-commit):

```mermaid
sequenceDiagram
  participant K as Kafka
  participant C as RunConsumer
  participant S as Store (Postgres)
  loop until shutdown
    C->>K: FetchMessage
    loop until handled
      C->>S: ApplyOrderEvent (one transaction)
      alt database error
        C->>C: wait 2 s, retry the SAME message
      end
    end
    C->>K: CommitMessages (only now)
  end
```

A crash between handling and committing replays the message, and the dedup table makes
that safe. An invalid message is logged and committed, so it cannot block the partition
forever.

`RunExpiry` calls `ExpireDue` every 30 seconds. `main.go` starts both as goroutines that
stop when the shutdown context is cancelled.

### Step 8 — Tests

| File | What it covers |
|---|---|
| [handlers_test.go](handlers_test.go) | Every endpoint on the fake store: 201/200/409/400/403/404, the admin token, an 11 KB body refused, security headers, `PORT` parsing, server timeouts. `TestConcurrentReservationsNeverOversell` fires 20 parallel checkouts at a djembe with 4 in stock: exactly 4 win |
| [events_test.go](events_test.go) | `OrderPaid` commits once, `OrderCancelled` releases, other and invalid events, the consumer's commit-after-handling and retry, the expiry job, `loadConfig` and `waitFor` |
| [pgstore_test.go](pgstore_test.go) + [script_db_test.go](script_db_test.go) | The **exact SQL** `PgStore` sends, in order, including `BEGIN`/`COMMIT`/`ROLLBACK`: items locked in id order, a short item rolls everything back, the same order twice is idempotent, a duplicate event changes nothing. `scriptDB` works like a mock: each expected call is a regular expression plus its answer, and leftover expectations fail the test |
| [fake_store_test.go](fake_store_test.go) | The in-memory `Store` the handler and consumer tests use |

`-race` is always on: the consumer and the expiry job run in goroutines.

```bash
cd services/inventory
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e GOCACHE=/tmp/gc -e GOPATH=/tmp/gp \
  -v "$PWD":/src -w /src santonix/ci-golang:local go test -race -cover ./...
# ok  example.com/inventory  coverage: 78.4% of statements   (2026-12-15, after the Kubernetes topic-wait fix in main.go)
```

The 78.4% counts every statement, including `main.go` and the pgx adapter. Those two are
process wiring that only the compose end-to-end test runs, and Sonar leaves `main.go` out
(`sonar.coverage.exclusions` in [sonar-project.properties](sonar-project.properties)).

### Step 9 — The container image ([Dockerfile](Dockerfile))

```dockerfile
FROM golang:1.26-bookworm AS build
COPY go.mod go.sum ./
RUN go mod download && go mod verify             # module hashes checked against go.sum
COPY *.go schema.sql ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/server .

FROM gcr.io/distroless/static-debian12:nonroot   # no shell, no package manager
COPY --from=build /out/server /app/server
USER 10001:10001
HEALTHCHECK CMD ["/app/server", "-healthcheck"]
```

- `CGO_ENABLED=0` produces a static binary, so it runs on `distroless/static`, an image with
  almost nothing in it for Trivy to find or an attacker to use.
- `-trimpath -ldflags="-s -w"`: no local paths and no debug symbols in the binary.
- `.dockerignore` keeps tests, reports and caches out of the build context.

There is no `apt-get upgrade` here (unlike Java, .NET and Python): distroless has no
package manager, and nothing in it to patch.

### Step 10 — Kubernetes manifest ([k8s/deployment.yaml](k8s/deployment.yaml))

The same pattern as every service: a Deployment `inventory` with a container named `app`
(the pipeline's `kubectl set image` target), a ClusterIP Service on port 80 → 8080, and a
default-deny NetworkPolicy (HTTP in on 8080, DNS out). Non-root UID 10001, read-only root
filesystem, all capabilities dropped, seccomp `RuntimeDefault`, no service-account token.
Go is small and quick to start: 64 Mi requested, a 250m / 128 Mi limit, and probes after
3 s / 10 s. The ephemeral-storage request and limit came from a Sonar finding [fa21254].

### Step 11 — Wiring it into the shop ([../compose.yaml](../compose.yaml))

```yaml
inventory:
  <<: *hardening
  build: ./inventory
  environment:
    INVENTORY_DB_URL: postgres://inventory:${INVENTORY_DB_PASSWORD:?…}@postgres:5432/inventory?sslmode=disable
    KAFKA_BOOTSTRAP_SERVERS: kafka:9092
    INTERNAL_API_TOKEN: ${INTERNAL_API_TOKEN:?…}
  networks: [services, data]
  depends_on:
    postgres:   {condition: service_healthy}
    kafka-init: {condition: service_completed_successfully}
  cpus: 0.25
  mem_limit: 128m
```

`sslmode=disable` is acceptable here only because the `data` network is internal, with no
route out. Encrypting service-to-service traffic (mTLS) is a later roadmap phase.

### Step 12 — The pipeline ([Jenkinsfile](Jenkinsfile))

The shared 17 stages. What is specific to Go:

| Stage | Command | Notes |
|---|---|---|
| Build image | `santonix/ci-golang:local` | `golang:1.26-bookworm` with pinned gotestsum, gosec and govulncheck baked in (`agents/build/golang`), instead of `go install @latest` on every run [061c339] |
| 4 Build | `go mod download && go mod verify && go vet ./... && go build ./...` | `GOPATH`/`GOCACHE` in the workspace, because the container runs as the Jenkins UID |
| 5 Tests | `gotestsum --junitfile reports/go-test.xml -- -race -coverprofile=coverage.out ./...` | JUnit XML for Jenkins, `coverage.out` for Sonar |
| 6 SAST | Semgrep `p/golang` ∥ **gosec** (SARIF) ∥ SonarQube (scanner CLI container) | |
| 8 SCA | **govulncheck** ∥ Trivy FS | govulncheck reports only vulnerabilities your code can actually reach |

---

## Part 3 — Check it yourself

The runtime image has no shell, so `docker compose exec inventory sh` will not work. That
is on purpose. Ask it through the gateway container instead:

```bash
cd services
q() { docker compose exec -T gateway node -e "fetch('http://inventory:8080$1').then(r=>r.text()).then(console.log)"; }
q /ready
q /stock/a0000000-0000-4000-8000-000000000016        # the djembe: {"available":4,...}
```

Watch a reservation's life in the database while you buy on http://localhost:8084:

```bash
docker compose exec postgres psql -U postgres -d inventory \
  -c 'select order_id, status, expires_at from reservations order by created_at desc limit 5'
docker compose exec postgres psql -U postgres -d inventory \
  -c 'select product_id, available, reserved from stock where available < 10'
```

Pay with "Declined" and the reservation ends `RELEASED`, with the stock back. Pay with
"Approved" and it ends `COMMITTED`.

Trip a gate on purpose (throwaway branch): replace `newServer(...)` in `main.go` with a
bare `http.ListenAndServe(":8080", nil)` and gosec fails the SAST stage.

## File map

| File | Created in step |
|---|---|
| `go.mod`, `go.sum` | 1 |
| `schema.sql` | 2 |
| `config.go` | 3 |
| `store.go` | 4 |
| `pgstore.go`, `pgx.go` | 5 |
| `handlers.go`, `main.go` | 6 |
| `events.go` | 7 |
| `*_test.go` | 8 |
| `Dockerfile`, `.dockerignore` | 9 |
| `k8s/deployment.yaml` | 10 |
| `../compose.yaml` (service `inventory`) | 11 |
| `Jenkinsfile`, `sonar-project.properties` | 12 |
