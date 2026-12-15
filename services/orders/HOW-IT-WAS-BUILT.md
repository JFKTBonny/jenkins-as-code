# How the orders service was built, step by step

> **What this file is.** A build log for `services/orders`: every step taken to create the
> service, in order, with the reason for each one. It goes from the empty sample to the
> service running in the shop and passing its pipeline. Each step points at the file it
> produced. The problems found along the way and their fixes come from the git history
> (commit ids in brackets).
>
> For what the service *does* see [README.md](README.md). For the whole shop see
> [../README.md](../README.md) and [docs/ecommerce-architecture.md](../../docs/ecommerce-architecture.md).

| | |
|---|---|
| **Role in the shop** | Checkout, order states (`PENDING_PAYMENT` → `PAID` / `CANCELLED`), the outbox, back-office figures |
| **Stack** | .NET 10, ASP.NET Core minimal APIs, EF Core with Npgsql, RabbitMQ.Client 7, Confluent.Kafka |
| **Owns** | Postgres database `orders` (role `orders`): tables `orders`, `order_items`, `outbox` |
| **Calls** | catalog (`GET /products?ids=`) and inventory (`POST /reservations`) over HTTP |
| **Publishes** | RabbitMQ `payment.request`; Kafka `orders.events` (`OrderPlaced`, `OrderPaid`, `OrderCancelled`) |
| **Consumes** | RabbitMQ `orders.payment-results` (`payment.result`) |
| **Tests** | 30 xUnit tests: the real app on SQLite in memory, fakes for the services and brokers (verified 2026-12-15) |
| **Pipeline extras** | coverlet, JunitXml.TestLogger, `dotnet-sonarscanner`, `dotnet list package --vulnerable` |

Orders is the service that ties the others together, and the one with the most moving
parts.

---

## Part 1 — The ideas behind it

| Idea | What it means here |
|---|---|
| **The dual-write problem** | At checkout, orders must save the order **and** tell RabbitMQ (charge it) and Kafka (it was placed). If it saves and then crashes before publishing, the order is never paid. If it publishes and then the save fails, payments charges an order that does not exist. Two systems cannot be updated atomically. |
| **The transactional outbox** | The fix: do not publish during checkout. Write the order **and the messages to send** (rows in an `outbox` table) in **one database transaction**. Either all of it is saved, or none of it. A background **relay** then reads unsent outbox rows and publishes them. A broker outage can *delay* a message, never lose it or send one for a missing order. |
| **At least once** | The relay may publish a row, crash before marking it sent, and publish it again. So every consumer deduplicates: payments by `orderId`, inventory and catalog by `eventId`. |
| **Idempotency-Key** | A shopper double-clicks "Pay", or the network drops the answer and the browser retries. The gateway sends the same `Idempotency-Key` header both times; the key is unique in the `orders` table, so the retry returns the **first** order instead of a second one. |
| **Conditional update** | `payment.result` sets the order `PAID` with `UPDATE … WHERE status = 'PENDING_PAYMENT'`. A duplicate result, or a late one after the timeout, matches no row and changes nothing. |
| **Timeouts as a backstop** | If a payment answer never comes, a sweeper cancels the order after **10 minutes**. That runs before inventory's **15-minute** reservation expiry, so the stock comes back through a proper `OrderCancelled` event. |

```mermaid
sequenceDiagram
  participant G as gateway
  participant O as orders
  participant C as catalog
  participant I as inventory
  participant DB as Postgres (orders)
  participant R as OutboxRelay
  G->>O: POST /orders + Idempotency-Key
  O->>C: GET /products?ids=… (current prices)
  O->>I: POST /reservations (hold the stock)
  O->>DB: ONE transaction: order + items + outbox(payment.request) + outbox(OrderPlaced)
  O-->>G: 202 PENDING_PAYMENT
  loop every 500 ms
    R->>DB: unsent outbox rows, oldest first
    R->>R: publish (RabbitMQ confirm / Kafka acks=all)
    R->>DB: mark sent
  end
```

---

## Part 2 — The build, step by step

### Step 0 — Where it started: a sample "Tasks" API (2026-12-08)

