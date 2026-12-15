# How the gateway service was built, step by step

> **What this file is.** A build log for `services/gateway`: every step taken to create the
> service, in order, with the reason for each one. It goes from the empty sample to the
> storefront running in the shop (and on the internet) and passing its pipeline. Each step
> points at the file it produced. The problems found along the way and their fixes come
> from the git history (commit ids in brackets).
>
> For what the service *does* (every endpoint, every variable) see [README.md](README.md).
> For the whole shop see [../README.md](../README.md) and
> [docs/ecommerce-architecture.md](../../docs/ecommerce-architecture.md).

| | |
|---|---|
| **Role in the shop** | The front door: serves the web UI and the `/api` it calls. **The only service published outside** |
| **Stack** | Node.js 24, Express 5, Helmet, node-redis 6, pg 8; plain HTML/CSS/JS for the UI (no framework, no build step) |
| **Keeps** | In **Redis**: sessions, baskets, a short response cache, rate-limit counters. In **Postgres** (database `gateway`): shopper accounts |
| **Calls** | catalog, inventory and orders, over HTTP inside the network |
| **Tests** | 65 Jest tests with fakes for Redis, Postgres and the services; 99% line coverage (verified 2026-12-15) |
| **Pipeline extras** | Jest + jest-junit, `npm audit` |

---

## Part 1 — The ideas behind it

