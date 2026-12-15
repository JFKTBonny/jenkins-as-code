# The Afro Market on Kubernetes: how it was built, step by step

> **What this file is.** A build log for running the whole shop on Kubernetes: the shared
> infrastructure (Postgres, Redis, RabbitMQ, Kafka), the Secrets, the network rules, and
> the commands used to build and test it all on a local kind cluster, in the order they
> were run, with their real output (2026-12-15). Each service has its own file for its
> part: [gateway](../../gateway/k8s/HOW-IT-WAS-BUILT.md) ·
> [catalog](../../catalog/k8s/HOW-IT-WAS-BUILT.md) ·
> [inventory](../../inventory/k8s/HOW-IT-WAS-BUILT.md) ·
> [orders](../../orders/k8s/HOW-IT-WAS-BUILT.md) ·
> [payments](../../payments/k8s/HOW-IT-WAS-BUILT.md).
>
> The starting point was the compose file ([../../compose.yaml](../../compose.yaml)), which
> already runs the shop end to end, and five `k8s/deployment.yaml` files that could only
> deploy each service on its own: no database settings, no Secrets, and a NetworkPolicy
> that allowed DNS and nothing else out.

**Result:** 33 Kubernetes objects. `kubectl apply -k services/` brings the shop from an empty
cluster to ready in about 2 minutes, with 0 restarts. The 19 end-to-end checks pass
against it. Pod Security "restricted" is enforced, and every NetworkPolicy was tested to
block what it should.

---

## Part 1 — The ideas behind it

### From compose to Kubernetes

| In compose | On Kubernetes | Why it changes |
|---|---|---|
| a `service:` that runs the app | a **Deployment** (+ a **Service** for a stable name) | A Deployment keeps N identical, interchangeable pods running and replaces them one by one on update |
| a `service:` with a volume (Postgres…) | a **StatefulSet** + a **headless Service** + a **PersistentVolumeClaim** | Each pod gets a stable name (`postgres-0`) and its own disk that follows it across restarts |
| the one-shot `kafka-init` | a **Job** | Runs to completion, retried on failure |
| `.env` + `${VAR:?}` | **Secrets** (one per service) | Stored by the API server, readable only by the pods that mount them |
| `depends_on: {condition: service_healthy}` | *(nothing)* → retries, **init containers**, **probes** | Kubernetes starts everything at once. Each app must wait or retry on its own (Steps 9–10 show what that revealed) |
| `healthcheck:` | **startup**, **readiness** and **liveness probes** | Three different questions: has it started? may it receive traffic? is it stuck? |
| networks `shop-data` (`internal: true`), `shop-edge` | **NetworkPolicies** | One rule per arrow of the architecture, enforced per pod, not per network |
| `read_only`, `cap_drop`, `user:` | `securityContext` + **Pod Security Admission** | The namespace refuses any pod that is not hardened |

### Words used below

| Word | Meaning |
|---|---|
| **kind** | "Kubernetes in Docker": a whole cluster in one container. Its network plugin (kindnet) enforces NetworkPolicies, so the rules are tested, not just applied |
| **Kustomize** | Built into `kubectl` (`-k`). Lists which manifests make up the shop, sets the namespace, and swaps images, without templates |
| **Headless Service** | `clusterIP: None`: the name resolves straight to the pod's IP. Used for StatefulSets; Kafka needs it because it advertises its own address to clients |
| **Pod Security Admission (PSA)** | A namespace label. With `restricted`, the API server refuses any pod that could run as root, keep a capability, escalate privileges or skip seccomp |
| **Startup / readiness / liveness** | *Startup*: give a slow app time before the other probes count. *Readiness* (`/ready`: the database answers): send traffic or not. *Liveness* (`/health`): restart if it stops answering |
| **Default deny** | A NetworkPolicy that lists `Ingress` and `Egress` in `policyTypes` blocks everything not explicitly allowed |

```mermaid
flowchart LR
  pf([port-forward / cloudflared]) --> gw[gateway x2]
  gw --> r[(redis-0)]
  gw --> pg[(postgres-0)]
  gw --> cat[catalog x2] & inv[inventory x2] & ord[orders x1]
  ord --> cat & inv
  cat & inv & ord --> pg
  cat & inv & ord <--> k{{kafka-0}}
  ord <--> mq{{rabbitmq-0}}
  wk[payments-worker] <--> mq
  wk --> pg
  pay[payments API x2] --> pg
  job[kafka-init Job] --> k
```

