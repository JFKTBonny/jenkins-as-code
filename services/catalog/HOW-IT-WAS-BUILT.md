# How the catalog service was built, step by step

> **What this file is.** A build log for `services/catalog`: every step taken to create the
> service, in order, with the reason for each one. It goes from the empty sample to the
> service running in the shop and passing its pipeline. Each step points at the file it
> produced, so you can open the code next to the explanation. The problems found along the
> way and their fixes come from the git history (commit ids in brackets).
>
> For what the service *does* (endpoints, environment) see [README.md](README.md). For the
> whole shop see [../README.md](../README.md) and
> [docs/ecommerce-architecture.md](../../docs/ecommerce-architecture.md).

| | |
|---|---|
| **Role in the shop** | Products, prices and sold counts (the "best sellers") |
| **Stack** | Java 21, Spring Boot 4.2, Spring JDBC (`JdbcClient`), Flyway, Spring Kafka |
| **Owns** | Postgres database `catalog` (role `catalog`) |
| **Listens to** | Kafka topic `orders.events`, consumer group `catalog` (`OrderPaid` only) |
| **Called by** | gateway (product pages, back-office), orders (prices at checkout) |
| **Tests** | 14 tests, MockMvc + H2 in PostgreSQL mode, 96% coverage |
| **Pipeline extras** | JaCoCo, `sonar-maven-plugin`, OWASP Dependency-Check |

---

## Part 1 — The ideas behind it

Read this part first if a word in Part 2 is new to you.

| Idea | What it means here |
|---|---|
| **Database per service** | Only catalog reads and writes the `products` table. Orders does not join on it: it *asks* catalog for prices over HTTP. Postgres enforces this, because each service has its own role and `CONNECT` is revoked from everyone else ([infra/postgres/01-service-databases.sh](../infra/postgres/01-service-databases.sh)). |
| **Schema migrations (Flyway)** | The schema is not created by hand. Numbered SQL files (`V1__…`, `V2__…`) run once each, in order, at start-up. Flyway records what already ran in its own table, so every environment ends up with the same schema and the same seed data. |
| **Event consumer** | Catalog does not get called when an order is paid. It *subscribes* to the `orders.events` Kafka topic and reacts to `OrderPaid` events on its own time. |
| **At-least-once delivery and idempotency** | Kafka can deliver the same event twice (after a crash, a rebalance…). So the consumer records each `eventId` in `processed_events` **in the same transaction** as the sold-count update. A second delivery finds the id and changes nothing. |
| **Money as integers** | Prices are `price_cents INTEGER`. No floating point, so no rounding errors in totals. |
| **Constant-time comparison** | The admin token is compared with `MessageDigest.isEqual`, which takes the same time whether the first byte or the last one differs. An attacker cannot guess the token one character at a time by timing responses. |

```mermaid
flowchart LR
  gw[gateway] -- "GET /products, /categories" --> cat[catalog]
  ord[orders] -- "GET /products?ids=a,b (prices)" --> cat
  cat -- JDBC --> pg[(Postgres<br/>db: catalog)]
  k{{Kafka<br/>orders.events}} -- "OrderPaid" --> cat
```

---

## Part 2 — The build, step by step

### Step 0 — Where it started: a sample "Tasks" API (2026-12-08)

The service began as one of five identical sample REST APIs (`services/java-springboot`),
written only to give the DevSecOps pipeline real work to do [e718d64]. It had a
`TaskController`, an in-memory `TaskStore`, a `HealthCheck`, a `SecurityHeadersFilter`, a
hardened Dockerfile, a Kubernetes manifest and the 17-stage `Jenkinsfile`.

Getting that sample through the pipeline produced most of the build and security setup
you still see today (Steps 8–11). Then on 2026-12-10 the folder was renamed after its
role in the shop, `java-springboot → catalog` [22485c2]. The name is now also the
`APP_NAME`, the Jenkins job `services/catalog`, the SonarQube project key, the k8s object
names and the compose service. On 2026-12-14 the Tasks code was replaced by the real
catalog [74c45fb].

