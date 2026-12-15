# orders on Kubernetes: how it was built, step by step

> The orders part of running the shop on Kubernetes (2026-12-15). The shared part
> (cluster, Postgres/RabbitMQ/Kafka, Secrets, the whole-shop commands) is in
> [../../infra/k8s/HOW-IT-WAS-BUILT.md](../../infra/k8s/HOW-IT-WAS-BUILT.md). How the
> service itself was built is in [../HOW-IT-WAS-BUILT.md](../HOW-IT-WAS-BUILT.md).

| | |
|---|---|
| Files | [deployment.yaml](deployment.yaml) (Deployment, Service, NetworkPolicy), [kustomization.yaml](kustomization.yaml) |
| Replicas | **1**, on purpose (Step 2) |
| Talks to | Postgres (`orders`), RabbitMQ (`payment.request` / `payment.result`), Kafka (publishes `orders.events`), catalog and inventory over HTTP |
| Called by | gateway |
| Secret | `orders-secrets`: `ConnectionStrings__Orders`, `RabbitMQ__Url` |

orders has the most connections in the shop: four kinds of outgoing traffic, each one a
NetworkPolicy rule.

## Step 0 — What was there

The sample's hardened Deployment (2 replicas) + Service, without configuration, and a
NetworkPolicy with only DNS out. Kept: the names (`orders`, container `app`), the hardening,
and the image `registry.example.com/team/orders`.

## Step 1 — Configuration: .NET's double underscore

ASP.NET Core reads `Section__Key` environment variables as `Section:Key`, so the settings
that `appsettings.json` holds in sections map one to one:

```yaml
enableServiceLinks: false
env:
  - {name: PORT, value: "8080"}
  - {name: Kafka__BootstrapServers, value: "kafka:9092"}
  - {name: Services__Catalog, value: "http://catalog/"}      # the Service on port 80
  - {name: Services__Inventory, value: "http://inventory/"}
envFrom:
  - secretRef: {name: orders-secrets}
#   ConnectionStrings__Orders = Host=postgres;Port=5432;Database=orders;Username=orders;Password=…
#   RabbitMQ__Url             = amqp://<user>:<password>@rabbitmq:5672/shop
```

Both secrets contain a password, so `create-secrets.sh` builds them whole. It refuses
passwords with characters that would need escaping in a URL or connection string.

## Step 2 — One replica, and why

The sample had `replicas: 2`. For orders that would be wrong today:

```yaml
# The outbox relay (a background loop in every pod) reads unsent rows and publishes them.
# It does not claim rows yet (SELECT … FOR UPDATE SKIP LOCKED), so two replicas
# would both publish the same events.
replicas: 1
```

Consumers would survive duplicates (inventory and catalog ignore events they have already
applied), but every payment request would be sent twice. Going to 2 replicas is a code
change first. It is listed in the README's Known gaps.

## Step 3 — Probes

```yaml
startupProbe:   /health every 5 s, up to 36 times    # EF Core migrations run at start
readinessProbe: /ready                               # Postgres answers
livenessProbe:  /health
```

orders retries Postgres, RabbitMQ and Kafka in its code, so it needed no init container.
It started with 0 restarts on every cold start.

## Step 4 — The NetworkPolicy: one rule per arrow

```yaml
ingress:  from app=gateway → TCP 8080
egress:
  - DNS (UDP/TCP 53)
  - app=postgres → 5432
  - app=rabbitmq → 5672
  - app=kafka    → 9092
  - app=catalog, app=inventory → 8080    # the container port: policies see pod ports, not Service ports
```

That last comment matters. orders calls `http://catalog/` on port **80**, but the policy must
allow **8080**, because NetworkPolicies apply after the Service has translated the address
to a pod.

The other side has to agree. Postgres, RabbitMQ, Kafka, catalog and inventory each list
`app: orders` in their own ingress rules. Tested from a pod with no such label:
`orders:80` → **blocked**.

## Step 5 — See the whole flow on the cluster

```bash
cd services && kubectl apply -k .
kubectl -n shop port-forward svc/gateway 8085:80 &
SHOP_URL=http://127.0.0.1:8085 ../scripts/ecommerce-e2e.sh      # All 19 checks passed
```

Then look at what orders did:

```bash
# EF Core keeps the C# names: quote the columns
kubectl -n shop exec postgres-0 -- psql -U postgres -d orders -c 'select "Status", count(*) from orders group by 1'
kubectl -n shop exec postgres-0 -- psql -U postgres -d orders \
  -c 'select "Topic", "SentAt" is not null as sent, "Attempts" from outbox order by "CreatedAt" desc limit 6'
#   orders.events   | t | 1
#   payment.request | t | 1          ← every event published once, on the first attempt
```

This outbox query was also the first clue in the inventory bug: orders had sent everything,
so the fault had to be on the consumer side. See
[inventory's file](../../inventory/k8s/HOW-IT-WAS-BUILT.md).

## Step 6 — Checks

```bash
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/orders:/src:ro" -w /src --entrypoint checkov \
  santonix/jenkins-agent-devsecops:local -d . --framework dockerfile kubernetes helm terraform --compact --quiet
#   dockerfile: Passed 65, Failed 0 · kubernetes: Passed 86, Failed 0, Skipped 4
kubectl kustomize orders/k8s | kubeconform -strict -summary       # Valid: 3
```

## Look at it yourself

```bash
kubectl -n shop logs -f deploy/orders                             # outbox relay and payment results
kubectl -n shop port-forward svc/rabbitmq 15672:15672             # RabbitMQ UI: queues payment.request / payment.result
kubectl -n shop exec kafka-0 -- /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 \
  --topic orders.events --from-beginning --max-messages 5 --property print.key=true
```
