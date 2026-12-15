# Afro Market: e-commerce microservices with DevSecOps Jenkinsfiles

Five services, one per framework, that together run **Afro Market**, a demo shop for
African products: spices from Ethiopia and Nigeria, Ghanaian shea butter and kente,
Senegalese baobab and bissap, Guinean djembes. There is a storefront for shoppers and a
back-office for the market team. Each service keeps its own `Jenkinsfile`, so every
stage of the pipeline has real work to do. The design (roles, checkout flow, RabbitMQ
and Kafka contracts) is in [docs/ecommerce-architecture.md](../docs/ecommerce-architecture.md).

| Folder (= app name, Jenkins job, Sonar project, k8s Deployment) | Role | Stack | Talks to | Pipeline-specific tooling |
|---|---|---|---|---|
| `gateway/` | Storefront + back-office UI, shopper accounts, sessions, basket, cache, rate limits | Node.js 24, Express 5, Helmet | Redis; Postgres (accounts); catalog, inventory, orders (REST) | Jest + jest-junit, npm audit |
| `catalog/` | Products, prices, sold counts | Java 21, Spring Boot 4, Flyway | Postgres; Kafka `orders.events` | JaCoCo, sonar-maven-plugin, OWASP Dependency-Check |
| `inventory/` | Stock, reservations, expiry, restock | Go, pgx, kafka-go | Postgres; Kafka `orders.events` | gotestsum, gosec, govulncheck |
| `orders/` | Checkout, order states, outbox, stats | .NET 10, EF Core (Npgsql) | Postgres; catalog, inventory (REST); RabbitMQ; Kafka | xUnit, coverlet, dotnet-sonarscanner |
| `payments/` | Fake payment provider (API + RabbitMQ worker) | Python 3.13, Flask, SQLAlchemy, pika | Postgres; RabbitMQ | pytest-cov, Bandit, pip-audit |

**How each service was built, step by step** (the ideas, every file in the order it was
written, and the pipeline failures fixed on the way, with their commits):
[gateway](gateway/HOW-IT-WAS-BUILT.md) ·
[catalog](catalog/HOW-IT-WAS-BUILT.md) ·
[inventory](inventory/HOW-IT-WAS-BUILT.md) ·
[orders](orders/HOW-IT-WAS-BUILT.md) ·
[payments](payments/HOW-IT-WAS-BUILT.md)

**On Kubernetes** (manifests, Secrets, NetworkPolicies, and every command used to build and
test them): [the shared part](infra/k8s/HOW-IT-WAS-BUILT.md), then per service
[gateway](gateway/k8s/HOW-IT-WAS-BUILT.md) ·
[catalog](catalog/k8s/HOW-IT-WAS-BUILT.md) ·
[inventory](inventory/k8s/HOW-IT-WAS-BUILT.md) ·
[orders](orders/k8s/HOW-IT-WAS-BUILT.md) ·
[payments](payments/k8s/HOW-IT-WAS-BUILT.md)

## What a purchase does

1. The browser talks only to the **gateway** (session cookie + CSRF token). The basket lives in Redis.
2. Checkout: the gateway calls **orders** with an `Idempotency-Key`. Orders takes current
   prices from **catalog**, holds the stock in **inventory** (all or nothing, never oversold),
   then saves the order and two outbox messages in one transaction, and answers `202`.
3. The outbox relay sends `payment.request` to RabbitMQ and `OrderPlaced` to Kafka.
4. The **payments** worker charges once per order (test tokens only) and answers `payment.result`.
5. Orders marks the order `PAID` or `CANCELLED` and publishes `OrderPaid` / `OrderCancelled`.
6. Inventory commits or releases the reservation; catalog adds to the sold counts.
7. The order page polls until the order settles; the back-office shows it within 5 seconds.

## The UI

| Page | What it shows |
|---|---|
| `#/` | The market: products by category, stock badges ("Only 4 left", "Sold out") |
| `#/cart`, `#/checkout` | Basket, delivery details, test payment method (approved / declined / insufficient funds) |
| `#/orders`, `#/orders/{id}` | My orders, and a live progress view of one order |
| `#/signup`, `#/signin`, `#/account` | Shopper accounts: signed in, your orders follow you to every device and checkout knows your name. Guests can still buy |
| `#/admin` | Back-office (password `ADMIN_PASSWORD`): revenue, orders today, average basket, 7-day revenue chart, order states, best sellers, low-stock alerts with restock, latest orders, full inventory |

Plain HTML, CSS and one ES module in `gateway/public/`: no framework and no build step, and a
strict Content-Security-Policy (`script-src 'self'`, no inline code). It follows the OS
light/dark setting.

## Run the shop locally