### Step 1 — The Maven project ([pom.xml](pom.xml))

```xml
<parent>spring-boot-starter-parent 4.2.0</parent>
<java.version>21</java.version>
<build><finalName>app</finalName></build>   <!-- target/app.jar: a fixed name for the Dockerfile -->
```

Dependencies, and why each one is there:

| Dependency | Why |
|---|---|
| `spring-boot-starter-webmvc` | The REST API (embedded Tomcat) |
| `spring-boot-starter-jdbc` | `JdbcClient`: plain SQL with bound parameters, no ORM |
| `spring-boot-starter-flyway` + `flyway-database-postgresql` | Runs the migrations at start-up |
| `postgresql` (runtime) | The JDBC driver |
| `spring-boot-starter-kafka` | The `orders.events` consumer |
| `h2` (test) | An in-memory database for unit tests, so the pipeline needs no Postgres |
| `spring-boot-starter-test`, `spring-boot-starter-webmvc-test` (test) | JUnit, MockMvc. Boot 4 moved MockMvc auto-configuration into its own module |

Why **Spring Boot 4.2** and not 3.x: the first pipeline runs on Boot 3.5.6 found 29
HIGH/CRITICAL CVEs (Tomcat, Jackson, Spring). Even 3.5.16 kept 13, and the spring-webmvc
CRITICAL is only fixed in Spring 7, so the move to Boot 4.2.0 was the only clean
option [764c95c].

`<sonar.coverage.exclusions>**/CatalogApplication.java</sonar.coverage.exclusions>`: the
`main` method is process wiring, which unit tests don't run.

### Step 2 — The schema, as Flyway migrations ([src/main/resources/db/migration/](src/main/resources/db/migration/))

**`V1__schema.sql`** creates two tables:

```sql
CREATE TABLE products (
    id          UUID         PRIMARY KEY,
    sku         VARCHAR(32)  NOT NULL UNIQUE,
    ...
    price_cents INTEGER      NOT NULL CHECK (price_cents > 0),
    sold_count  INTEGER      NOT NULL DEFAULT 0 CHECK (sold_count >= 0)
);
CREATE INDEX products_category_idx ON products (category);

CREATE TABLE processed_events (event_id UUID PRIMARY KEY, processed_at TIMESTAMP WITH TIME ZONE ...);
```

The `CHECK` constraints are a last line of defence: even a bug in the Java code cannot
store a free product or a negative sold count.

**`V2__seed_products.sql`** inserts the 18 Afro Market products in six categories (spices,
pantry, coffee-tea, beauty, textiles, crafts). The ids are fixed
(`a0000000-0000-4000-8000-0000000000NN`) on purpose. **inventory's seed uses the same
ids** ([../inventory/schema.sql](../inventory/schema.sql)), so stock and products line up
without either service reading the other's database.

### Step 3 — Configuration ([src/main/resources/application.properties](src/main/resources/application.properties))

Everything that differs between environments comes from environment variables, with
defaults for local runs:

```properties
spring.datasource.url=${CATALOG_DB_URL:jdbc:postgresql://localhost:5432/catalog}
spring.datasource.password=${CATALOG_DB_PASSWORD:}
spring.kafka.bootstrap-servers=${KAFKA_BOOTSTRAP_SERVERS:localhost:9092}
spring.kafka.consumer.group-id=catalog
spring.kafka.consumer.enable-auto-commit=false     # commit only after the event is handled
catalog.admin-token=${INTERNAL_API_TOKEN:}         # empty = admin endpoints closed
```

Hardening settings in the same file:

| Setting | Why |
|---|---|
| `server.error.include-stacktrace=never`, `include-message=never` | Errors never leak internals |
| `server.server-header=` | No `Server:` header revealing Tomcat's version |
| `server.tomcat.max-swallow-size=10KB` | Request bodies are capped (same 10 KB as every service) |
| `spring.datasource.hikari.maximum-pool-size=5` | A small pool: five services share one Postgres |
| `server.shutdown=graceful` | In-flight requests finish during a Kubernetes rolling update |

### Step 4 — The data layer ([ProductRepository.java](src/main/java/com/afromarket/catalog/ProductRepository.java), [Product.java](src/main/java/com/afromarket/catalog/Product.java))

`Product` is a Java `record` (an immutable value with a constructor and accessors for free).

All SQL lives in `ProductRepository`, and **every query is a compile-time constant**:

```java
private static final String SELECT_ALL = "SELECT " + COLUMNS + " FROM products";
private static final String BY_SALES   = " ORDER BY sold_count DESC, name";
...
jdbc.sql(bestSellersFirst ? SELECT_ALL + BY_SALES : SELECT_ALL + BY_NAME)
```

Values are always bound (`.param("category", category)`), and the `ORDER BY` is picked
between two fixed strings, never built from the request. That leaves no SQL-injection
path, and nothing for Sonar or Semgrep to flag.

The two methods the Kafka consumer needs:

```java
// Records an event id; returns false when it was already processed
INSERT INTO processed_events (event_id) SELECT :id
 WHERE NOT EXISTS (SELECT 1 FROM processed_events WHERE event_id = :id)

UPDATE products SET sold_count = sold_count + :qty WHERE id = :id
```

### Step 5 — The REST API ([ProductController.java](src/main/java/com/afromarket/catalog/ProductController.java))

| Endpoint | Notes |
|---|---|
| `GET /products` | `?category=spices` (checked against the 6 known categories), `?sort=bestsellers`, or `?ids=a,b,c` |
| `GET /products?ids=…` | Used by **orders** at checkout to get current prices. 1 to 50 UUIDs; anything else is a `400` |
| `GET /products/{id}`, `GET /categories` | A malformed id is a `404`, not a `500` |
| `POST /products`, `PUT /products/{id}` | Admin only: header `X-Admin-Token`. `403` without it, `400` with the list of validation errors, `409` for a duplicate SKU |
| `GET /health` | Liveness: the process answers |
| `GET /ready` | Readiness: runs `SELECT 1`; `503 DATABASE_DOWN` if Postgres is unreachable |

Input validation lives in [ProductRequest.java](src/main/java/com/afromarket/catalog/ProductRequest.java)
(`validate()` returns the list of problems): SKU pattern `[A-Z0-9-]{3,32}`, text lengths
that match the column sizes, a known category, and a price from 1 to 1,000,000 cents.

The admin check is in [AdminGuard.java](src/main/java/com/afromarket/catalog/AdminGuard.java):
an empty configured token closes the endpoints, and the comparison is constant-time
(`MessageDigest.isEqual`). The gateway's back-office is the only caller, with the shared
`INTERNAL_API_TOKEN`.

### Step 6 — The Kafka consumer ([OrderEventsListener.java](src/main/java/com/afromarket/catalog/OrderEventsListener.java), [OrderEventHandler.java](src/main/java/com/afromarket/catalog/OrderEventHandler.java))

It is split in two on purpose:

- **`OrderEventsListener`**: three lines with `@KafkaListener(topics = "orders.events", groupId = "catalog")`.
  It only forwards the message. It is the only piece that needs a broker.
- **`OrderEventHandler`**: all the logic, in a `@Transactional` method, testable without Kafka.

```mermaid
sequenceDiagram
  participant K as Kafka (orders.events)
  participant L as OrderEventsListener
  participant H as OrderEventHandler (@Transactional)
  participant DB as Postgres
  K->>L: message (JSON)
  L->>H: handle(message)
  H->>H: parse; type == "OrderPaid"? items valid?
  H->>DB: INSERT processed_events(eventId) if absent
  alt first time
    H->>DB: UPDATE products SET sold_count += qty (each item)
    Note over H,DB: same transaction: both commit or neither
  else already processed
    H-->>L: DUPLICATE (nothing changes)
  end
  L-->>K: offset committed after handle() returns
```