Every arrow is a NetworkPolicy rule. Anything not drawn is blocked.

---

## Part 2 — The build, step by step

### Step 1 — Look at what was already there

```bash
for t in kubectl k3d kind minikube helm kustomize checkov yamllint kubeconform; do printf '%s: ' $t; command -v $t || echo -; done
kind get clusters ; kubectl config get-contexts
```

kind 0.33, kubectl 1.37, kustomize, kubeconform and yamllint were installed, and Checkov
came from the pipeline's agent image (`santonix/jenkins-agent-devsecops:local`, Checkov
3.4.14). One kind cluster, `gitops-lab` (ArgoCD), already existed. To leave it and your
current kubectl context alone, the new cluster got **its own name and its own kubeconfig
file** (Step 6).

### Step 2 — Check the infrastructure images run hardened, before writing YAML

The "restricted" profile and Checkov want, for every container: a non-root user with a high
UID, no capabilities and a read-only root filesystem. In compose, Kafka and RabbitMQ could
not be read-only, because their images write config at start. So each image was first tried
in plain Docker, read-only, as UID 10001, with a writable `tmpfs` only where needed:

```bash
docker run --rm --entrypoint sh apache/kafka:4.1.1 -c 'cat /etc/kafka/docker/configure /etc/kafka/docker/launch'
#   → the final config is rendered from /etc/kafka/docker into /opt/kafka/config at every start

docker run -d --name ro-kafka --read-only --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /opt/kafka/config --tmpfs /opt/kafka/logs --tmpfs /tmp --tmpfs /var/lib/kafka/data \
  -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller ... apache/kafka:4.1.1
docker run -d --name ro-pg  --read-only --user 10001:10001 --cap-drop ALL \
  --tmpfs /tmp --tmpfs /var/run/postgresql --tmpfs /var/lib/postgresql -e POSTGRES_PASSWORD=pw postgres:18-alpine
docker run -d --name ro-redis --read-only --user 10001:10001 --cap-drop ALL --tmpfs /data redis:8-alpine redis-server --requirepass pw
docker run -d --name ro-rmq --read-only --user 10001:10001 --cap-drop ALL --hostname rabbitmq \
  --tmpfs /tmp --tmpfs /var/lib/rabbitmq -e RABBITMQ_DEFAULT_USER=u -e RABBITMQ_DEFAULT_PASS=p rabbitmq:4.2-management-alpine
```

All four started and answered (`kafka-topics.sh --list`, `pg_isready`, `PONG`,
`check_port_connectivity`). So on Kubernetes **all four run read-only as UID 10001**, which
is stricter than compose. One detail found here: `pg_isready` says `no attempt` without a
user name when the UID has no `/etc/passwd` entry. The probes therefore use
`pg_isready -U postgres -d postgres -h 127.0.0.1`.

Then the images were **pinned by digest**, so the cluster always runs exactly the image
that was tested (Checkov CKV_K8S_43):

```bash
docker inspect -f '{{range .RepoDigests}}{{.}} {{end}}' postgres:18-alpine
# postgres@sha256:160c9d77c84f677c94b26bd4756374f9e5a482a2d225b727776e4d8ad864bf58
```

and Kafka got a fixed cluster id (not a secret):

```bash
docker run --rm --entrypoint /opt/kafka/bin/kafka-storage.sh apache/kafka:4.1.1 random-uuid   # Nv2eltHUTZizINTagHacdg
```

### Step 3 — The infrastructure manifests (this folder)

| File | Objects | Notes |
|---|---|---|
| [namespace.yaml](namespace.yaml) | Namespace `shop` | `pod-security.kubernetes.io/enforce: restricted` (+ `warn`, `audit`) |
| [postgres.yaml](postgres.yaml) | headless Service, StatefulSet (1 Gi PVC), NetworkPolicy | The init script is mounted from the ConfigMap `postgres-init` (Step 5). SCRAM on every TCP connection, as in compose |
| [redis.yaml](redis.yaml) | headless Service, StatefulSet (256 Mi PVC), NetworkPolicy | Same flags as compose: AOF, 96 MB, `allkeys-lru` |
| [rabbitmq.yaml](rabbitmq.yaml) | headless Service, StatefulSet (512 Mi PVC), NetworkPolicy | vhost `shop`. The services declare the exchanges and queues themselves |
| [kafka.yaml](kafka.yaml) | headless Service, StatefulSet (1 Gi PVC), Job `kafka-init`, 2 NetworkPolicies | KRaft single node; `emptyDir` on `/opt/kafka/config` and `/opt/kafka/logs` keeps the root read-only |
| [cloudflared.yaml](cloudflared.yaml) | Deployment, NetworkPolicy | Optional, not in the kustomization (Step 13) |
| [kustomization.yaml](kustomization.yaml) | | Lists the files above, except cloudflared |

