# inventory — Go

Stock and reservations of the Afro Market, in Postgres (database `inventory`). A reservation
holds stock for an order until its payment answer: `OrderPaid` (Kafka) commits it,
`OrderCancelled` releases it, and after 15 minutes without an answer it expires.
Reservations are all or nothing and can never oversell: the stock update is conditional
(`available >= quantity`) under the row lock, and products are locked in id order.

| Path | What it does |
|---|---|
| `GET /stock`, `GET /stock/{productId}` | `{productId, available, reserved}` |
| `POST /reservations` | `{orderId, items:[{productId, quantity}]}` → `201`, `200` for the same order again, `409` with the short `productId` |
| `POST /stock/{productId}/restock` | `{quantity}`, admin only (`X-Admin-Token`) |
| `GET /health`, `GET /ready` | Liveness; readiness (database reachable) |

Environment: `INVENTORY_DB_URL`, `KAFKA_BOOTSTRAP_SERVERS`, `INTERNAL_API_TOKEN`,
`RESERVATION_TTL` (default `15m`). The schema (`schema.sql`) is applied at start-up.

## Test

```bash
go test -race -cover ./...    # handlers on a fake store; the SQL pinned with a scripted fake DB
```