Each message gets one of four outcomes: `APPLIED`, `DUPLICATE`, `IGNORED` (other event
types such as `OrderPlaced`, so new types can be added to the topic without breaking
catalog) or `INVALID` (logged and skipped). Auto-commit is off, so a crash before the end
replays the event, and the dedup table makes the replay harmless.

`catalog.kafka.enabled` (`autoStartup` of the listener) lets the tests turn the listener
off.

### Step 7 — Security headers and the container health check

- [SecurityHeadersFilter.java](src/main/java/com/afromarket/catalog/SecurityHeadersFilter.java)
  adds the headers that the OWASP ZAP baseline scan (pipeline stage 15) checks for to
  every response: `X-Content-Type-Options`, `X-Frame-Options: DENY`, a `default-src 'none'`
  CSP, `Referrer-Policy`, `Cache-Control: no-store`, `Cross-Origin-Resource-Policy` and
  `Permissions-Policy`.
- [HealthCheck.java](src/main/java/com/afromarket/catalog/HealthCheck.java) +
  [CatalogApplication.java](src/main/java/com/afromarket/catalog/CatalogApplication.java):
  `java -jar app.jar --healthcheck` calls `http://127.0.0.1:8080/health` and exits 0 or 1.
  The runtime image has no `curl`, so the jar probes itself.

### Step 8 — Tests ([src/test/](src/test/))

The test configuration [src/test/resources/application.properties](src/test/resources/application.properties)
swaps the infrastructure out:

```properties
# H2 in PostgreSQL mode, a fresh database per Spring context; Flyway runs the REAL migrations
spring.datasource.url=jdbc:h2:mem:${random.uuid};MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1
catalog.kafka.enabled=false          # no broker: the listener is not started
catalog.admin-token=test-admin-token
```

| Test class | What it proves |
|---|---|
| `ProductControllerTest` | The endpoints through MockMvc: filters, sorting, `ids`, 400/403/404/409, admin create and update |
| `OrderEventHandlerTest` | `OrderPaid` adds to sold counts, a duplicate event counts once, other types are ignored, bad JSON and bad items are refused |
| `SupportTest` | `AdminGuard` (empty token closes, wrong token refused) and the `HealthCheck` probe |

`${random.uuid}` in the URL gives each Spring context its own database, so sold counts from
one test cannot leak into another [74c45fb].

Run them yourself:

```bash
cd services/catalog
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD":/src -w /src \
  maven:3.9-eclipse-temurin-21 mvn -B -ntp -Dmaven.repo.local=/src/.m2 test
# 2026-12-15: Tests run: 14 (4 + 8 + 2), failures 0. The WARN lines are the invalid-message tests.
```

It leaves `target/` and `.m2/` in the folder; both are git-ignored.

### Step 9 — The container image ([Dockerfile](Dockerfile), [.dockerignore](.dockerignore))

A two-stage build:

```dockerfile
FROM maven:3.9-eclipse-temurin-21 AS build
ENV MAVEN_ARGS="-Daether.connector.requestTimeout=60000 -Daether.connector.http.retryHandler.count=5"
RUN --mount=type=cache,target=/root/.m2 mvn -B -ntp package -DskipTests

FROM eclipse-temurin:21-jre-noble                 # a JRE only: no compiler, no Maven
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/app.jar /app/app.jar
USER 10001:10001                                   # non-root, matches runAsUser in k8s
ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=75 -Djava.io.tmpdir=/tmp"
HEALTHCHECK CMD ["java", "-jar", "/app/app.jar", "--healthcheck"]
```

