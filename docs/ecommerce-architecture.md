# E-commerce microservices: architecture

The five services in `services/` (once sample APIs) form one small shop: **Afro Market**, a demo shop for
African products (spices, pantry, coffee and tea, beauty, textiles, crafts) with a storefront
for shoppers and a back-office for the market team. Each service keeps its stack and its
17-stage DevSecOps pipeline; its folder, Jenkins job, SonarQube project and Kubernetes
Deployment are named after what it does, not after its framework.

Last update: 2026-12-14 (all five services built; see section 6).

---

## 1. Concepts first

| Building block | What it is for | Used here for |
|---|---|---|
| **REST (synchronous)** | A caller needs an answer *now* to continue | Prices from catalog, stock reservation in inventory |
| **RabbitMQ (commands, work queues)** | "Please do this job, exactly one worker takes it". Messages are acknowledged, retried and sent to a dead-letter queue when they keep failing | Orders asks payments to charge a payment; payments replies with the result |
| **Kafka (events, a log of facts)** | "This happened". Kept for days, replayable, and every interested service reads it with its own consumer group | `orders.events`: OrderPlaced / OrderPaid / OrderCancelled, read by inventory and catalog |
| **Redis (fast, short-lived data)** | Data that may expire or be rebuilt | Sessions, shopping carts, cached catalog responses, rate limiting at the gateway |
| **PostgreSQL (source of truth)** | Durable data with transactions | One database per service: no service reads another service's tables |

Two rules follow from this:

1. **Database per service.** A service changes another service's data only through its
   API or its messages, never through SQL.
2. **Commands go to RabbitMQ, facts go to Kafka.** A command has one handler and can fail
   ("charge this card"). An event has any number of readers and is already true
   ("order 42 was paid").

---

## 2. The services

| Folder (was) | Service | Stack | Owns | Talks to |
|---|---|---|---|---|
| `gateway/` (`nodejs/`) | **gateway** | Node 24, Express 5 | Shopper accounts (`gateway` DB), sessions and carts (Redis), the storefront and back-office UI | catalog, inventory, orders (REST); Redis; Postgres |
| `catalog/` (`java-springboot/`) | **catalog** | Java 21, Spring Boot | Products, prices, sold counts (`catalog` DB) | Postgres; consumes Kafka `orders.events` |
| `inventory/` (`golang/`) | **inventory** | Go | Stock and reservations (`inventory` DB) | Postgres; consumes Kafka `orders.events` |
| `orders/` (`dotnet/`) | **orders** | .NET 10 | Orders, outbox (`orders` DB) | catalog, inventory (REST); RabbitMQ; produces Kafka `orders.events` |
| `payments/` (`python/`) | **payments** | Python 3.13, Flask | Payments (`payments` DB) | Postgres; RabbitMQ (consumes requests, publishes results). Two processes from one image: the read-only API and the RabbitMQ worker (`payments-worker` in compose) |

Only the **gateway** is published to the outside: on `127.0.0.1` and, optionally, on the
internet through a Cloudflare Tunnel (`cloudflared`, outbound-only). The other four are
reachable only on the internal network (compose) or through NetworkPolicies (Kubernetes).

```mermaid
flowchart LR
  U[Browser] -->|HTTPS| CF[Cloudflare Tunnel<br/>optional]
  CF --> GW[gateway<br/>Node]
  GW -->|sessions, carts,<br/>cache, rate limit| R[(Redis)]
  GW --- DB0[(gateway DB<br/>accounts)]
  GW -->|GET products| CAT[catalog<br/>Java]
  GW -->|POST orders| ORD[orders<br/>.NET]
  GW -->|stock, restock| INV
  ORD -->|prices| CAT
  ORD -->|reserve stock| INV[inventory<br/>Go]
  ORD -->|payment.request| MQ{{RabbitMQ}}
  MQ -->|payment.request| PAY[payments<br/>Python]
  PAY -->|payment.result| MQ
  MQ -->|payment.result| ORD
  ORD -->|orders.events| K[[Kafka]]
  K -->|commit / release| INV
  K -->|sold counts| CAT
  CAT --- DB1[(catalog DB)]
  INV --- DB2[(inventory DB)]
  ORD --- DB3[(orders DB)]
  PAY --- DB4[(payments DB)]
```

---

## 3. Checkout, step by step

```mermaid
sequenceDiagram
  participant B as Browser
  participant G as gateway
  participant O as orders
  participant C as catalog
  participant I as inventory
  participant Q as RabbitMQ
  participant P as payments
  participant K as Kafka
  B->>G: POST /api/checkout (cart in Redis, paymentToken)
  G->>O: POST /orders (Idempotency-Key)
  O->>C: GET /products?ids=… (current prices)
  O->>I: POST /reservations {orderId, items}
  I-->>O: 201 reserved (expires in 15 min)
  O->>O: save order PENDING_PAYMENT + outbox rows (one transaction)
  O-->>G: 202 {orderId, status: PENDING_PAYMENT}
  O->>Q: payment.request (outbox relay)
  O->>K: OrderPlaced (outbox relay)
  Q->>P: payment.request
  P->>P: charge (idempotent on orderId)
  P->>Q: payment.result {APPROVED | DECLINED}
  Q->>O: payment.result
  O->>O: order PAID or CANCELLED + outbox row
  O->>K: OrderPaid / OrderCancelled
  K->>I: OrderPaid → commit reservation, OrderCancelled → release it
  K->>C: OrderPaid → soldCount += qty
  B->>G: GET /api/orders/{id} (polls until PAID / CANCELLED)
```