| Idea | What it means here |
|---|---|
| **API gateway / backend for frontend** | The browser never talks to catalog, inventory or orders. It talks to the gateway, which calls them inside the network, merges their answers (products + stock), and decides what the shopper may see. The other services stay unreachable from outside. |
| **Server-side session** | The browser holds only a random id in a cookie (`sid`). Everything else (CSRF token, admin flag, account, basket) lives in Redis under that id. The cookie is `HttpOnly` (JavaScript cannot read it), `SameSite=Strict` (other sites cannot send it) and `Secure` behind HTTPS. |
| **CSRF protection** | Every `POST`/`PUT`/`DELETE` must carry the header `X-CSRF-Token` with the session's token. A malicious site can make your browser *send* a request, but it can neither read the token nor set that header. |
| **Session rotation** | At sign-in, sign-up and back-office login, the session id is replaced. An id an attacker planted before login becomes worthless (this attack is called *session fixation*). |
| **What can be lost vs what cannot** | Sessions, baskets and caches can be lost, so they live in Redis. Accounts cannot, so they live in Postgres [be30b05]. |
| **Password hashing (scrypt)** | Passwords are never stored. `scrypt` (Node's built-in crypto) turns each one into a hash with a random salt, and it is deliberately slow and memory-hungry (~50 ms, ~16 MB), so guessing passwords in bulk is expensive. |
| **No account enumeration** | "Unknown email" and "wrong password" get the same `401` **and take the same time**: an unknown email is checked against a dummy hash. Neither the answer nor its timing reveals who has an account. |
| **Content-Security-Policy** | The page may run scripts only from its own origin (`script-src 'self'`), with no inline code. Even if an attacker managed to inject HTML, the browser would refuse to run their script. |

```mermaid
flowchart LR
  b([Browser]) -- "HTTPS (tunnel) or 127.0.0.1:8084" --> gw[gateway]
  cf[cloudflared] -. "shop-edge network" .-> gw
  gw -- "sessions, baskets, cache, rate limits" --> r[(Redis)]
  gw -- accounts --> pg[(Postgres<br/>db: gateway)]
  gw -- "products, categories" --> cat[catalog]
  gw -- "stock, restock" --> inv[inventory]
  gw -- "checkout, orders, stats" --> ord[orders]
```

---

## Part 2 — The build, step by step

### Step 0 — Where it started (2026-12-07 → 2026-12-10)

- 2026-12-07: a basic Node.js service, `services/node` [1df8ebc].
- 2026-12-08: replaced by `services/nodejs`, one of five sample "Tasks" APIs with the full
  DevSecOps pipeline [e718d64, f4ffc19]. The lockfile was updated (body-parser, qs) so
  `npm audit` passed. A Semgrep rule asking for the `csurf` middleware was suppressed
  with a written reason [8b94b61]. At the time the API had no cookies, so CSRF could not
  apply. Today the reason is different, and the comment in `src/app.js` says so (Step 4).
- 2026-12-10: renamed `nodejs → gateway` [22485c2].
- 2026-12-14: the storefront and back-office [64cb137], then shopper accounts
  [be30b05], then the Cloudflare Tunnel [6e35bab].

### Step 1 — The package ([package.json](package.json), [package-lock.json](package-lock.json))

```json
"dependencies":    { "express": "^5.2.1", "helmet": "^8.3.0", "pg": "^8.23.1", "redis": "^6.4.0" },
"devDependencies": { "jest": "^30.5.2", "jest-junit": "^17.0.0", "supertest": "^7.3.1" },
"jest": { "coverageThreshold": { "global": { "lines": 80 } } }
```

Four runtime dependencies, and **no crypto library**: password hashing, random ids and
constant-time comparison all come from Node's built-in `node:crypto` [be30b05]. Fewer
dependencies means less for `npm audit` to find. `package-lock.json` pins the exact tree,
and `npm ci` installs exactly that.

Jest fails the run below 80% line coverage, the same bar as the Sonar quality gate.

### Step 2 — Process wiring ([src/server.js](src/server.js))

```js
function required(name) { if (!env[name]) { console.error(`${name} is required`); process.exit(1); } ... }
createServices({ catalogUrl: required('CATALOG_URL'), inventoryUrl: required('INVENTORY_URL'), ordersUrl: required('ORDERS_URL'), ... })
```

- Service addresses are **required**, with no `http://localhost` defaults. Sonar flags
  hard-coded `http://` URLs, and a wrong default fails silently [64cb137].
- `TRUST_PROXY` becomes Express's `trust proxy` setting (Step 10).
- It connects to Redis and creates the accounts table, retrying Postgres for up to 30 × 2 s,
  and only then listens.
- On `SIGTERM` it stops accepting connections, closes Redis and Postgres, and exits:
  a graceful stop during rolling updates.

`server.js` is excluded from coverage (process wiring). Everything it builds is created
by `createApp(...)`, which the tests call with fakes.

### Step 3 — The Redis store ([src/store.js](src/store.js))

One place for every Redis key the gateway uses:

| Key | Content | Lifetime |
|---|---|---|
| `sess:<sid>` | `{csrf, shopper, admin, accountId?, name?, email?}` | 7 days |
| `cart:<sid>` | `{productId: quantity}` | 7 days |
| `checkout:<sid>:<Idempotency-Key>` | the order answer, for replays | 1 hour |
| `cache:products:…`, `cache:stock`, `cache:categories` | service responses | 30 s / 5 s / 300 s |
| `rl:<name>:<key>:<window>` | rate-limit counter (`INCR` + `EXPIRE`) | one window |

Session ids are 32 random bytes (64 hex characters) and CSRF tokens 24 random bytes, both
from `crypto.randomBytes`. Stock is cached for only 5 seconds, so the "Only 4 left"
badges stay close to the truth.

### Step 4 — The app: security first ([src/app.js](src/app.js))

`createApp({store, services, accounts, adminPassword, secureCookies, trustProxy})`
assembles the middleware in this order:

1. `app.disable('x-powered-by')`: don't advertise Express.
2. **Helmet** with a hand-written CSP: `default-src 'self'`, `script-src 'self'`,
   `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'`… HSTS only when
   cookies are secure (behind HTTPS).
3. `Cache-Control: no-store` and `Permissions-Policy` on everything.
4. `/health` (liveness) and `/ready` (Redis **and** Postgres answer, else `503`).
5. `express.static('public')`: the UI.
6. The `/api` router: a rate limit, `express.json({limit: '10kb'})`, the session
   middleware, then the shop, auth and admin routes.
7. A JSON 404, and an error handler that never leaks a stack trace. A dependency that
   does not answer becomes `503 "the shop is busy, try again in a moment"`.

**Rate limits** (fixed one-minute windows, counted in Redis):

| Name | Limit | Counted per |
|---|---|---|
| `api` | 300 requests | visitor IP |
| `checkout` | 10 | session |
| `auth` (sign-in + sign-up) | 10 | visitor IP |
| `login` (back-office) | 5 | visitor IP |

The CSRF Semgrep suppression sits above `express()` with today's reason: the cookie is
`SameSite=Strict` and every change needs the `X-CSRF-Token` header, which a cross-site
form can neither read nor send [0e128b4].

### Step 5 — Sessions and CSRF ([src/session.js](src/session.js))

- `sessionMiddleware`: reads the `sid` cookie. If it is malformed (not 64 hex characters)
  or unknown in Redis, a new session is created, so only a well-formed id is ever looked
  up. On any non-`GET` request it checks `X-CSRF-Token`.
- `sameSecret(a, b)`: hashes both values with SHA-256, then `crypto.timingSafeEqual`.
  Hashing first gives equal lengths, which `timingSafeEqual` requires, and keeps the
  comparison constant-time.
- `rotateSession(...)`: a new id; the shopper id, account and basket carry over. With
  `fresh: true` (sign-out) nothing carries over, so on a shared computer the next person
  sees no account, basket or orders.
- `customerRef(req)`: what orders stores, **a SHA-256 hash, never the session or account
  id itself**:

  ```js
  const seed = accountId ? `account:${accountId}` : `customer:${shopper || req.sid}`;
  ```

  Signed in, the reference follows the account, so the same orders show on every device.
  As a guest it follows a random per-browser `shopper` id that **survives session
  rotation**. Before accounts existed, orders were filed under the session id, and a
  back-office login (which rotates the session) hid a guest's own orders [be30b05].

### Step 6 — Clients for the internal services ([src/services.js](src/services.js))

`createServices({catalogUrl, inventoryUrl, ordersUrl, adminToken, fetchImpl = fetch})`
returns small functions (`products`, `stock`, `placeOrder`, `orderStats`…). Each:

- builds its URL with `new URL(path, base)` and `encodeURIComponent` for ids;
- times out after 5 s (`AbortSignal.timeout`);
- returns `{status, body}`, tolerating an empty or broken JSON body;
- turns a network failure into `UpstreamError`, which the app answers with `503`.

`fetchImpl` is injectable, so the tests check the exact requests without a network. Only
`restock` sends `X-Admin-Token` (the shared `INTERNAL_API_TOKEN`).

### Step 7 — Shop routes ([src/shop.js](src/shop.js))

| Route | What it does |
|---|---|
| `GET /api/session` | CSRF token, admin flag, account, basket count |
| `GET /api/products` | catalog products with `available` merged in from inventory |
| `PUT /api/cart/items/:productId` | `{quantity: 0..10}`: 0 removes; refuses more than the stock (`409 only N left`); at most 20 different products |
| `POST /api/checkout` | validates name, city, country, a known test token and the `Idempotency-Key`, then calls orders with the hashed `customerRef` |
| `GET /api/orders`, `GET /api/orders/:id` | **only the shopper's own**: someone else's order is a `404`, not a `403`, so the response does not even confirm that the order exists |

Two details found by the scanners or by thinking about retries:

- **The basket is a `Map`**, not `cart[productId] = …`. A product id from the request
  could be `__proto__`, and writing it into a plain object would reach the object
  prototype. Semgrep flagged this as `remote-property-injection` [64cb137].
- **Replayed checkouts**: the first answer is stored under its `Idempotency-Key` for an
  hour. If the answer is lost on the way back and the browser retries, the basket is
  already empty, so the stored order is returned instead of an "empty basket" error
  [64cb137].

### Step 8 — The back-office ([src/admin.js](src/admin.js))

- `POST /api/admin/login`: compares `ADMIN_PASSWORD` in constant time, rotates the
  session, and sets `admin: true`. An empty configured password closes the back-office.
  Limited to 5 tries a minute per IP.
- `GET /api/admin/dashboard`: calls four services **in parallel** (`Promise.all`: order
  stats, recent orders, best sellers, stock) and joins them: revenue, orders today,
  average basket, 7 days of revenue, best sellers, items under 10 in stock, and the
  full inventory.
- `POST /api/admin/restock`: `{productId, quantity: 1..500}`, forwarded to inventory with
  the internal token. The stock cache is invalidated, so the change shows immediately.

### Step 9 — Shopper accounts ([src/accounts.js](src/accounts.js), [src/auth.js](src/auth.js)) [be30b05]

The accounts table is created at start-up:

```sql
CREATE TABLE IF NOT EXISTS accounts (id uuid PRIMARY KEY, email text NOT NULL UNIQUE,
  name text NOT NULL, password_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())
```

| Piece | How |
|---|---|
| Hash format | `scrypt$<salt hex>$<key hex>`; N=16384, r=8, p=1, a 64-byte key, a 16-byte random salt |
| Password rules | 8 to 128 characters. The cap bounds the work an attacker can force per request |
| Verify | recompute, then `crypto.timingSafeEqual` |
| Unknown email | `burnTime()` verifies against a dummy hash, so it takes as long as a wrong password |
| Email check | plain string checks (one `@`, a dotted domain, length limits). No complex regex that a crafted input could make backtrack for seconds (ReDoS) |
| Duplicate email | the `UNIQUE` constraint (Postgres error `23505`) → `409` |

`auth.js` routes: `signup` (`201`, signed in), `signin` (the same `401 "wrong email or
password"` for a malformed email, an unknown one and a wrong password), and `signout`.
Each rotates the session.

The Postgres init script was made **idempotent** at the same time (existing roles and
databases are skipped), so the new `gateway` database could be added to an existing
volume (see [../README.md](../README.md)).

### Step 10 — Behind the Cloudflare Tunnel [6e35bab]

When the shop went on the internet through `cloudflared`, every request arrived from the
tunnel container's address. Rate limits would then count **the whole internet as one
visitor**: five bad back-office logins anywhere would lock everyone out.

The fix: `TRUST_PROXY=uniquelocal` (in compose). Express then takes `req.ip` from
`X-Forwarded-For`, **but only when the request comes from a private address** (the
tunnel). A visitor on the internet cannot fake their IP by sending the header themselves.
A test checks that two visitors behind the proxy get separate limits.

`COOKIE_SECURE=true` makes the cookie HTTPS-only behind the tunnel. Browsers treat
`http://localhost` as secure, so local access keeps working either way. One lesson from
going live: Cloudflare's **Always Use HTTPS** must be on. Without it, `http://` serves
the page, but the browser drops the HTTPS-only cookie and the basket never works
[0e128b4].

### Step 11 — The web UI ([public/](public/))

| File | What it is |
|---|---|
| `index.html` | the shell: header with a kente stripe, nav, a `<main>` the script fills, a live region for toasts, a skip link |
| `app.js` | one ES module (~880 lines): a hash router (`#/`, `#/cart`, `#/checkout`, `#/orders/{id}`, `#/signin`, `#/signup`, `#/account`, `#/admin`), an `api()` helper that adds the CSRF header, and one render function per page |
| `styles.css` | the look; light and dark palettes via `prefers-color-scheme` |
| `favicon.svg` | the brand mark |

Choices, and why:

- **No framework, no build step**: nothing to compile, no front-end dependency tree for
  `npm audit`, and the CSP stays strict.
- **No inline code, no `innerHTML`**: every element is built with DOM APIs through a small
  `h(tag, attrs, …children)` helper, which adds text as text nodes. A product name
  containing `<script>` shows up as those characters; it cannot inject markup.
- **The revenue chart is SVG built in code**, with a "Show as a table" view under it. Status is
  never shown by colour alone (badges carry text) [64cb137].
- The order page **polls** until the order leaves `PENDING_PAYMENT`. The back-office
  refreshes every 5 seconds (it waits while you are typing in a restock field).

Sonar analyses `public/` for bugs and code smells, but it is excluded from coverage: Jest
tests the server, and [scripts/ecommerce-e2e.sh](../../scripts/ecommerce-e2e.sh) drives
the same API end to end ([sonar-project.properties](sonar-project.properties)).

### Step 12 — Tests ([tests/](tests/))

[tests/fakes.js](tests/fakes.js) provides a `FakeRedis` (the handful of commands the store
uses, with a `down` switch to simulate an outage), a `FakePool` (the three account
queries), and fake services. `supertest` sends real HTTP requests to the Express app in
memory.

| File | Groups |
|---|---|
| `app.test.js` (28) | platform (headers, ready, 404s) · session (cookie flags, forged cookies, CSRF) · catalog (stock merge, caching, outages) · cart · checkout and orders (hashed customer ref, others cannot see your order, stock conflicts, rate limit) · back-office (password, rotation, basket survives login, rate limit, dashboard, restock) · errors |
| `auth.test.js` (11) | sign-up, one account per email in any letter case, sign-in with identical answers for wrong/unknown/malformed, the basket kept / emptied, 10 tries a minute, **separate limits per visitor behind a trusted proxy**, orders following the account, salted hashes |
| `services.test.js` (7) | exact requests built, tolerant JSON parsing, `UpstreamError`, the store, `readCookie` |

```bash
cd services/gateway
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm \
  -v "$PWD":/src -w /src node:24-bookworm sh -c 'npm ci && npx jest --coverage'
# 2026-12-15: Tests: 65 passed · Lines 99.45%
```

It leaves `node_modules/` and `coverage/` behind; both are git-ignored.

### Step 13 — The container image ([Dockerfile](Dockerfile))

```dockerfile
FROM node:24-alpine AS deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts      # production deps only; no install scripts run

FROM node:24-alpine
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
ENV NODE_ENV=production PORT=8080
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
USER 10001:10001
HEALTHCHECK CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
```

- `--ignore-scripts`: a dependency's `postinstall` script cannot run during the build (a
  common supply-chain attack path).