Every pod spec has these, and each line is there for a reason:

```yaml
automountServiceAccountToken: false   # no Kubernetes API token inside the pod: nothing here calls the API
enableServiceLinks: false             # see below
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  fsGroup: 10001                      # the volumes are writable by that group
  seccompProfile: {type: RuntimeDefault}
containers:
  - securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, capabilities: {drop: ["ALL"]}}
    resources: {requests: …, limits: …}   # CPU, memory and ephemeral storage
```

**`enableServiceLinks: false` matters a lot for two of them.** By default Kubernetes injects
`<SERVICE>_PORT=tcp://10.96.x.x:9092`-style variables for every Service into every pod.
The Kafka image turns **every `KAFKA_*` variable into a broker setting**, and RabbitMQ
reads `RABBITMQ_*` variables. A Service named `kafka` would inject `KAFKA_PORT=…` and
quietly break the broker's config. The flag is set on every pod in the shop.

The Kafka controller votes with itself over loopback (`1@localhost:9093`), and the broker
advertises `PLAINTEXT://kafka:9092`. Because the `kafka` Service is headless, that name is
the broker pod's own IP.

### Step 4 — The Secrets: [create-secrets.sh](create-secrets.sh)

The passwords already live in `services/.env` (git-ignored) for compose, so the script
reads that same file, and there is one place to change a password. It creates **one Secret
per consumer**, holding only what that consumer needs:

| Secret | Keys | Used by |
|---|---|---|
| `postgres-secrets` | `POSTGRES_PASSWORD` + the five service DB passwords | postgres (the init script creates the roles) |
| `redis-secrets` | `REDIS_PASSWORD` | redis |
| `rabbitmq-secrets` | `RABBITMQ_DEFAULT_USER`, `RABBITMQ_DEFAULT_PASS` | rabbitmq |
| `catalog-secrets` | `CATALOG_DB_PASSWORD`, `INTERNAL_API_TOKEN` | catalog |
| `inventory-secrets` | `INVENTORY_DB_URL`, `INTERNAL_API_TOKEN` | inventory |
| `orders-secrets` | `ConnectionStrings__Orders`, `RabbitMQ__Url` | orders |
| `payments-secrets` | `PAYMENTS_DB_URL` | payments API |
| `payments-worker-secrets` | `PAYMENTS_DB_URL`, `RABBITMQ_URL` | payments worker |
| `gateway-secrets` | `REDIS_URL`, `GATEWAY_DB_URL`, `ADMIN_PASSWORD`, `INTERNAL_API_TOKEN` | gateway |
| `cloudflared-secrets` | `TUNNEL_TOKEN` (only if `SHOP_TUNNEL_TOKEN` is set) | cloudflared |

How it works, and why:

```bash
# reads KEY=VALUE lines with sed: .env is never executed (no `source`)
get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

# passwords go into URLs and connection strings: refuse characters that would need escaping
[[ "$2" =~ ^[A-Za-z0-9._~-]+$ ]]          # `openssl rand -hex` output always passes

# values reach kubectl on stdin (a file descriptor), never as arguments, so `ps` never shows them;
# create → YAML → apply makes the script safe to re-run (it updates existing Secrets)
kubectl -n "$NAMESPACE" create secret generic "$1" --from-env-file=/dev/stdin --dry-run=client -o yaml \
  | kubectl -n "$NAMESPACE" apply -f -
```

`NAMESPACE` and `KUBECTL` can be overridden, so the same script fills `staging`. Before it
was ever run, it passed `shellcheck -S warning` with the same shellcheck version the repo
pipeline uses (0.10), since that pipeline checks every `services/infra/**/*.sh`.

**About secrets as environment variables.** Checkov's CKV_K8S_35 prefers Secrets mounted as
files: an environment variable can leak through `/proc/<pid>/environ`, crash dumps or child
processes. All five apps read their configuration from the environment (as in compose), so
changing that means code changes in five languages. The check is skipped **with that reason
written in each manifest's annotations**, and "secrets as files" is listed in
[../../README.md](../../README.md) → Known gaps.

