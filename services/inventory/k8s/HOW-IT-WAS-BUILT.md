# inventory on Kubernetes: how it was built, step by step

> The inventory's part of running the shop on Kubernetes (2026-12-15). The shared part
> (cluster, Postgres/Kafka, Secrets, the whole-shop commands) is in
> [../../infra/k8s/HOW-IT-WAS-BUILT.md](../../infra/k8s/HOW-IT-WAS-BUILT.md). How the
> service itself was built is in [../HOW-IT-WAS-BUILT.md](../HOW-IT-WAS-BUILT.md).

| | |
|---|---|
| Files | [deployment.yaml](deployment.yaml) (Deployment, Service, NetworkPolicy), [kustomization.yaml](kustomization.yaml), and a fix in [../main.go](../main.go) |
| Replicas | 2 (they share the topic's 3 partitions) |
| Talks to | Postgres (`inventory` database), Kafka (`orders.events`, consumer group `inventory`) |
| Called by | gateway, orders |
| Secret | `inventory-secrets`: `INVENTORY_DB_URL`, `INTERNAL_API_TOKEN` |

**The short story:** the manifest was the easy part. Running on Kubernetes revealed a real bug:
inventory could start before the Kafka topic existed and then **never consume**. Reservations
were never committed or released. The fix is in the code, and the e2e script now catches it.

## Step 0 — What was there

The sample's hardened Deployment + Service, with no configuration, `/health`-only probes, and a
NetworkPolicy that let anyone in and only DNS out. Kept: the names (`inventory`, container
`app`), the hardening, the distroless image running as UID 65532 (Go needs no shell).

## Step 1 — Configuration, probes, network rules

```yaml
enableServiceLinks: false
env:
  - {name: PORT, value: "8080"}
  - {name: KAFKA_BOOTSTRAP_SERVERS, value: "kafka:9092"}
envFrom:
  - secretRef: {name: inventory-secrets}   # INVENTORY_DB_URL (with the password), INTERNAL_API_TOKEN
startupProbe:   /health every 5 s, up to 36 times
readinessProbe: /ready  (pings Postgres)
livenessProbe:  /health
```

The database URL contains the password, so the whole URL is a secret. `create-secrets.sh`
builds it as `postgres://inventory:<password>@postgres:5432/inventory?sslmode=disable`.
TLS inside the cluster is a planned phase.

NetworkPolicy:

```yaml
ingress:  from app=gateway, app=orders → TCP 8080
egress:   DNS · app=postgres → 5432 · app=kafka → 9092
```

No init container was needed: inventory already retries Postgres in its code
(`waiting for postgres (attempt N)` in its logs).

## Step 2 — Run it: everything green… except the stock

```bash
cd services && kubectl apply -k .
kubectl -n shop port-forward svc/gateway 8085:80 &
SHOP_URL=http://127.0.0.1:8085 ../scripts/ecommerce-e2e.sh
#   ✓ … 9 checks …
#   ✗ stock of a0000000-0000-4000-8000-000000000016 is 3, expected 4
```

A declined payment should give the djembe back. Looking at each side:

```bash
kubectl -n shop exec postgres-0 -- psql -U postgres -d orders -c 'select "Status" from orders'     # PAID, CANCELLED: orders did its part
kubectl -n shop exec postgres-0 -- psql -U postgres -d orders -c 'select "Topic", "SentAt" is not null from outbox'   # every event sent
kubectl -n shop exec postgres-0 -- psql -U postgres -d inventory -c 'select order_id, status from reservations'
#   … | HELD
#   … | HELD          ← neither committed nor released
kubectl -n shop exec kafka-0 -- /opt/kafka/bin/kafka-consumer-groups.sh \
  --bootstrap-server kafka:9092 --describe --group inventory --members
#   server@inventory-…-s77jk …  #PARTITIONS 0
#   server@inventory-…-29fnl …  #PARTITIONS 0
```

Both consumers were in the group with **zero partitions**. catalog, in the same cluster, had
all 3.

## Step 3 — Root cause

On Kubernetes everything starts at once. Inventory's pods joined the consumer group at
19:26:40, but the `kafka-init` Job only created `orders.events` at 19:27:00. At join time the
topic had no partitions, so the group leader handed out nothing. **kafka-go's reader does not
look again by default.** In compose, `depends_on: kafka-init: service_completed_successfully`
had always hidden this. A Kafka restart that loses the topic, or a new environment, would do
the same in production.

The first idea was kafka-go's own option, which rebalances when partitions change:

```go
WatchPartitionChanges:  true,
PartitionWatchInterval: 5 * time.Second,
```

**It was tested, not assumed**, and that is how it turned out not to be enough:

```bash
K="kubectl -n shop exec kafka-0 -- /opt/kafka/bin"
$K/kafka-topics.sh --bootstrap-server kafka:9092 --delete --topic orders.events
kubectl -n shop delete job kafka-init && kubectl apply -k .        # re-create the topic
$K/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --describe --group inventory --members
#   #PARTITIONS 0 0      ← still nothing
```

It only watches topics the group already has partitions for. A topic that **did not exist**
when the group formed is not picked up. The option stays, because it is right for partitions
added later, with a comment saying what it does not cover.

## Step 4 — The fix: wait for the topic, then join

[../main.go](../main.go): the Kafka consumer starts only once the topic has partitions. The
HTTP API starts at once, so `/ready` and the stock reads are not held back:

```go
go func() {
    waitForTopic(ctx, cfg.KafkaBrokers[0], "orders.events", 5*time.Second)
    RunConsumer(ctx, store, fetch, 2*time.Second)
}()

func waitForTopic(ctx context.Context, broker, topic string, every time.Duration) {
    dialer := &kafka.Dialer{Timeout: 5 * time.Second}
    for ctx.Err() == nil {
        conn, err := dialer.DialContext(ctx, "tcp", broker)
        if err == nil {
            var partitions []kafka.Partition
            partitions, err = conn.ReadPartitions(topic)
            _ = conn.Close()
            if err == nil && len(partitions) > 0 {
                log.Printf("kafka topic %s ready (%d partitions)", topic, len(partitions))
                return
            }
            if err == nil { err = errors.New("topic does not exist yet") }
        }
        log.Printf("waiting for kafka topic %s: %v", topic, err)
        sleep(ctx, every)                  // the existing helper: returns early on shutdown
    }
}
```

A missing topic is a normal state at start, so it waits instead of exiting. Exiting would
crash-loop and print the same error.

Checked with the pipeline's own Go image:

```bash
cd services/inventory
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e GOPATH=/tmp/gp -e GOCACHE=/tmp/gc -v "$PWD":/src -w /src \
  santonix/ci-golang:local sh -c 'gofmt -l . ; go vet ./... && go test -race -cover ./... && gosec -quiet -exclude-dir=.go ./... && govulncheck ./...'
#   ok  example.com/inventory  coverage: 78.4% of statements
#   No vulnerabilities found.
```

(Coverage went from 81.6 % to 78.4 % because `main()` is not unit-tested. The pipeline's
gate is 70 %.)

## Step 5 — Prove the fix the hard way

Start inventory **with no topic**, then create it, without restarting anything:

```bash
docker compose build inventory && kind load docker-image --name afro-shop shop/inventory:local
$K/kafka-topics.sh --bootstrap-server kafka:9092 --delete --topic orders.events
kubectl -n shop rollout restart deploy/inventory && kubectl -n shop rollout status deploy/inventory
kubectl -n shop logs <inventory-pod> | tail -1
#   waiting for kafka topic orders.events: [3] Unknown Topic Or Partition: …
kubectl -n shop delete job kafka-init && kubectl apply -k .
kubectl -n shop logs <inventory-pod> | tail -1
#   kafka topic orders.events ready (3 partitions)
$K/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --describe --group inventory --members
#   #PARTITIONS 1 2        ← the two pods share the 3 partitions; restarts: 0
```

The HELD reservations from Step 2 were settled by the events waiting in Kafka:

```
ce6b…  RELEASED      f62a…  COMMITTED      djembe: available 4, reserved 0
```

## Step 6 — Make the test catch it next time

The e2e check *"inventory committed the reservation"* had passed **with** the bug. It only
looked at `available`, which drops as soon as stock is reserved. In
[../../../scripts/ecommerce-e2e.sh](../../../scripts/ecommerce-e2e.sh) that line is now
"the stock went down", and a new check reads `reserved` from the back-office dashboard and
expects 0:

```
✓ inventory committed the reservation (OrderPaid on Kafka): no shea butter left on hold
All 19 checks passed.
```

## Step 7 — Checks

```bash
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/inventory:/src:ro" -w /src --entrypoint checkov \
  santonix/jenkins-agent-devsecops:local -d . --framework dockerfile kubernetes helm terraform --compact --quiet
#   dockerfile: Passed 43, Failed 0 · kubernetes: Passed 86, Failed 0, Skipped 4
```

Fresh cluster, from zero: both inventory pods log `kafka topic orders.events ready
(3 partitions)` and have 0 restarts.

## Look at it yourself

```bash
kubectl -n shop logs deploy/inventory | grep -E 'listening|kafka topic'
kubectl -n shop exec kafka-0 -- /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --describe --group inventory
#   per partition: CURRENT-OFFSET, LOG-END-OFFSET, LAG (0 = up to date)
kubectl -n shop exec postgres-0 -- psql -U postgres -d inventory -c 'select status, count(*) from reservations group by 1'
kubectl -n shop scale deploy/inventory --replicas=3     # 3 pods, 1 partition each: the group rebalances
```
