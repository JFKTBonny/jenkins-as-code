# gateway — Node.js 24 / Express 5

The Afro Market storefront: serves the web UI (`public/`) and the `/api` it calls, keeps
sessions, baskets, a short response cache and rate-limit counters in Redis, and calls
catalog, inventory and orders inside the network. The only service published to the outside.

| Path | What it does |
|---|---|
| `GET /api/session` | Creates the session (cookie `sid`: HttpOnly, SameSite=Strict, Secure behind TLS) and returns the CSRF token |
| `GET /api/categories`, `GET /api/products?category=&sort=bestsellers` | Catalog (cached 30 s) with stock merged in (cached 5 s) |
| `GET /api/cart`, `PUT /api/cart/items/{productId}`, `DELETE /api/cart` | The basket (Redis, 7 days) |
| `POST /api/checkout` | `{paymentToken, shipping:{name,city,country}}` + `Idempotency-Key` → `202` order |
| `GET /api/orders`, `GET /api/orders/{id}` | The session's own orders only (others answer 404) |
| `POST /api/admin/login`, `/logout` | Back-office login (`ADMIN_PASSWORD`); the session id is rotated |
| `GET /api/admin/dashboard`, `POST /api/admin/restock` | Back-office figures and restocking |

Every `POST`/`PUT`/`DELETE` needs the `X-CSRF-Token` header. Rate limits: 300 API calls a
minute per IP, 10 checkouts a minute per session, 5 logins a minute per IP.
Environment: `REDIS_URL`, `CATALOG_URL`, `INVENTORY_URL`, `ORDERS_URL` (required),
`ADMIN_PASSWORD`, `INTERNAL_API_TOKEN`, `COOKIE_SECURE`.

## Test

```bash
npm ci && npx jest --coverage     # fakes for Redis and the services: no infrastructure needed
```

Run the whole shop with `docker compose up` in `services/` (see `../README.md`).