### Step 5 — One entry point for the whole shop: [../../kustomization.yaml](../../kustomization.yaml)

```yaml
namespace: shop
resources: [infra/k8s, gateway/k8s, catalog/k8s, inventory/k8s, orders/k8s, payments/k8s]
configMapGenerator:
  - name: postgres-init
    files: [infra/postgres/01-service-databases.sh]
images:
  - {name: registry.example.com/team/gateway, newName: shop/gateway, newTag: local}   # … one per service
patches:   # imagePullPolicy: IfNotPresent for the five app Deployments
```

- **Why it sits in `services/`, not here.** Kustomize refuses to read files outside a
  kustomization's own folder. The Postgres init script is shared with compose
  (`services/infra/postgres/`), and a copy would drift. From `services/` both are in reach.
- **`configMapGenerator`** makes `postgres-init-<hash>` and rewrites the StatefulSet's
  reference to it. Change the script, and the name changes, so Postgres rolls.
- **`images` + `patches`**: the service manifests keep `registry.example.com/team/<app>` and
  `imagePullPolicy: Always` (what staging and production use, and what Checkov wants).
  Only this local entry point swaps them for the images `docker compose build` made, and
  tells the node not to pull them.
- Each service folder got a `kustomization.yaml` of its own, so it can still be applied
  alone (`kubectl apply -n staging -k services/catalog/k8s`).

Check the result without a cluster:

```bash
cd services
kubectl kustomize . > /tmp/shop.yaml && grep '^kind:' /tmp/shop.yaml | sort | uniq -c
#   1 ConfigMap · 6 Deployment · 1 Job · 1 Namespace · 11 NetworkPolicy · 9 Service · 4 StatefulSet  (33)
kubeconform -strict -summary /tmp/shop.yaml
#   Summary: 33 resources found in 1 file - Valid: 33, Invalid: 0, Errors: 0, Skipped: 0
yamllint kustomization.yaml infra/k8s/*.yaml */k8s/*.yaml          # the repo's .yamllint rules
```

### Step 6 — Checkov, exactly as the pipelines run it

Each service pipeline's stage 9 runs Checkov in the service folder. The same command, in
the same agent image, before anything went near a cluster:

```bash
cd services
for d in gateway catalog inventory orders payments infra/k8s; do
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/$d:/src:ro" -w /src --entrypoint checkov \
    santonix/jenkins-agent-devsecops:local -d . --framework dockerfile kubernetes helm terraform --compact --quiet
done
```

| Folder | Kubernetes checks | Skipped (each with a written reason) |
|---|---|---|
| gateway, catalog, inventory, orders | 86 passed, 0 failed | 4 |
| payments (API + worker) | 172 passed, 0 failed | 7 |
| infra/k8s | 522 passed, 0 failed | 14 |

The skips are: CKV_K8S_21 (the namespace comes from kustomize or `-n`), CKV_K8S_43 on the
app images (set by the pipeline, signed with cosign), and CKV_K8S_35 (Step 4).

### Step 7 — A cluster of its own

[kind-cluster.yaml](kind-cluster.yaml) names the cluster `afro-shop`.

```bash
cd services
export KUBECONFIG=~/.kube/afro-shop.kubeconfig      # optional: keeps your current context untouched
kind create cluster --config infra/k8s/kind-cluster.yaml          # 16 s
kubectl get nodes                                                 # afro-shop-control-plane  v1.37.0
```

Without the `KUBECONFIG` line, kind adds the cluster to `~/.kube/config` and **switches your
current context** to `kind-afro-shop`. Switch back with
`kubectl config use-context kind-gitops-lab`.

### Step 8 — Images, namespace, Secrets, shop

```bash
docker compose build                                          # the same images compose runs (BuildKit cache: ~20 s)
kind load docker-image --name afro-shop \
  shop/gateway:local shop/catalog:local shop/inventory:local shop/orders:local shop/payments:local   # ~30 s
kubectl apply -f infra/k8s/namespace.yaml                     # first: the Secrets go into it
infra/k8s/create-secrets.sh                                   # "secret ready: shop/…" x10
kubectl apply -k .                                            # the 33 objects
kubectl -n shop wait --for=condition=complete job/kafka-init --timeout=300s
kubectl -n shop wait --for=condition=available deploy --all --timeout=300s
kubectl -n shop get pods
```

`kubectl apply -k .` printed no `Warning: would violate PodSecurity`: every pod passed the
"restricted" profile on the first try.