What can go wrong, and what happens then:

| Failure | Result |
|---|---|
| A product does not exist | orders answers `409 unknown product`; nothing is reserved. Prices are always read from catalog at checkout, never trusted from the browser |
| The same `Idempotency-Key` comes back with another basket | orders answers `409`; a retry with the same request gets the first order |
| Not enough stock | inventory answers `409`; orders answers `409`; nothing is saved |
| Payment declined | order `CANCELLED`, `OrderCancelled` releases the stock |
| payments is down | the request waits in RabbitMQ; checkout still answers `202` and the order stays `PENDING_PAYMENT` |
| The payment never comes back | orders cancels orders that stay `PENDING_PAYMENT` for 10 minutes (`OrderCancelled` releases the stock); as a safety net, inventory expires reservations after 15 minutes |
| The same message is delivered twice | every consumer is idempotent (unique `orderId` / `eventId`) |
| orders crashes after saving, before publishing | the **outbox** row is still there; the relay publishes it on restart |

---

## 4. Contracts

### REST

Money is always an integer number of **cents** with a currency (`EUR`), never a float.

| Service | Method and path | Notes |
|---|---|---|
| gateway | `GET /api/session` | Creates the session; returns the CSRF token every `POST`/`PUT`/`DELETE` must send as `X-CSRF-Token` |
| gateway | `GET /api/categories`, `GET /api/products` | Proxies catalog, cached 30 s in Redis, with the stock (cached 5 s) merged in |
| gateway | `GET/PUT/DELETE /api/cart`, `PUT /api/cart/items/{productId}` | Cart in Redis, key `cart:{sessionId}`, 7-day TTL. The session cookie is `HttpOnly`, `SameSite=Strict` and `Secure` behind TLS |
| gateway | `POST /api/checkout` | Body `{"paymentToken":"tok_ok","shipping":{"name","city","country"}}` + `Idempotency-Key` → `202` order. A retry with the same key gets the same order |
| gateway | `GET /api/orders`, `GET /api/orders/{id}` | Only the shopper's own orders. Orders stores `customerRef`, a SHA-256 of the account id (signed in) or of a random per-browser shopper id (guest), never the cookie itself |
| gateway | `POST /api/auth/signup`, `/signin`, `/signout` | Shopper accounts (scrypt password hashes); the session id is rotated each time |
| gateway | `POST /api/admin/login`, `GET /api/admin/dashboard`, `POST /api/admin/restock` | Back-office, password `ADMIN_PASSWORD`; the session id is rotated at login |
| catalog | `GET /products`, `GET /products/{id}`, `GET /products?ids=a,b`, `?category=`, `?sort=bestsellers`, `GET /categories` | |
| catalog | `POST /products`, `PUT /products/{id}` | Admin only, guarded by an internal token |
| inventory | `GET /stock`, `GET /stock/{productId}` | `{productId, available, reserved}` |
| inventory | `POST /stock/{productId}/restock` | `{quantity}`, admin only (internal token) |
| inventory | `POST /reservations` | `{orderId, items:[{productId, quantity}]}` → `201`, or `409` if any item is short. All or nothing; idempotent on `orderId` |
| orders | `POST /orders` | `{customerRef, items:[{productId, quantity}], paymentToken, shipping:{name, city, country}}` + `Idempotency-Key` header → `202` |
| orders | `GET /orders/{id}`, `GET /orders?customerRef=…`, `GET /orders?limit=n` | |
| orders | `GET /orders/stats` | Back-office figures: orders by state, paid revenue, average basket, orders today, last 7 days |
| payments | `GET /payments/{orderId}` | Read-only; charges happen only through RabbitMQ |

Every service keeps `GET /health` (liveness) and adds `GET /ready` (readiness: its database
and brokers are reachable).

### RabbitMQ

| Exchange (type) | Routing key | Queue | Producer → consumer |
|---|---|---|---|
| `payments` (direct) | `payment.request` | `payments.requests` | orders → payments |
| `payments` (direct) | `payment.result` | `orders.payment-results` | payments → orders |
| `payments.dlx` (fanout) | n/a | `payments.dead-letter` | invalid messages at once; others after 5 failed deliveries |

Queues are durable quorum queues (`x-delivery-limit: 5`), messages are persistent, consumers acknowledge manually and only after
their database transaction commits. Each consumer declares the topology it needs at start-up.