The service began as `services/dotnet`, one of five sample REST APIs written to exercise
the DevSecOps pipeline [e718d64]. While it was being verified, a `--` inside an XML comment
was found to stop the test project from loading, and was removed. It was renamed
`dotnet → orders` on 2026-12-10 [22485c2], and on 2026-12-14 the Tasks code was replaced
by the order service [a5706ab]. The project is still called `DotnetApp`, and the image
runs `DotnetApp.dll`.

### Step 1 — Solution and projects ([DotnetApp.slnx](DotnetApp.slnx), [DotnetApp.csproj](src/DotnetApp/DotnetApp.csproj))

`DotnetApp.slnx` (the new XML solution format) holds two projects: `src/DotnetApp` and
`tests/DotnetApp.Tests`.

```xml
<Project Sdk="Microsoft.NET.Sdk.Web">
  <TargetFramework>net10.0</TargetFramework>
  <Nullable>enable</Nullable>
  <InvariantGlobalization>true</InvariantGlobalization>   <!-- no ICU needed in the image -->
  <AnalysisLevel>latest-recommended</AnalysisLevel>       <!-- Roslyn analyzers on every build -->
  <PackageReference Include="Npgsql.EntityFrameworkCore.PostgreSQL" Version="10.0.4" />
  <PackageReference Include="RabbitMQ.Client" Version="7.3.0" />
  <PackageReference Include="Confluent.Kafka" Version="2.16.0" />
  <InternalsVisibleTo Include="DotnetApp.Tests" />
```

The code builds with **0 warnings**. SonarQube imports the Roslyn analyzer warnings, so
each warning would become a Sonar issue and could fail the quality gate [a5706ab].

### Step 2 — The data model ([OrdersDb.cs](src/DotnetApp/OrdersDb.cs))

Three EF Core entities:

| Entity → table | Notable columns |
|---|---|
| `Order` → `orders` | `Id`, `CustomerRef` (a hash from the gateway, never the cookie), `IdempotencyKey` (**unique index**), `Status`, `TotalCents` (`long`), shipping name/city/country, `PaymentReason` |
| `OrderItem` → `order_items` | the product's name, emoji and **unit price copied at checkout**, so an order keeps the price paid even if catalog changes it later |
| `OutboxMessage` → `outbox` | `Destination` (`rabbitmq`/`kafka`), `Topic`, `Key`, `Payload` (JSON), `CreatedAt`, `SentAt` (null = not sent yet), `Attempts` |