- **npm and corepack are deleted** from the runtime image. The app never runs them, and
  every tool left out is one less thing for Trivy to scan or an attacker to use.
- Tests, Jenkinsfile, k8s and reports are kept out by [.dockerignore](.dockerignore).

### Step 14 — Kubernetes manifest ([k8s/deployment.yaml](k8s/deployment.yaml))

The shared pattern: a Deployment `gateway` with a container named `app` (the pipeline's
`kubectl set image` target), a ClusterIP Service on port 80 → 8080, and a default-deny
NetworkPolicy. Non-root UID 10001, read-only root filesystem, all capabilities dropped,
seccomp `RuntimeDefault`, no service-account token. Resources are 128 Mi requested and a
500m / 256 Mi limit, with ephemeral storage [fa21254].

### Step 15 — Wiring it into the shop ([../compose.yaml](../compose.yaml))

```yaml
gateway:
  <<: *hardening
  build: ./gateway
  environment:
    REDIS_URL: redis://:${REDIS_PASSWORD:?…}@redis:6379
    GATEWAY_DB_URL: postgres://gateway:${GATEWAY_DB_PASSWORD:?…}@postgres:5432/gateway
    CATALOG_URL: http://catalog:8080/
    INVENTORY_URL: http://inventory:8080/
    ORDERS_URL: http://orders:8080/
    ADMIN_PASSWORD: ${ADMIN_PASSWORD:?…}
    INTERNAL_API_TOKEN: ${INTERNAL_API_TOKEN:?…}
    COOKIE_SECURE: ${COOKIE_SECURE:-false}
    TRUST_PROXY: uniquelocal
  ports: ["127.0.0.1:8084:8080"]            # the ONLY published service, and only on loopback
  networks: [services, data, edge]          # edge = shared with cloudflared, nothing else
  depends_on: {postgres, redis, catalog, inventory, orders: service_healthy}
```

