# orders — .NET 10

Checkout and order state of the Afro Market, in Postgres (database `orders`, EF Core).

- `POST /orders` (`Idempotency-Key` header): prices from catalog, stock held by inventory,
  then the order and two **outbox** rows (`payment.request`, `OrderPlaced`) saved in one
  transaction → `202 PENDING_PAYMENT`.
- The outbox relay publishes to RabbitMQ (publisher confirms) and Kafka (`acks=all`,
  idempotent producer), in order, at least once.
- `orders.payment-results` (RabbitMQ) sets the order `PAID` or `CANCELLED` and queues
  `OrderPaid` / `OrderCancelled`; orders still pending after 10 minutes are cancelled.
- `GET /orders/{id}`, `GET /orders?customerRef=…`, `GET /orders?limit=20`, `GET /orders/stats`
  (back-office figures), `GET /health`, `GET /ready`.

Configuration: `ConnectionStrings__Orders`, `RabbitMQ__Url`, `Kafka__BootstrapServers`,
`Services__Catalog`, `Services__Inventory`.

## Test

```bash
dotnet test    # the real app on SQLite in memory, with fakes for catalog, inventory and the brokers
```