### Step 9 — First finding: two services crash-looped on a cold start

On the first run, everything was up after about 70 s, but:

```
catalog-…    1/1  Running  3 restarts
payments-…   1/1  Running  3 restarts
```

```bash
kubectl -n shop logs <payments-pod> --previous   # psycopg.OperationalError: failed to resolve host 'postgres'
kubectl -n shop logs <catalog-pod> --previous    # flywayInitializer: Unable to obtain connection from database
```

The `postgres` name only exists once the Postgres pod is ready. gateway, inventory and
orders retry in their code; **catalog (Flyway at boot) and the payments API (schema at
import) exit instead**. In compose, `depends_on` had hidden this. Kubernetes healed it by
restarting them, with growing back-off.

The fix keeps the code unchanged: an **init container** in those two Deployments, which
waits with the Postgres image's own `pg_isready`, using the same hardening and resource
limits as the app container. Details in the
[catalog](../../catalog/k8s/HOW-IT-WAS-BUILT.md) and
[payments](../../payments/k8s/HOW-IT-WAS-BUILT.md) files. Re-run from scratch: **0 restarts**.

### Step 10 — Second finding: inventory never consumed Kafka (a real bug)

The end-to-end script stopped at check 10: *"stock of …0016 is 3, expected 4"*. The database
showed orders `PAID` and `CANCELLED`, their outbox rows sent, but **both reservations still
`HELD`**. Asking Kafka:

```bash
kubectl -n shop exec kafka-0 -- /opt/kafka/bin/kafka-consumer-groups.sh \
  --bootstrap-server kafka:9092 --describe --group inventory --members
#   … inventory-…-s77jk … #PARTITIONS 0
#   … inventory-…-29fnl … #PARTITIONS 0
```