The gateway starts last, once everything it calls is healthy. `cloudflared` (profile
`tunnel`) sits on `shop-edge` with the gateway only: even if the tunnel container were
compromised, it could reach no other service, database or broker [6e35bab].

### Step 16 — The pipeline ([Jenkinsfile](Jenkinsfile))

The shared 17 stages. What is specific to Node.js:

| Stage | Command | Notes |
|---|---|---|
| Build image | `node:24-bookworm` | `NPM_CONFIG_CACHE` in the workspace (the container runs as the Jenkins UID) |
| 4 Build | `npm ci`, `npm run lint --if-present`, `npm run build --if-present` | `npm ci` installs exactly the lockfile |
| 5 Tests | `npx jest --ci --coverage --coverageReporters=lcov --reporters=default --reporters=jest-junit` | lcov for Sonar, JUnit XML for Jenkins |
| 6 SAST | Semgrep `p/javascript p/typescript` ∥ SonarQube (scanner CLI container) | |
| 8 SCA | `npm audit --omit=dev --audit-level=high` ∥ Trivy FS | Only production dependencies count |

---

## Part 3 — Check it yourself

The gateway is the one service you can reach directly:

```bash
cd services && docker compose up -d --build
xdg-open http://localhost:8084                 # storefront; back-office at #/admin
curl -sI http://localhost:8084/ | grep -iE 'content-security|x-frame|x-content'   # the headers
../scripts/ecommerce-e2e.sh                    # 19 checks through the gateway, like a browser
```