Each line is there because something went wrong without it:

| Line | Problem it fixed |
|---|---|
| `--mount=type=cache,target=/root/.m2` and the 60 s `requestTimeout` | The image build hung for 20+ minutes. A thread dump showed Maven blocked on a socket read: the resolver's default timeout is **30 minutes**, and Maven Central throttles repeated clean downloads. The BuildKit cache keeps the local repository between builds, and a stall now fails after 60 s. A clean build went from "hangs or fails after 143 s" to 41 s [fdc706e]. |
| `apt-get upgrade` in the runtime stage | Build #14 failed the Trivy image gate on glibc CVE-2026-136270 (HIGH). The base image lagged behind Ubuntu's security updates [44435b6]. |
| `-XX:MaxRAMPercentage=75` | The JVM sizes its heap from the container's memory limit (512 Mi), not from the host's memory. |
| `-Djava.io.tmpdir=/tmp` | The root filesystem is read-only; `/tmp` is the only writable place. |

### Step 10 — Kubernetes manifest ([k8s/deployment.yaml](k8s/deployment.yaml))

One file, three objects:

- **Deployment `catalog`**, 2 replicas, a container named **`app`**. The pipeline runs
  `kubectl set image deployment/catalog app=<image>`, so these two names are part of the
  contract. Hardening: `runAsNonRoot`, UID 10001, `seccompProfile: RuntimeDefault`,
  `readOnlyRootFilesystem`, `capabilities: drop: [ALL]`, no privilege escalation, no
  service-account token, a 64 Mi `emptyDir` on `/tmp`. Resources: 100m / 256 Mi requested,
  1 CPU / 512 Mi limit, and an ephemeral-storage request and limit, added when Sonar
  flagged that a container could fill the node's disk [fa21254]. The probes wait longer
  than in the other services (20 s / 60 s), because the JVM is slow to start.
- **Service `catalog`**: ClusterIP, port 80 → 8080.
- **NetworkPolicy `catalog`**: allows only HTTP in on 8080 and DNS out.

Two Checkov checks are skipped **with a written reason in an annotation**. The namespace
comes from `kubectl -n`, and the image tag is set by the pipeline (signed with cosign).

> Today this manifest deploys catalog on its own, without its database settings. Running
> the whole shop on Kubernetes (Secrets, Postgres, Kafka, a policy per arrow) is the next
> phase (see "Known gaps" in [../README.md](../README.md)).

### Step 11 — Wiring it into the shop ([../compose.yaml](../compose.yaml))

```yaml
catalog:
  <<: *hardening              # read-only root fs, tmpfs /tmp, cap_drop ALL, no-new-privileges
  build: ./catalog
  environment:
    CATALOG_DB_URL: jdbc:postgresql://postgres:5432/catalog
    CATALOG_DB_PASSWORD: ${CATALOG_DB_PASSWORD:?set it in services/.env}
    KAFKA_BOOTSTRAP_SERVERS: kafka:9092
    INTERNAL_API_TOKEN: ${INTERNAL_API_TOKEN:?set it in services/.env}
  networks: [services, data]
  depends_on:
    postgres:   {condition: service_healthy}
    kafka-init: {condition: service_completed_successfully}   # the topic exists before we subscribe
  cpus: 1
  mem_limit: 512m
```

Its database and role are created by
[../infra/postgres/01-service-databases.sh](../infra/postgres/01-service-databases.sh) the first time Postgres starts.
The `:?` syntax makes compose refuse to start if a password is missing from `.env`.

### Step 12 — The pipeline ([Jenkinsfile](Jenkinsfile))

The same 17-stage layout as every service. What is specific to Java:

| Stage | Command (abridged) | Notes |
|---|---|---|
| 4 Build | `mvn clean package -DskipTests` inside `maven:3.9-eclipse-temurin-21` | Nothing installed on the agent |
| 5 Tests | `jacoco:prepare-agent test jacoco:report` | JaCoCo called by coordinates, so it does not need to be in the pom |
| 6 SAST | Semgrep `p/default p/java` ∥ `sonar-maven-plugin:5.9.0.7382:sonar` | The short `sonar:sonar` prefix did not resolve [8b94b61] |
| 7 Quality gate | `waitForQualityGate abortPipeline: true` | SonarQube webhook back to Jenkins |
| 8 SCA | OWASP `dependency-check-maven:13.0.0` (`-DfailBuildOnCVSS=7`) ∥ Trivy FS | NVD data cached on the host [8b94b61]; NVD key optional [ca0dae3]; Trivy resolves POMs **offline** from the build's `.m2`, because Maven Central rate-limited the agent with HTTP 429 [764c95c] |
| 9–12 | Checkov, `docker build`, Trivy image, Syft SBOM | Same as all services |
| 13–17 | push + cosign, staging, ZAP, approval, production | `main` only |

Fixes shared with the other pipelines, made while the sample was being brought to green:
run every stage inside `services/catalog` with `dir(env.SERVICE_DIR)` [8f4e0e4]; scan
only this folder's git history with Gitleaks [3885f8e]; keep the Trivy DB on the host
[a4479bb], and its scan cache in memory so parallel builds stop colliding [8433ac5].

### Step 13 — A fix after the Kafka consumer arrived [1391ea6]

Adding `spring-boot-starter-kafka` brought in `kafka-clients`, which pulls
`lz4-java 1.11.2` (CVE-2026-106451) and `snappy-java 1.1.10.7` (CVE-2026-108106,
CVE-2026-93451). Both are HIGH, and Trivy FS failed the build. The fix pins the patched
versions in `<dependencyManagement>` (see [pom.xml](pom.xml)), rather than overriding
Spring Boot's whole Kafka version. Remove the pins once Boot's managed version ships them.

---

## Part 3 — Check it yourself

With the shop running (`cd services && docker compose up -d --build`), catalog is not
published to your machine. Ask it from inside the network, through the gateway container,
which has Node's `fetch`:

```bash
cd services
q() { docker compose exec -T gateway node -e "fetch('http://catalog:8080$1').then(r=>r.text()).then(console.log)"; }
q /health                              # {"status":"UP"}
q /ready                               # {"status":"READY"}
q /categories
q '/products?category=spices'
q '/products?sort=bestsellers'         # sold counts go up after paid orders
```

Look at the data and at what Flyway recorded:

```bash
docker compose exec postgres psql -U postgres -d catalog -c 'select sku, price_cents, sold_count from products order by sold_count desc limit 5'
docker compose exec postgres psql -U postgres -d catalog -c 'select version, description, success from flyway_schema_history'
```

Watch the consumer at work: buy something on http://localhost:8084, then:

```bash
docker compose logs catalog | grep 'sold counts updated'
```

Trip a gate on purpose (on a throwaway branch): add
`org.apache.commons:commons-text:1.9` to the pom, and the SCA stage fails.

## File map

| File | Created in step |
|---|---|
| `pom.xml` | 1, 13 |
| `src/main/resources/db/migration/V1__schema.sql`, `V2__seed_products.sql` | 2 |
| `src/main/resources/application.properties` | 3 |
| `ProductRepository.java`, `Product.java` | 4 |
| `ProductController.java`, `ProductRequest.java`, `AdminGuard.java` | 5 |
| `OrderEventsListener.java`, `OrderEventHandler.java`, `OrderEvent.java` | 6 |
| `SecurityHeadersFilter.java`, `HealthCheck.java`, `CatalogApplication.java` | 7 |
| `src/test/**` | 8 |
| `Dockerfile`, `.dockerignore` | 9 |
| `k8s/deployment.yaml` | 10 |
| `../compose.yaml` (service `catalog`) | 11 |
| `Jenkinsfile` | 12 |
