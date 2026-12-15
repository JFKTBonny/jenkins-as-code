# payments on Kubernetes: how it was built, step by step

> The payments part of running the shop on Kubernetes (2026-12-15). The shared part
> (cluster, Postgres/RabbitMQ, Secrets, the whole-shop commands) is in
> [../../infra/k8s/HOW-IT-WAS-BUILT.md](../../infra/k8s/HOW-IT-WAS-BUILT.md). How the
> service itself was built is in [../HOW-IT-WAS-BUILT.md](../HOW-IT-WAS-BUILT.md).

| | |
|---|---|
| Files | [deployment.yaml](deployment.yaml) (API: Deployment, Service, NetworkPolicy), [worker.yaml](worker.yaml) (**new**: worker Deployment, NetworkPolicy), [kustomization.yaml](kustomization.yaml), [../Jenkinsfile](../Jenkinsfile) (deploy stages) |
| Replicas | API 2, worker 1 |
| API talks to | Postgres only. **Nobody calls it** in the shop (it is the payments read API, for tools and staff) |
| Worker talks to | RabbitMQ (`payment.request` in, `payment.result` out), Postgres |
| Secrets | `payments-secrets` (`PAYMENTS_DB_URL`), `payments-worker-secrets` (`PAYMENTS_DB_URL`, `RABBITMQ_URL`) |

payments is the one service with **two processes from one image**. In compose that is two
services, `payments` and `payments-worker`. On Kubernetes it is two Deployments.

## Step 0 — What was there

Only the API's Deployment + Service from the sample, with no configuration and DNS-only
egress. The worker, the part that actually charges cards in the shop, had no manifest.

## Step 1 — The API: configuration, probes, network rules

```yaml
enableServiceLinks: false
env:
  - {name: PORT, value: "8080"}
envFrom:
  - secretRef: {name: payments-secrets}    # PAYMENTS_DB_URL = postgresql://payments:…@postgres:5432/payments
startupProbe / readinessProbe (/ready) / livenessProbe (/health)
```

NetworkPolicy:

```yaml
policyTypes: ["Ingress", "Egress"]
# No ingress rules: with Ingress in policyTypes, all incoming traffic is denied
egress: DNS · app=postgres → 5432
```

No pod may call the API. Its probes still pass: kubelet probes come from the node, and
NetworkPolicies do not apply to them. Tested from inside the API pod:

```bash
kubectl -n shop exec deploy/payments -- python -c "import socket; s=socket.socket(); s.settimeout(3); s.connect(('rabbitmq', 5672))"
```

| From the payments API to | Result |
|---|---|
| postgres:5432 | open |
| rabbitmq:5672, gateway:80, 1.1.1.1:443 | **blocked (timeout)** |

## Step 2 — The worker: [worker.yaml](worker.yaml)

Same image, another command, its own Secret, its own rules:

```yaml
metadata: {name: payments-worker}
spec:
  replicas: 1          # competing consumers: more would share the queue; the unique key on order_id keeps one charge per order
  template:
    spec:
      containers:
        - name: app                                  # the pipeline's `set image … app=` works for it too
          image: registry.example.com/team/payments:1.0.0
          command: ["python", "-m", "app.worker"]
          envFrom: [{secretRef: {name: payments-worker-secrets}}]
```

**Probes without an HTTP port.** The worker listens on nothing. It touches
`/tmp/payments-worker.alive` every second while its consume loop runs (that already
existed for compose's healthcheck, in `app/worker.py`). The probes check that the file is
recent:

```yaml
readinessProbe / livenessProbe:
  exec:
    command: ["python", "-c", "import os,sys,time; sys.exit(0 if time.time() - os.path.getmtime('/tmp/payments-worker.alive') < 30 else 1)"]
volumes: [{name: tmp, emptyDir: {sizeLimit: 16Mi}}]       # /tmp is writable, the root stays read-only
```

If the loop hangs (for example, RabbitMQ stops answering), the file goes stale and the pod is
restarted.

**Its NetworkPolicy**: no ingress, egress to DNS, Postgres and RabbitMQ. A separate
Secret means the worker gets the RabbitMQ password and the API does not.

```bash
kubectl -n shop exec deploy/payments-worker -- python -c "import socket; s=socket.socket(); s.settimeout(3); s.connect(('catalog', 80))"
```

| From the worker to | Result |
|---|---|
| rabbitmq:5672, postgres:5432 | open |
| catalog:80, redis:6379, kafka:9092 | **blocked** |

[kustomization.yaml](kustomization.yaml) lists both files.

## Step 3 — Run it, and a finding: the API crash-looped on a cold start

```bash
cd services && kubectl apply -k .
kubectl -n shop get pods -l app=payments          # 3 restarts each
kubectl -n shop logs deploy/payments --previous
#   psycopg.OperationalError: … failed to resolve host 'postgres'
```

The API creates its schema at start and exits if the database isn't there. The name
`postgres` only resolves once the Postgres pod is ready. In compose, `depends_on` had hidden
this. The fix is an **init container**, the same one catalog got, so the code is unchanged:

```yaml
initContainers:
  - name: wait-for-postgres
    image: postgres:18-alpine@sha256:160c9d77…        # has pg_isready; same pinned image as the database
    command: ["sh", "-c", "until pg_isready -h postgres -p 5432 -U postgres -d postgres -t 2; do echo waiting for postgres; sleep 2; done"]
    # small requests/limits, and the same hardening as the app container
```

The worker didn't need it: it already retries Postgres and RabbitMQ in its loop. After
re-applying, and again on a fresh cluster: **0 restarts**.

## Step 4 — The pipeline must roll out both

The pipeline deploys with `kubectl set image deployment/payments app=$IMAGE`. That would
leave the worker on the **old** image after every release: the API and the worker would drift
apart. In [../Jenkinsfile](../Jenkinsfile), stages *Deploy to staging* and *Deploy to
production* now do:

```groovy
kubectl -n staging set image deployment/"$APP_NAME" app="$IMAGE"
// The RabbitMQ worker runs the same image (k8s/worker.yaml)
kubectl -n staging set image deployment/"$APP_NAME"-worker app="$IMAGE"
kubectl -n staging rollout status deployment/"$APP_NAME" --timeout=180s
kubectl -n staging rollout status deployment/"$APP_NAME"-worker --timeout=180s
```

These stages run only on `main`. So this change has been checked by reading, not run yet.

## Step 5 — Checks

```bash
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/payments:/src:ro" -w /src --entrypoint checkov \
  santonix/jenkins-agent-devsecops:local -d . --framework dockerfile kubernetes helm terraform --compact --quiet
#   dockerfile: Passed 48, Failed 0 · kubernetes: Passed 172, Failed 0, Skipped 7   (two Deployments)
kubectl kustomize payments/k8s | kubeconform -strict -summary      # Valid: 5
```

In the e2e run, "payments approved it through RabbitMQ: order PAID" and "a declined card cancels
the order (card_declined)" both pass on the cluster.

## Look at it yourself

```bash
kubectl -n shop get deploy payments payments-worker
kubectl -n shop logs -f deploy/payments-worker                  # one line per payment request
kubectl -n shop exec postgres-0 -- psql -U postgres -d payments -c 'select status, reason, count(*) from payments group by 1, 2'
kubectl -n shop exec deploy/payments-worker -- ls -l --time-style=+%T /tmp/payments-worker.alive   # updated every second
kubectl -n shop scale deploy/payments-worker --replicas=2      # two competing consumers on payment.request
```