Try the CSRF protection by hand: a change without the token is refused.

```bash
curl -s -c /tmp/jar http://localhost:8084/api/session                     # note csrfToken
curl -s -b /tmp/jar -X DELETE http://localhost:8084/api/cart              # 403: missing or invalid CSRF token
curl -s -b /tmp/jar -X DELETE -H "X-CSRF-Token: <csrfToken>" http://localhost:8084/api/cart   # 200
```

Look inside Redis and the accounts table:

```bash
docker compose exec redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning --scan --pattern "sess:*" | head'
docker compose exec postgres psql -U postgres -d gateway -c 'select email, name, left(password_hash, 20) from accounts'
```

The hashes all start with `scrypt$` followed by a salt that is different for every
account.

Trip a gate on purpose (throwaway branch): add `eval(req.query.code)` to a route, and
Semgrep fails the SAST stage. Or run `npm i lodash@4.17.15`, and `npm audit` fails SCA.

## File map

| File | Created in step |
|---|---|
| `package.json`, `package-lock.json` | 1 |
| `src/server.js` | 2 |
| `src/store.js` | 3 |
| `src/app.js` | 4 |
| `src/session.js` | 5 |
| `src/services.js` | 6 |
| `src/shop.js` | 7 |
| `src/admin.js` | 8 |
| `src/accounts.js`, `src/auth.js` | 9 |
| `TRUST_PROXY` / `COOKIE_SECURE` handling | 10 |
| `public/` | 11 |
| `tests/` | 12 |
| `Dockerfile`, `.dockerignore` | 13 |
| `k8s/deployment.yaml` | 14 |
| `../compose.yaml` (`gateway`, `cloudflared`) | 15 |
| `Jenkinsfile`, `sonar-project.properties` | 16 |