```json
// payment.request
{ "messageId": "uuid", "orderId": "uuid", "amountCents": 4599, "currency": "EUR",
  "paymentToken": "tok_ok" }
// payment.result
{ "messageId": "uuid", "orderId": "uuid", "paymentId": "uuid",
  "status": "APPROVED", "reason": null }
```

**Payment tokens, not card numbers.** payments is a fake provider: `tok_ok` is approved,
`tok_declined` and `tok_insufficient_funds` are declined, anything else is rejected. No card
number ever enters the system, so the shop never handles card data (no PCI scope).

### Kafka

| Topic | Key | Partitions | Producer | Consumer groups |
|---|---|---|---|---|
| `orders.events` | `orderId` | 3 | orders | `inventory`, `catalog` |

Keying by `orderId` keeps the events of one order in order on one partition.

```json
{ "eventId": "uuid", "type": "OrderPaid", "occurredAt": "2026-12-10T10:00:00Z",
  "orderId": "uuid", "items": [{ "productId": "uuid", "quantity": 2 }] }
```

Types: `OrderPlaced`, `OrderPaid`, `OrderCancelled`. Consumers ignore types they don't know,
so new event types can be added without breaking them.

### Order states

```mermaid
stateDiagram-v2
  [*] --> PENDING_PAYMENT: reserved + saved
  PENDING_PAYMENT --> PAID: payment APPROVED
  PENDING_PAYMENT --> CANCELLED: payment DECLINED / timeout
  PAID --> [*]
  CANCELLED --> [*]
```

---

## 5. Security baseline for the shop

Everything in [roadmap.md, section 2](roadmap.md#2-security-baseline-already-in-place-keep-it-intact)
still applies: the five pipelines keep all their gates. On top of that:

| Control | How |
|---|---|
| No secrets in the repo | Passwords come from `services/.env` (git-ignored, see `.env.example`) in compose, and from Secrets in Kubernetes. Compose refuses to start when one is missing |
| Least privilege in the database | One Postgres role per service. It owns its own database and cannot connect to the others |
| Network segmentation | Compose: databases and brokers sit on an `internal` network with no route out, and only the gateway and the RabbitMQ UI are published, on `127.0.0.1`. The optional `cloudflared` shares a network (`shop-edge`) with the gateway only. Kubernetes: NetworkPolicies allow only the arrows in the diagram above |
| Shopper accounts | scrypt password hashes with a random salt; the same answer and timing for an unknown email and a wrong password; the session id rotates at sign-in, sign-up and back-office login; signing out clears the session |
| Sessions | Cookie `HttpOnly`, `SameSite=Strict`, `Secure` over HTTPS; a CSRF token header on every change; strict Content-Security-Policy |
| Input validation | Every REST body and every message is validated; invalid messages go to the dead-letter queue instead of being retried forever |
| Idempotency | `Idempotency-Key` on checkout, unique `orderId` per reservation and payment, `eventId` deduplication for Kafka |
| No card data | Payment tokens only (see above) |
| Abuse limits | Rate limiting in the gateway (Redis), per visitor even behind the tunnel (`X-Forwarded-For` trusted only from private addresses); 10 KB body cap in every service |

Known gaps, to be closed later: service-to-service calls are not authenticated yet (planned with
mTLS in phase 8), RabbitMQ uses one application user instead of one per service, and Kafka
runs without TLS/SASL on the internal network.

---

## 6. How it was built

The plan was six steps, one branch each. On 2026-12-14 the user chose to build steps 2–6 together
on **`feature/afro-market`** (cut from `feature/ecommerce-architecture`), working end to end in
compose first, then with all five pipelines green before the pull request.

| Step | Content | State |
|---|---|---|
| 1 | This document; Postgres, Redis, RabbitMQ and Kafka in `services/compose.yaml` | done (`feature/ecommerce-architecture`) |
| 2 | catalog (Java): Postgres + Flyway, 18 seeded products, Kafka consumer | done |
| 3 | inventory (Go): reservations, expiry, restock, Kafka consumer; never oversells | done |
| 4 | payments (Python): RabbitMQ worker, fake provider, charges once per order | done |
| 5 | orders (.NET): checkout, outbox, RabbitMQ + Kafka, payment timeout, stats | done |
| 6 | gateway (Node): sessions, basket, cache, rate limits, storefront and back-office UI; `scripts/ecommerce-e2e.sh` | done |
| + | Shopper sign-up / sign-in (gateway DB); optional Cloudflare Tunnel (`afro-shop.bonnyzone.site`) | done |

Testing approach: the pipelines run **unit tests** with fakes in place of Postgres and the
brokers (H2 for Java, SQLite for Python and .NET, a scripted fake DB for Go, in-memory Redis
for Node), so they still need nothing but the build image. The full flow is checked by
`scripts/ecommerce-e2e.sh` against `docker compose` (17 checks), locally or through the
public address. All five pipelines were green on build #3 of `feature/afro-market` (PR #11).
