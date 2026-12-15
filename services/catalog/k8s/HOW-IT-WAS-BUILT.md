# catalog on Kubernetes: how it was built, step by step

> The catalog's part of running the shop on Kubernetes (2026-12-15). The shared part
> (cluster, Postgres/Kafka, Secrets, the whole-shop commands) is in
> [../../infra/k8s/HOW-IT-WAS-BUILT.md](../../infra/k8s/HOW-IT-WAS-BUILT.md). How the
> service itself was built is in [../HOW-IT-WAS-BUILT.md](../HOW-IT-WAS-BUILT.md).

| | |
|---|---|
| Files | [deployment.yaml](deployment.yaml) (Deployment, Service, NetworkPolicy), [kustomization.yaml](kustomization.yaml) |
| Replicas | 2 |
| Talks to | Postgres (`catalog` database), Kafka (`orders.events`, consumer group `catalog`) |
| Called by | gateway, orders (port 80 → container 8080) |
| Secret | `catalog-secrets`: `CATALOG_DB_PASSWORD`, `INTERNAL_API_TOKEN` |

## Step 0 — What was there

`deployment.yaml` came from the original sample: a hardened Deployment (UID 10001,
read-only root, no capabilities, seccomp) and a Service. It was made for `kubectl set image`
from the pipeline, but it could not run the catalog:

- no database URL, no Kafka address, no admin token: Spring Boot would fail at start;
- probes only on `/health`, so a pod with no database would still receive traffic;
- the NetworkPolicy allowed **anyone** in on 8080, and **only DNS** out, so Postgres and
  Kafka were blocked.

What stayed: the names `catalog` and container `app` (the pipeline's `kubectl set image
deployment/catalog app=<image>` depends on them), the hardening, and
`registry.example.com/team/catalog` as the image.

## Step 1 — Configuration: plain values and a Secret

The variables are the same ones compose sets, written for in-cluster names:

```yaml
enableServiceLinks: false                 # no CATALOG_PORT=tcp://… variables injected by Kubernetes
env:
  - {name: PORT, value: "8080"}
  - {name: CATALOG_DB_URL, value: "jdbc:postgresql://postgres:5432/catalog"}
  - {name: CATALOG_DB_USER, value: catalog}
  - {name: KAFKA_BOOTSTRAP_SERVERS, value: "kafka:9092"}
envFrom:
  - secretRef: {name: catalog-secrets}    # CATALOG_DB_PASSWORD, INTERNAL_API_TOKEN
```

Only the password and the token are secret, so only they go in the Secret. The Secret is
made by `infra/k8s/create-secrets.sh` from the same `services/.env` compose uses.

## Step 2 — Three probes instead of one

```yaml
startupProbe:   {httpGet: {path: /health, port: http}, periodSeconds: 5, failureThreshold: 36}   # up to 3 min
readinessProbe: {httpGet: {path: /ready,  port: http}, periodSeconds: 10}                        # DB answers?
livenessProbe:  {httpGet: {path: /health, port: http}, periodSeconds: 20}
```

The JVM, Flyway and the Kafka listener take 20–40 s to start on a busy node. The startup
probe gives them up to 3 minutes before liveness can restart the pod. `/ready` checks
the database, so a pod that loses Postgres stops getting traffic but is not killed.

## Step 3 — The NetworkPolicy follows the arrows

```yaml
ingress:  from app=gateway, app=orders  → TCP 8080
egress:   DNS (53) · app=postgres → 5432 · app=kafka → 9092
```

Tested from a pod with another label (`np-tester`): `catalog:80` → **blocked (timeout)**.

## Step 4 — Run it, and a finding: 3 restarts on a cold start

```bash
cd services
kubectl apply -k .
kubectl -n shop get pods -l app=catalog
#   catalog-…   1/1   Running   3 (40s ago)
kubectl -n shop logs deploy/catalog --previous | grep -m1 -i flyway
#   … flywayInitializer … Unable to obtain connection from database
```

Spring Boot runs Flyway **before** it starts serving, and exits if the database can't be
reached. The name `postgres` only resolves once the Postgres pod is Ready (it is a
headless Service), so on an empty cluster catalog came up first, failed, and was restarted
with back-off until Postgres was ready. In compose, `depends_on: service_healthy` had hidden
this.

**Fix: an init container**, the Kubernetes version of `depends_on`. The app code did not
change:

```yaml
initContainers:
  - name: wait-for-postgres
    image: postgres:18-alpine@sha256:160c9d77…   # same pinned image as the database: it has pg_isready
    command: ["sh", "-c", "until pg_isready -h postgres -p 5432 -U postgres -d postgres -t 2; do echo waiting for postgres; sleep 2; done"]
    resources: {requests: {cpu: 10m, memory: 16Mi, ephemeral-storage: 8Mi}, limits: {cpu: 100m, memory: 64Mi, ephemeral-storage: 16Mi}}
    securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, capabilities: {drop: ["ALL"]}}
```

`pg_isready` only asks whether the server accepts connections, so it needs no password.
The init container has the same hardening as the app (Pod Security "restricted" and
Checkov check init containers too).

```bash
kubectl apply -k .                                     # rolls catalog with the init container
kubectl -n shop logs deploy/catalog -c wait-for-postgres
#   waiting for postgres
#   postgres:5432 - accepting connections
```

On a fresh cluster: **0 restarts**.

## Step 5 — Checks

```bash
# the pipeline's Checkov stage, run locally in the same agent image
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/catalog:/src:ro" -w /src --entrypoint checkov \
  santonix/jenkins-agent-devsecops:local -d . --framework dockerfile kubernetes helm terraform --compact --quiet
#   dockerfile: Passed 53, Failed 0 · kubernetes: Passed 86, Failed 0, Skipped 4

kubectl kustomize catalog/k8s | kubeconform -strict -summary      # Valid: 3
kubectl apply -n shop -k catalog/k8s --dry-run=server             # the folder still applies on its own
```

The 4 skips, each with its reason in the annotations: CKV_K8S_21 (namespace from `-n`),
CKV_K8S_43 on the app container and on the Deployment (the pipeline sets the image and signs
it with cosign), and CKV_K8S_35 (configuration comes from environment variables; see the
infra file, Step 4).

## Look at it yourself

```bash
kubectl -n shop get deploy,pods,svc,netpol -l app=catalog
kubectl -n shop logs deploy/catalog | grep 'partitions assigned'     # the Kafka partitions it consumes
kubectl -n shop exec postgres-0 -- psql -U postgres -d catalog -c 'select name, sold_count from products order by sold_count desc limit 5'
kubectl -n shop exec postgres-0 -- psql -U postgres -d catalog -c 'select version, description from flyway_schema_history'
kubectl -n shop rollout restart deploy/catalog && kubectl -n shop rollout status deploy/catalog   # zero-downtime: 2 replicas
```