`compose.yaml` builds every service from its own Dockerfile and runs it with the hardening
from its `k8s/deployment.yaml`: read-only root filesystem, writable `/tmp`, all capabilities
dropped, no privilege escalation, and the same CPU and memory limits.

```bash
cd services
cp .env.example .env                 # then set a random value for every password (see the file)
docker compose up -d --build
docker compose ps                    # wait until all services are (healthy)
xdg-open http://localhost:8084       # the storefront; the back-office is at #/admin
../scripts/ecommerce-e2e.sh          # 19 end-to-end checks through the gateway
docker compose down                  # add -v to also delete the data
```

Postgres creates the service databases only on the first start of an empty volume. On a
volume from before shopper accounts existed, add the `gateway` database once (existing
databases are left alone):

```bash
docker compose exec postgres sh /docker-entrypoint-initdb.d/01-service-databases.sh
```

Only two things are published, both on `127.0.0.1`:

| What | URL |
|---|---|
| Afro Market (gateway) | http://localhost:8084 |
| RabbitMQ management UI | http://localhost:15672 (user and password from `.env`) |

The other services answer on the internal `shop-services` network. Postgres, Redis and
Kafka sit on `shop-data`, which has no route out. To look inside:

```bash
docker compose exec postgres psql -U postgres -d orders -c 'select "Status", count(*) from orders group by 1'   # EF Core keeps C# names: quote them
docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 \
  --topic orders.events --from-beginning --max-messages 5
docker compose logs -f payments-worker orders
```

### Put the shop on the internet (Cloudflare Tunnel)

The optional `cloudflared` service connects out to Cloudflare, so the shop gets a public
HTTPS address without opening any port on the router. It sits on its own `shop-edge`
network with the gateway, and can reach nothing else.

1. In the Cloudflare dashboard: **Zero Trust → Networks → Tunnels → Create a tunnel →
   Cloudflared**. Give it a name of its own (not the Jenkins tunnel) and copy the token
   from the `docker run` command it shows.
2. In the tunnel's **Public hostname** tab, route a hostname (here
   `afro-shop.bonnyzone.site`) to the service `HTTP` → `gateway:8080`.
3. In `services/.env`, set `SHOP_TUNNEL_TOKEN=<token>` and `COOKIE_SECURE=true` (the
   session cookie is then only sent over HTTPS).
4. Start the shop with the tunnel:

   ```bash
   docker compose --profile tunnel up -d    # or add COMPOSE_PROFILES=tunnel to .env
   docker compose logs cloudflared          # "Registered tunnel connection" x4
   ```
5. In the Cloudflare dashboard, turn on **SSL/TLS → Edge Certificates → Always Use HTTPS**.
   Without it, `http://` serves the page but the browser drops the HTTPS-only session
   cookie, so the basket never works. (It applies to the whole zone, Jenkins included.)
6. Check it from outside: `SHOP_URL=https://<hostname> ../scripts/ecommerce-e2e.sh`.
   It places real (test) orders and creates an `e2e-…@example.com` account; start from
   clean data with `docker compose down -v` if that matters.

Before sharing the address, set a strong `ADMIN_PASSWORD`: the back-office is reachable
too. The gateway trusts `X-Forwarded-For` only from private addresses (the tunnel), so
rate limits count each visitor. Payments stay fake: the shop never handles real cards.

## How each stage is satisfied

| Pipeline stage | What the app provides |
|---|---|
| Secrets scan | No secrets anywhere in the code |
| Build | Standard project files (`pom.xml`, `package-lock.json`, `requirements.txt`, `.slnx`, `go.mod`) |
| Unit tests & coverage | Unit tests with fakes in place of Postgres and the brokers (H2 for Java, SQLite for Python and .NET, a scripted fake for Go), so the build image is all a pipeline needs. Coverage: gateway 99%, payments 99%, catalog 96%, inventory 92%, orders 84% |
| SAST | Code written to pass Bandit and gosec, e.g. Go servers set timeouts and Python binds through the Gunicorn command rather than in code |
| Quality gate | Zero issues and zero hotspots in a local SonarQube run of each service, coverage above 80% |
| SCA | Pinned, current dependencies |
| IaC scan (Checkov) | Passes all Dockerfile and Kubernetes checks |
| Image build / scan | Slim or distroless runtimes. npm is removed from the Node runtime image |
| Deploy | Deployment is named after `APP_NAME`, with a container named `app`, as `kubectl set image` expects |
| DAST | Every response carries the headers ZAP checks for; the gateway adds a strict CSP for its UI |

## Wire one into Jenkins

> **Status:** the five pipelines run on this repository's Jenkins as the multibranch jobs
> `services/<app>` (green since 2026-12-09). They rely on the `docker` agent built from
> `agents/devsecops`, the build images from `agents/build/` (`scripts/build-agent-images.sh`),
> the SonarQube server `sonarqube`, and, for the `main`-only stages, the registry, cosign and
> kubeconfig credentials. The steps below are for running one of them elsewhere.

