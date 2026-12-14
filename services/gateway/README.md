# gateway — Node.js 24 / Express 5

The Afro Market storefront: serves the web UI (`public/`) and the `/api` it calls, keeps
sessions, baskets, a short response cache and rate-limit counters in Redis, shopper
accounts in Postgres (database `gateway`), and calls catalog, inventory and orders inside
the network. The only service published to the outside.

| Path | What it does |
|---|---|
| `GET /api/session` | Creates the session (cookie `sid`: HttpOnly, SameSite=Strict, Secure behind TLS) and returns the CSRF token |
| `GET /api/categories`, `GET /api/products?category=&sort=bestsellers` | Catalog (cached 30 s) with stock merged in (cached 5 s) |
| `GET /api/cart`, `PUT /api/cart/items/{productId}`, `DELETE /api/cart` | The basket (Redis, 7 days) |
| `POST /api/checkout` | `{paymentToken, shipping:{name,city,country}}` + `Idempotency-Key` → `202` order |
| `GET /api/orders`, `GET /api/orders/{id}` | The shopper's own orders only (others answer 404): the account's when signed in, otherwise this browser's |
| `POST /api/auth/signup` | `{name, email, password}` → `201`, signed in; `409` if the email is taken |
| `POST /api/auth/signin`, `POST /api/auth/signout` | Same `401` for an unknown email and a wrong password; signing out starts an empty session |
| `POST /api/admin/login`, `/logout` | Back-office login (`ADMIN_PASSWORD`); the session id is rotated |
| `GET /api/admin/dashboard`, `POST /api/admin/restock` | Back-office figures and restocking |

Every `POST`/`PUT`/`DELETE` needs the `X-CSRF-Token` header. Rate limits: 300 API calls a
minute per IP, 10 checkouts a minute per session, 10 sign-ins/sign-ups and 5 back-office
logins a minute per IP.

Accounts: passwords (8 to 128 characters) are hashed with scrypt (Node's built-in crypto,
random salt per password); an unknown email costs the same hashing time as a wrong password,
so response times do not reveal who has an account. Signing in or up changes the session id
and keeps the basket. Orders are filed under a hash of the account id, so a shopper sees the
same orders on every device; guests keep theirs per browser.

Environment: `REDIS_URL`, `GATEWAY_DB_URL`, `CATALOG_URL`, `INVENTORY_URL`, `ORDERS_URL`
(required), `ADMIN_PASSWORD`, `INTERNAL_API_TOKEN`, `COOKIE_SECURE` (`true` behind HTTPS),
`TRUST_PROXY` (Express "trust proxy": e.g. `uniquelocal` behind the Cloudflare tunnel, so
rate limits count visitors, not the proxy).

## Test

```bash
npm ci && npx jest --coverage     # fakes for Redis, Postgres and the services: no infrastructure needed
```

Run the whole shop with `docker compose up` in `services/` (see `../README.md`).
