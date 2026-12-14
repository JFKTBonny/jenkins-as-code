# catalog — Java 21 / Spring Boot 4

Products, prices and sold counts of the Afro Market, in Postgres (database `catalog`).
Flyway owns the schema and seeds 18 products in six categories. A Kafka consumer (group
`catalog`) reads `orders.events` and adds each `OrderPaid` to the sold counts, once per event.

| Path | What it does |
|---|---|
| `GET /products` | All products; `?category=spices`, `?sort=bestsellers`, or `?ids=a,b` (prices for orders) |
| `GET /products/{id}`, `GET /categories` | One product; the six categories |
| `POST /products`, `PUT /products/{id}` | Admin only: header `X-Admin-Token` = `INTERNAL_API_TOKEN` |
| `GET /health`, `GET /ready` | Liveness; readiness (database reachable) |

Environment: `CATALOG_DB_URL`, `CATALOG_DB_USER`, `CATALOG_DB_PASSWORD`,
`KAFKA_BOOTSTRAP_SERVERS`, `INTERNAL_API_TOKEN`.

## Test

```bash
mvn test    # H2 in PostgreSQL mode runs the real Flyway migrations; the Kafka listener is not started
```