Both inventory consumers joined the group **before `kafka-init` created the topic** and got
zero partitions, and the Go client (kafka-go) never looked again. A fix in the code, tested
by deleting and re-creating the topic, is told step by step in
[inventory's file](../../inventory/k8s/HOW-IT-WAS-BUILT.md).

It also showed that the e2e script was too trusting. Its check "inventory committed the
reservation" only looked at `available`, which drops as soon as stock is *reserved*, so it
passed with the bug. [scripts/ecommerce-e2e.sh](../../../scripts/ecommerce-e2e.sh) now
also checks, through the back-office, that nothing of the paid order is still `reserved`.
That makes 19 checks on a normal run.

### Step 11 — Third finding: `kubectl apply` reported changes that weren't there

Every `kubectl apply -k .` printed `configured` for six NetworkPolicies:

```bash
kubectl diff -k .          # only the NetworkPolicies differed
kubectl -n shop get netpol redis -o jsonpath='{.spec}'   # no "egress" key at all
```

The API server drops an empty list (`egress: []`), so the stored object never matched the
file. An empty list was not needed anyway: listing `Egress` in `policyTypes` with no rules
already means "deny all". The lines became comments, and `kubectl diff -k .` now reports
nothing. (The StatefulSets still print `configured`, but `kubectl diff` shows no change:
that is a known quirk of `volumeClaimTemplates`, not drift.)

### Step 12 — Prove it: end to end, network rules, Pod Security

**The shop works:**

```bash
kubectl -n shop port-forward svc/gateway 8085:80 &          # 8085: compose may own 8084
SHOP_URL=http://127.0.0.1:8085 ../scripts/ecommerce-e2e.sh
# … ✓ inventory committed the reservation (OrderPaid on Kafka): no shea butter left on hold …
# All 19 checks passed.
```

**The network rules block what they should.** From the payments pods (they have Python),
then from a throwaway pod that no egress rule covers (so only ingress rules can stop it):

```bash
kubectl -n shop exec deploy/payments-worker -- python -c "import socket; s=socket.socket(); s.settimeout(3); s.connect(('catalog',80))"
kubectl -n shop run np-tester --image=shop/payments:local --restart=Never --labels=app=np-tester \
  --overrides='{"spec":{ …restricted securityContext… "command":["sleep","300"] }}'
```

| From | To | Result | Expected |
|---|---|---|---|
| payments-worker | rabbitmq:5672, postgres:5432 | open | open |
| payments-worker | catalog:80, redis:6379, kafka:9092 | blocked (timeout) | blocked |
| payments API | postgres:5432 | open | open |
| payments API | rabbitmq:5672, gateway:80, 1.1.1.1:443 | blocked | blocked |
| np-tester (unknown pod) | gateway:80 | open | open: the front door |
| np-tester | catalog, orders, postgres, redis, rabbitmq, kafka | blocked | blocked |

The payments API allows no ingress at all, yet its probes pass: kubelet health probes come
from the node and are not affected.

**Pod Security refuses an unhardened pod:**

```bash
kubectl -n shop run psa-test --image=shop/payments:local --restart=Never --dry-run=server
# Error from server (Forbidden): … violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false …,
#   unrestricted capabilities …, runAsNonRoot != true …, seccompProfile …
```

**From zero, timed** (delete the cluster, then exactly the commands of Steps 7–8):

```
[13s]  cluster created
[42s]  images loaded
[44s]  namespace + secrets
[45s]  applied
[105s] topic created
[121s] all deployments available     — every app pod: 0 restarts
```

and the e2e script again: **All 19 checks passed**.

### Step 13 — Optional: the Cloudflare Tunnel on Kubernetes

[cloudflared.yaml](cloudflared.yaml) is the same tunnel as compose's `tunnel` profile: a
Deployment (UID 65532, read-only, metrics/readiness on `:2000`). Its NetworkPolicy allows
DNS, the gateway on 8080, and Cloudflare's edge (TCP/UDP 7844, TCP 443) on public
addresses only.

```bash
# SHOP_TUNNEL_TOKEN=… in services/.env (a tunnel of its own), then:
infra/k8s/create-secrets.sh                      # adds cloudflared-secrets
kubectl -n shop apply -f infra/k8s/cloudflared.yaml
kubectl -n shop set env deploy/gateway COOKIE_SECURE=true
# Cloudflare dashboard → the tunnel's Public hostname → service http://gateway:80
```

It was validated (kubeconform, Checkov) but **not run here**: it would put the cluster on
the public hostname that compose's tunnel serves.

### Step 14 — What else changed outside the manifests

| File | Change | Why |
|---|---|---|
| `services/inventory/main.go` | waits for the Kafka topic before joining the group | Step 10 |
| `services/payments/Jenkinsfile` | stages 14 and 17 also `set image` + `rollout status` on `deployment/payments-worker` | The worker runs the same image and would otherwise keep the old one |
| `scripts/ecommerce-e2e.sh` | checks `reserved` after a paid order | Step 10 |
| `services/README.md` | `kubectl apply -n staging -k k8s/` (not `-f`), Kubernetes docs links, Known gaps | `-f k8s/` now fails on `kustomization.yaml`: `no matches for kind "Kustomization"` (tested) |

---

## Part 3 — Day to day

```bash
export KUBECONFIG=~/.kube/afro-shop.kubeconfig   # if you used a separate file
kubectl -n shop get pods,svc,netpol,pvc
kubectl -n shop logs -f deploy/orders
kubectl -n shop exec postgres-0 -- psql -U postgres -l
kubectl -n shop exec kafka-0 -- /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --describe --topic orders.events
kubectl -n shop port-forward svc/rabbitmq 15672:15672      # RabbitMQ UI on http://localhost:15672
kubectl -n shop port-forward svc/gateway 8085:80           # the shop on http://localhost:8085

# after changing a service's code:
docker compose build catalog && kind load docker-image --name afro-shop shop/catalog:local
kubectl -n shop rollout restart deploy/catalog && kubectl -n shop rollout status deploy/catalog

# after changing a password in services/.env:
infra/k8s/create-secrets.sh && kubectl -n shop rollout restart deploy

kubectl delete namespace shop          # the shop and its data (PVCs)
kind delete cluster --name afro-shop   # the whole cluster
```

## Next steps

- **Helm**: turn these manifests into a chart, so staging and production differ by values
  (replicas, image, resources, hostnames) instead of edits.
- **Secrets as files** instead of environment variables (CKV_K8S_35), then an external
  secret store.
- An **Ingress with TLS** instead of `port-forward`.
- **orders > 1 replica** once its outbox relay claims rows (`FOR UPDATE SKIP LOCKED`).

## File map

| File | Step |
|---|---|
| `namespace.yaml`, `postgres.yaml`, `redis.yaml`, `rabbitmq.yaml`, `kafka.yaml`, `kustomization.yaml` | 3 |
| `create-secrets.sh` | 4 |
| `../../kustomization.yaml`, `../../*/k8s/kustomization.yaml` | 5 |
| `kind-cluster.yaml` | 7 |
| `cloudflared.yaml` | 13 |