1. Push a folder as its own Git repository. The `Jenkinsfile` must sit at the repo root.
2. Edit `REGISTRY` and `STAGING_URL` at the top of the `Jenkinsfile`.
3. Create a **Multibranch Pipeline** job pointing at the repo.
4. Before the first `main` build, create the workloads once per environment. A service
   needs the shop's infrastructure and its Secret (see
   [infra/k8s/HOW-IT-WAS-BUILT.md](infra/k8s/HOW-IT-WAS-BUILT.md)):
   ```bash
   kubectl create namespace staging
   NAMESPACE=staging infra/k8s/create-secrets.sh
   kubectl apply -n staging -k k8s/          # -k: the folder holds a kustomization.yaml
   ```
   From then on, the pipeline only runs `kubectl set image`.
5. Push to a feature branch first. That runs stages 1–12 (everything up to the SBOM)
   without needing a registry, cluster or signing key.

## Prove the gates work: break the build on purpose

Make one change on a throwaway branch, push, and confirm the named stage fails.
Then revert.

| Gate | How to trip it |
|---|---|
| **Gitleaks** | Commit a line like `GITHUB_TOKEN=ghp_` followed by 36 random letters and digits |
| **Semgrep** | Node: add `eval(req.query.code)` in a route. Python: `subprocess.run(cmd, shell=True)` |
| **Bandit** (Python) | Add `import pickle` and `pickle.loads(request.data)` in a route |
| **gosec** (Go) | Replace `newServer(...)` with a bare `http.ListenAndServe(":8080", nil)` |
| **Quality gate** | Add a new untested function with branches, or delete most of the tests |
| **SCA** | Java: add `org.apache.commons:commons-text:1.9`. Node: `npm i lodash@4.17.15`. Python: add `requests==2.19.0`. .NET: add `Newtonsoft.Json` `12.0.3`. Go: `go get github.com/dgrijalva/jwt-go@v3.2.0+incompatible` and import it |
| **Checkov** | Delete the `USER` line from the Dockerfile, or set `privileged: true` in `k8s/deployment.yaml` |
| **Trivy image** | Change the runtime base image to an old one, e.g. `FROM node:16-alpine` |
| **Unit tests** | Change an expected status code in a test |
| **Cosign verify** (prod) | Deploy an image tag that was pushed without signing |

## What was verified

Checked on 2026-12-14, each service in its pipeline's build image, then the whole shop in compose:

| Service | Tests | Coverage | Security checks |
|---|---|---|---|
| gateway | 65 Jest tests | 99% lines | `npm audit --omit=dev`: no findings |
| catalog | 14 tests (MockMvc + H2) | 96% | OWASP Dependency-Check and Trivy FS green in Jenkins (they need the NVD key and the offline Maven settings) |
| inventory | 27 tests with `-race` | 92% (pgx adapter and `main.go` are e2e only) | gosec and govulncheck: no findings |
| orders | 30 xUnit tests (WebApplicationFactory + SQLite) | 84% | 0 build warnings (Roslyn analyzers) |
| payments | 33 pytest tests | 99% | Bandit and pip-audit: no findings |

- Jenkins, build #3 of the five `services/<app>` jobs on `feature/afro-market`: all green, every
  stage that runs outside `main` (Gitleaks to SBOM).
- A SonarQube analysis of each service (same scanners as the pipelines, temporary project keys)
  reported 0 issues, 0 hotspots and 0% duplication.
- `docker compose up` brings all 10 long-running containers to healthy (11 with the tunnel),
  and `scripts/ecommerce-e2e.sh` passes
  its 17 checks: approved and declined payments, stock committed and released through Kafka,
  sold counts updated, idempotent retry, over-stock refused, back-office figures, sign-up,
  one account per email, and an order found again on a second browser after signing in. The
  same 17 checks pass against the public address through the Cloudflare tunnel.

## Known gaps

- **Kubernetes:** the whole shop runs on a local kind cluster (`kubectl apply -k services/`,
  step by step in [infra/k8s/HOW-IT-WAS-BUILT.md](infra/k8s/HOW-IT-WAS-BUILT.md)). Still to
  do: Helm charts, secrets mounted as files instead of environment variables, an Ingress
  with TLS, and more than one orders replica (its outbox relay must claim rows first).
- **Service-to-service calls are not authenticated** except the admin endpoints (shared
  `INTERNAL_API_TOKEN`); mTLS is planned in phase 8.
- **Schemas:** catalog uses Flyway migrations; inventory and payments create their tables if
  missing; orders uses EF Core `EnsureCreated`. EF migrations are a later step.
