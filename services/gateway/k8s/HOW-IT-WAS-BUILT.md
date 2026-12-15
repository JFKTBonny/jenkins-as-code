# gateway on Kubernetes: how it was built, step by step

> The gateway's part of running the shop on Kubernetes (2026-12-15). The shared part
> (cluster, Postgres/Redis, Secrets, the whole-shop commands) is in
> [../../infra/k8s/HOW-IT-WAS-BUILT.md](../../infra/k8s/HOW-IT-WAS-BUILT.md). How the
> service itself was built is in [../HOW-IT-WAS-BUILT.md](../HOW-IT-WAS-BUILT.md).

| | |
|---|---|
| Files | [deployment.yaml](deployment.yaml) (Deployment, Service, NetworkPolicy), [kustomization.yaml](kustomization.yaml) |
| Replicas | 2 (sessions live in Redis, so any pod can serve any request) |
| Talks to | Redis (sessions, baskets), Postgres (`gateway`: accounts), catalog, inventory, orders |
| Called by | the browser: through `port-forward` locally, or cloudflared |
| Secret | `gateway-secrets`: `REDIS_URL`, `GATEWAY_DB_URL`, `ADMIN_PASSWORD`, `INTERNAL_API_TOKEN` |

The gateway is the shop's **only front door**. It is the only pod that others may reach
from anywhere, and the only one that reaches all three backends.

## Step 0 — What was there

The sample's hardened Deployment + Service, with no configuration and DNS-only egress. Kept:
the names (`gateway`, container `app`), the hardening, the image
`registry.example.com/team/gateway`, and the Service on port 80 → 8080.

## Step 1 — Configuration

```yaml
enableServiceLinks: false
env:
  - {name: PORT, value: "8080"}
  - {name: CATALOG_URL,   value: "http://catalog/"}       # Kubernetes Services, port 80
  - {name: INVENTORY_URL, value: "http://inventory/"}
  - {name: ORDERS_URL,    value: "http://orders/"}
  - {name: COOKIE_SECURE, value: "false"}
  - {name: TRUST_PROXY,   value: uniquelocal}
envFrom:
  - secretRef: {name: gateway-secrets}
```

Two values need explaining:

- **`COOKIE_SECURE: "false"`**: locally the shop is reached over plain HTTP
  (`port-forward`), and a browser drops a `Secure` cookie on HTTP, so nobody could sign in.
  Behind HTTPS (cloudflared, an Ingress with TLS) it must be `true`:
  `kubectl -n shop set env deploy/gateway COOKIE_SECURE=true`. The same rule as compose.
- **`TRUST_PROXY: uniquelocal`**: Express trusts `X-Forwarded-*` headers only from private
  addresses (pod IPs, cloudflared). The per-client rate limits then see the real client and
  not the proxy, and nobody on the internet can fake the header.

The four secrets go to the gateway only. Only it has the Redis password, and only it has
the admin password.

## Step 2 — Probes

```yaml
startupProbe:   /health every 5 s, up to 36 times
readinessProbe: /ready      # Redis and Postgres answer
livenessProbe:  /health
```

The gateway retries Redis and Postgres in its code, so it needed no init container: 0
restarts on every cold start.

## Step 3 — The NetworkPolicy: open in, narrow out

```yaml
ingress:
  - ports: [{protocol: TCP, port: 8080}]          # from anywhere: the front door
egress:
  - DNS (UDP/TCP 53)
  - app=redis    → 6379
  - app=postgres → 5432
  - app=catalog, app=inventory, app=orders → 8080
```

The gateway is the only pod with an open ingress. Redis allows `app: gateway` and **nothing
else**, so a compromised backend cannot read sessions.

Tested from a throwaway pod with an unknown label (the full command is in the infra file,
Step 12):

| From an unknown pod to | Result |
|---|---|
| gateway:80 | open |
| catalog, orders, postgres, redis, rabbitmq, kafka | **blocked (timeout)** |

## Step 4 — Reach it, and run the whole shop through it

```bash
cd services && kubectl apply -k .
kubectl -n shop port-forward svc/gateway 8085:80 &        # 8085: compose's shop may own 8084
curl -s localhost:8085/ready                              # {"status":"READY"}
SHOP_URL=http://127.0.0.1:8085 ../scripts/ecommerce-e2e.sh
```

```
✓ session started (HttpOnly cookie + CSRF token)
✓ a change without the CSRF token is refused
… sign up, sign in on a second browser, back-office …
All 19 checks passed.
```

The script plays a real browser, so every check passes through the gateway. It reads
`ADMIN_PASSWORD` from `services/.env` for the back-office checks.

**Any pod serves any session.** `port-forward` sticks to one pod, so this was tested by
forwarding to each pod in turn with the same cookie:

```bash
curl -c jar -b jar localhost:8085/api/session                     # + PUT /api/cart/items/… with the CSRF token
kubectl -n shop port-forward pod/gateway-…-ltp22 8085:8080 &
curl -b jar localhost:8085/api/cart        # {"count":1}
kubectl -n shop port-forward pod/gateway-…-z52tt 8085:8080 &
curl -b jar localhost:8085/api/cart        # {"count":1}   ← same basket from the other pod: it lives in Redis
```

## Step 5 — On the internet: cloudflared

[../../infra/k8s/cloudflared.yaml](../../infra/k8s/cloudflared.yaml) runs the tunnel in the
cluster. It is the only pod with egress to the internet (Cloudflare's ports only), plus
the gateway on 8080. The public hostname's service is then `http://gateway:80`, and
`COOKIE_SECURE=true`, because the browser sees HTTPS. Validated, not run here (it would
take over the hostname the compose tunnel serves).

## Step 6 — Checks

```bash
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/gateway:/src:ro" -w /src --entrypoint checkov \
  santonix/jenkins-agent-devsecops:local -d . --framework dockerfile kubernetes helm terraform --compact --quiet
#   dockerfile: Passed 48, Failed 0 · kubernetes: Passed 86, Failed 0, Skipped 4
kubectl kustomize gateway/k8s | kubeconform -strict -summary       # Valid: 3
```

## Look at it yourself

```bash
kubectl -n shop logs -f deploy/gateway
kubectl -n shop exec redis-0 -- sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning --scan --pattern "sess:*" | head'
kubectl -n shop exec postgres-0 -- psql -U postgres -d gateway -c 'select email, created_at from accounts order by created_at desc limit 5'
kubectl -n shop scale deploy/gateway --replicas=3
```