Indexes: `IdempotencyKey` (unique), `CustomerRef` ("my orders"), `(Status, CreatedAt)` (the
sweeper and the stats), and `(SentAt, CreatedAt)` (the relay's "unsent, oldest first").
Every text column has a maximum length that matches the validation.

The wire formats are records in [Contracts.cs](src/DotnetApp/Contracts.cs):
`CheckoutRequest`, `OrderDto`, `PaymentRequestMessage`, `PaymentResultMessage` and
`OrderEvent`. They are serialized camelCase (`JsonSerializerDefaults.Web`), like every
other service.

### Step 3 — Wiring and start-up ([Program.cs](src/DotnetApp/Program.cs), [Startup.cs](src/DotnetApp/Startup.cs))

`Program.cs`:

- `--healthcheck` → [HealthProbe.cs](src/DotnetApp/HealthProbe.cs) probes
  `http://127.0.0.1:<port>/health` and exits 0 or 1 (the runtime image has no curl).
- Kestrel listens on `PORT` (validated 1–65535), with no `Server` header and a 10 KB body
  limit.
- `UseExceptionHandler` + `AddProblemDetails`: errors become standard JSON problem
  responses, never stack traces.
- A small middleware adds the security headers ZAP checks for.

`Startup.AddShop` registers everything:

```csharp
services.AddSingleton<IDatabaseConfigurer, NpgsqlConfigurer>();   // tests swap in SQLite
services.AddHttpClient<ICatalogClient, CatalogClient>(c => { c.BaseAddress = ServiceUrl(config, "Services:Catalog"); c.Timeout = 5s; });
services.AddHttpClient<IInventoryClient, InventoryClient>(...);
services.AddSingleton<IMessageBus, BrokerBus>();
if (config.GetValue("Messaging:Enabled", true)) {     // tests set false and drive these by hand
    services.AddHostedService<OutboxRelay>(); AddHostedService<PendingOrderSweeper>(); AddHostedService<PaymentResultsConsumer>();
}
```

`ServiceUrl` **throws if the address is missing**. There is no `http://localhost` default:
Sonar flags hard-coded `http://` URLs (S5332), and a silent wrong default is worse than a
clear start-up error [a5706ab].

`EnsureDatabaseAsync` creates the schema with `EnsureCreated`, retrying every 2 s up to 30
times while Postgres starts. EF migrations are a later step, listed in "Known gaps".

### Step 4 — Clients for catalog and inventory ([Clients.cs](src/DotnetApp/Clients.cs))

- `CatalogClient.GetProductsAsync(ids)` → `GET products?ids=a,b,c` (escaped).
- `InventoryClient.ReserveAsync(orderId, items)` → `POST reservations`. A `409` becomes
  `OutOfStock` with the short product's id; any other error, or a network failure, throws
  `DependencyException`.

Both sit behind interfaces (`ICatalogClient`, `IInventoryClient`), so tests use fakes.

### Step 5 — Checkout ([CheckoutService.cs](src/DotnetApp/CheckoutService.cs), [OrderEndpoints.cs](src/DotnetApp/OrderEndpoints.cs))

`PlaceAsync`, in order:

1. **Validate**: the key matches `^[A-Za-z0-9_-]{8,64}$`, a `customerRef`, 1–20 lines,
   quantity 1–10, a payment token, and shipping fields. All the errors are returned at
   once.
2. **Same key again?** Return the existing order. If the key belongs to *another*
   customer, answer `409 KeyReused`.
3. **Merge duplicate lines** (the same product twice becomes one line).
4. **Prices from catalog.** An unknown product is a `409`. Prices are never taken from the
   request, so a shopper cannot set their own price.
5. **Hold the stock in inventory.** Short → `409` with the product id.
6. **One transaction**: the order, its items, an outbox row `payment.request` and an outbox
   row `OrderPlaced`.
7. If the save hits the unique index (two requests with the same key raced), answer with
   the winner's order. The loser's reservation is never paid and expires on its own.
8. Catalog or inventory down → `503`, "try again".

`OrderEndpoints.Map` exposes:

| Endpoint | Answer |
|---|---|
| `POST /orders` | `202 Accepted` + `Location` · `400` with details · `409` unknown product / out of stock / key reused · `503` |
| `GET /orders/{id}` | the order, or `404` |
| `GET /orders?customerRef=…` / `GET /orders?limit=20` | "my orders" (gateway) / the latest orders (back-office), limit clamped to 1–100 |
| `GET /orders/stats` | total orders, by status, revenue, average basket, orders today, revenue for the last 7 days |
| `GET /health`, `GET /ready` | liveness; `CanConnectAsync` to the database |

The stats sums run in memory on purpose: SQLite (used by the tests) cannot `SUM` a `long`
through EF, and the shop is small.

### Step 6 — The outbox relay ([OutboxRelay.cs](src/DotnetApp/OutboxRelay.cs), [Messaging.cs](src/DotnetApp/Messaging.cs))

`OutboxRelay` is a `BackgroundService` that runs every 500 ms:

```csharp
pending = outbox.Where(m => m.SentAt == null).OrderBy(m => m.CreatedAt).Take(50)
foreach (message in pending) {
    try { await bus.PublishAsync(message); }
    catch { message.Attempts++; save; break; }   // keep the ORDER: stop, retry this one next pass
    message.SentAt = now; save;
}
```

Stopping at the first failure keeps messages in order: `OrderPaid` can never overtake the
`OrderPlaced` of the same order.

`BrokerBus` (in `Messaging.cs`) does the actual sending, with the strongest delivery
guarantees each broker offers:

| Broker | Settings | Meaning |
|---|---|---|
| Kafka | `Acks = All`, `EnableIdempotence = true`, key = order id | Written to every replica before success; retries never duplicate inside Kafka; one order's events always land on the same partition, in order |
| RabbitMQ | channel with **publisher confirms**, `mandatory: true`, persistent messages | `BasicPublishAsync` throws unless the broker stored **and routed** the message |

`RabbitTopology.DeclareAsync` declares the same exchanges and quorum queues as the
payments worker (`payments`, `payments.dlx`, `payments.dead-letter`, `payments.requests`,
`orders.payment-results`, `x-delivery-limit: 5`). Both sides declare, so start-up order
does not matter.

### Step 7 — Settling an order ([PaymentResultHandler.cs](src/DotnetApp/PaymentResultHandler.cs))

`PaymentResultsConsumer` (in `Messaging.cs`) consumes `orders.payment-results` with
manual acks, `prefetch 10`, and reconnects after 3 s if RabbitMQ goes away:

| Outcome of `HandleAsync` | Action |
|---|---|
| Applied / already settled / unknown order | `ack` |
| Invalid (bad JSON, no order id, unknown status) | `reject` → dead-letter queue |
| Exception (database down…) | `nack` + requeue; the quorum queue dead-letters it after 5 tries |

`SettleAsync`, one transaction:

```csharp
changed = orders.Where(o => o.Id == id && o.Status == "PENDING_PAYMENT")
                .ExecuteUpdateAsync(status, reason, updatedAt)      // conditional update
if (changed == 0) return exists ? AlreadySettled : UnknownOrder;
outbox.Add(Event(status == PAID ? "OrderPaid" : "OrderCancelled", order))
commit
```

`PendingOrderSweeper` runs every 30 s, finds orders still pending after 10 minutes, and
settles them through the **same** `SettleAsync` with reason `payment_timeout`. A late
`payment.result` and the timeout can therefore never both settle an order.

### Step 8 — Tests ([tests/DotnetApp.Tests/](tests/DotnetApp.Tests/))

[ShopFactory.cs](tests/DotnetApp.Tests/ShopFactory.cs) is a `WebApplicationFactory<Program>`:
it hosts **the real app**, then swaps four things:

- SQLite in memory instead of Postgres (the connection is kept open, so the database lives
  as long as the test);
- `FakeCatalog`, `FakeInventory` and `FakeBus` in place of the services and brokers;
- a `MutableClock` (`TimeProvider`), so a test can jump 11 minutes ahead and watch the
  sweeper work;
- `Messaging:Enabled=false`, so the background services do not start on their own.

| File | What it proves |
|---|---|
| `CheckoutTests` | current prices and both outbox rows, same key → same order, invalid orders, unknown product / no stock → 409, a dependency down → 503, listing and stats |
| `BackgroundTests` | the relay publishes in order and marks rows sent, a broker failure stops the pass and retries, the sweeper cancels unpaid orders |
| `PaymentResultTests` | approved pays once, declined cancels and queues `OrderCancelled`, invalid results rejected, unknown orders change nothing |
| `MessagingTests` | the topology matches the payments worker, ack/reject/requeue, retrying while RabbitMQ is down, service URLs required, start-up retries |
| `ClientTests` | the catalog and inventory HTTP clients, and the health probe |

```bash
cd services/orders
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e DOTNET_CLI_HOME=/tmp -e DOTNET_NOLOGO=1 \
  -v "$PWD":/src -w /src mcr.microsoft.com/dotnet/sdk:10.0 dotnet test
# 2026-12-15: Passed! Failed: 0, Passed: 30
```

It leaves `bin/` and `obj/` folders behind; both are git-ignored.

### Step 9 — The container image ([Dockerfile](Dockerfile))

```dockerfile
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
COPY src/DotnetApp/DotnetApp.csproj src/DotnetApp/
RUN dotnet restore src/DotnetApp/DotnetApp.csproj         # cached layer while only code changes
COPY src/ src/
RUN dotnet publish ... -c Release -o /out --no-restore

FROM mcr.microsoft.com/dotnet/aspnet:10.0                 # runtime only, no SDK
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
ENV PORT=8080 DOTNET_EnableDiagnostics=0                  # no diagnostic pipes in /tmp
USER 10001:10001
HEALTHCHECK CMD ["dotnet", "/app/DotnetApp.dll", "--healthcheck"]
```

The `apt-get upgrade` was added when build #12 failed the Trivy image gate on glibc
CVE-2026-136270 (HIGH): `aspnet:10.0` lagged behind Ubuntu's security updates. The
failure was reproduced locally first; the patched image passed with 0 HIGH/CRITICAL
[bbf516a]. Only `src/` is copied, so tests never reach the image.

### Step 10 — Kubernetes manifest ([k8s/deployment.yaml](k8s/deployment.yaml))

The shared pattern: a Deployment `orders` with a container named `app` (the pipeline's
`kubectl set image` target), a ClusterIP Service on port 80 → 8080, and a default-deny
NetworkPolicy. Non-root UID 10001, read-only root filesystem, all capabilities dropped,
seccomp `RuntimeDefault`, no service-account token. Resources are 128 Mi requested and a
500m / 256 Mi limit, with ephemeral storage [fa21254].

### Step 11 — Wiring it into the shop ([../compose.yaml](../compose.yaml))

ASP.NET Core reads nested configuration from environment variables with `__` as the
separator:

```yaml
orders:
  environment:
    ConnectionStrings__Orders: Host=postgres;Database=orders;Username=orders;Password=${ORDERS_DB_PASSWORD:?…}
    RabbitMQ__Url: amqp://${RABBITMQ_USER:?…}:${RABBITMQ_PASSWORD:?…}@rabbitmq:5672/shop
    Kafka__BootstrapServers: kafka:9092
    Services__Catalog: http://catalog:8080/
    Services__Inventory: http://inventory:8080/
  networks: [services, data]
  depends_on:
    postgres:   {condition: service_healthy}
    rabbitmq:   {condition: service_healthy}
    kafka-init: {condition: service_completed_successfully}
```

### Step 12 — The pipeline ([Jenkinsfile](Jenkinsfile))

The shared 17 stages. What is specific to .NET:

| Stage | Command | Notes |
|---|---|---|
| Build image | `santonix/ci-dotnet:local` | `dotnet/sdk:10.0` plus a pinned `dotnet-sonarscanner` (`agents/build/dotnet`), instead of `dotnet tool install` on every run [061c339] |
| 4 Build | `dotnet restore && dotnet build -c Release --no-restore` | `DOTNET_CLI_HOME` and `NUGET_PACKAGES` in the workspace (the container runs as the Jenkins UID) |
| 5 Tests | `dotnet test --logger junit --collect:"XPlat Code Coverage" … Format=opencover` | That's why the test project references `coverlet.collector` and `JunitXml.TestLogger` |
| 6 SAST | Semgrep `p/csharp` ∥ `dotnet-sonarscanner begin` → `dotnet build` → `end` | The .NET scanner wraps a build, so it sees the compiler's view of the code |
| 8 SCA | `dotnet list package --vulnerable --include-transitive` ∥ Trivy FS | Fails if the output contains "has the following vulnerable packages" |

---

## Part 3 — Check it yourself

```bash
cd services
docker compose logs -f orders              # "order … placed", "consuming orders.payment-results"
```

Buy something on http://localhost:8084, then look at the outbox, the heart of this service:

```bash
docker compose exec postgres psql -U postgres -d orders \
  -c 'select "Destination", "Topic", "SentAt" is not null as sent, "Attempts" from outbox order by "CreatedAt" desc limit 6'
docker compose exec postgres psql -U postgres -d orders \
  -c 'select "Status", count(*) from orders group by 1'
```

(EF Core keeps the C# property names as column names, so they need double quotes.)

Watch the events it published to Kafka:

```bash
docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 \
  --topic orders.events --from-beginning --max-messages 5
```

See the outbox survive an outage: `docker compose stop rabbitmq`, place an order (it is
accepted: `202`), check that its `payment.request` row shows `sent = f`, then
`docker compose start rabbitmq`. Within seconds the row is sent and the order is paid.

Trip a gate on purpose (throwaway branch): add the package `Newtonsoft.Json` version
`12.0.3`, and the SCA stage fails.

## File map

| File | Created in step |
|---|---|
| `DotnetApp.slnx`, `src/DotnetApp/DotnetApp.csproj` | 1 |
| `OrdersDb.cs`, `Contracts.cs` | 2 |
| `Program.cs`, `Startup.cs`, `HealthProbe.cs` | 3 |
| `Clients.cs` | 4 |
| `CheckoutService.cs`, `OrderEndpoints.cs` | 5 |
| `OutboxRelay.cs`, `Messaging.cs` | 6 |
| `PaymentResultHandler.cs` (+ `PaymentResultsConsumer`, `PendingOrderSweeper`) | 7 |
| `tests/DotnetApp.Tests/` | 8 |
| `Dockerfile`, `.dockerignore` | 9 |
| `k8s/deployment.yaml` | 10 |
| `../compose.yaml` (service `orders`) | 11 |
| `Jenkinsfile` | 12 |
