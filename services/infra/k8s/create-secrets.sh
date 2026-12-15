#!/usr/bin/env bash
# Creates (or updates) the shop's Kubernetes Secrets from services/.env, the
# same file compose uses, so the passwords live in one git-ignored place.
#
#   services/infra/k8s/create-secrets.sh            # namespace "shop", current kubectl context
#   NAMESPACE=staging KUBECTL="kubectl --context kind-afro-shop" services/infra/k8s/create-secrets.sh
#
# Each service gets a Secret of its own holding only what it needs (least
# privilege): catalog cannot read the payments database URL, for example.
# Values are handed to kubectl through a file descriptor (--from-env-file),
# never as command-line arguments, so they do not show up in `ps`.
set -euo pipefail

ENV_FILE="${ENV_FILE:-$(cd "$(dirname "$0")/../.." && pwd)/.env}"
NAMESPACE="${NAMESPACE:-shop}"
read -r -a KUBECTL <<<"${KUBECTL:-kubectl}"

[[ -r "$ENV_FILE" ]] || { echo "missing $ENV_FILE: cp services/.env.example services/.env and set the passwords" >&2; exit 1; }

# Read KEY=VALUE lines without executing the file
get() {
  local value
  value="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1)"
  [[ -n "$value" ]] || { echo "$1 is empty in $ENV_FILE" >&2; exit 1; }
  printf '%s' "$value"
}

# Passwords end up inside URLs and connection strings: allow only characters
# that need no escaping there (openssl rand -hex output always passes).
url_safe() {
  [[ "$2" =~ ^[A-Za-z0-9._~-]+$ ]] || { echo "$1 may only use A-Z a-z 0-9 . _ ~ - (it goes into URLs)" >&2; exit 1; }
  printf '%s' "$2"
}

POSTGRES_PASSWORD="$(url_safe POSTGRES_PASSWORD "$(get POSTGRES_PASSWORD)")"
CATALOG_DB_PASSWORD="$(url_safe CATALOG_DB_PASSWORD "$(get CATALOG_DB_PASSWORD)")"
INVENTORY_DB_PASSWORD="$(url_safe INVENTORY_DB_PASSWORD "$(get INVENTORY_DB_PASSWORD)")"
ORDERS_DB_PASSWORD="$(url_safe ORDERS_DB_PASSWORD "$(get ORDERS_DB_PASSWORD)")"
PAYMENTS_DB_PASSWORD="$(url_safe PAYMENTS_DB_PASSWORD "$(get PAYMENTS_DB_PASSWORD)")"
GATEWAY_DB_PASSWORD="$(url_safe GATEWAY_DB_PASSWORD "$(get GATEWAY_DB_PASSWORD)")"
REDIS_PASSWORD="$(url_safe REDIS_PASSWORD "$(get REDIS_PASSWORD)")"
RABBITMQ_USER="$(url_safe RABBITMQ_USER "$(get RABBITMQ_USER)")"
RABBITMQ_PASSWORD="$(url_safe RABBITMQ_PASSWORD "$(get RABBITMQ_PASSWORD)")"
ADMIN_PASSWORD="$(get ADMIN_PASSWORD)"
INTERNAL_API_TOKEN="$(get INTERNAL_API_TOKEN)"
TUNNEL_TOKEN="$(sed -n 's/^SHOP_TUNNEL_TOKEN=//p' "$ENV_FILE" | tail -n 1)"

RABBITMQ_URL="amqp://$RABBITMQ_USER:$RABBITMQ_PASSWORD@rabbitmq:5672/shop"
PAYMENTS_DB_URL="postgresql+psycopg://payments:$PAYMENTS_DB_PASSWORD@postgres:5432/payments"

# secret NAME <<< "KEY=VALUE lines"  → create or update the Secret
secret() {
  "${KUBECTL[@]}" -n "$NAMESPACE" create secret generic "$1" --from-env-file=/dev/stdin \
    --dry-run=client -o yaml | "${KUBECTL[@]}" -n "$NAMESPACE" apply -f - >/dev/null
  echo "secret ready: $NAMESPACE/$1"
}

secret postgres-secrets <<EOF
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
CATALOG_DB_PASSWORD=$CATALOG_DB_PASSWORD
INVENTORY_DB_PASSWORD=$INVENTORY_DB_PASSWORD
ORDERS_DB_PASSWORD=$ORDERS_DB_PASSWORD
PAYMENTS_DB_PASSWORD=$PAYMENTS_DB_PASSWORD
GATEWAY_DB_PASSWORD=$GATEWAY_DB_PASSWORD
EOF

secret redis-secrets <<EOF
REDIS_PASSWORD=$REDIS_PASSWORD
EOF

secret rabbitmq-secrets <<EOF
RABBITMQ_DEFAULT_USER=$RABBITMQ_USER
RABBITMQ_DEFAULT_PASS=$RABBITMQ_PASSWORD
EOF

secret catalog-secrets <<EOF
CATALOG_DB_PASSWORD=$CATALOG_DB_PASSWORD
INTERNAL_API_TOKEN=$INTERNAL_API_TOKEN
EOF

secret inventory-secrets <<EOF
INVENTORY_DB_URL=postgres://inventory:$INVENTORY_DB_PASSWORD@postgres:5432/inventory?sslmode=disable
INTERNAL_API_TOKEN=$INTERNAL_API_TOKEN
EOF

secret orders-secrets <<EOF
ConnectionStrings__Orders=Host=postgres;Database=orders;Username=orders;Password=$ORDERS_DB_PASSWORD
RabbitMQ__Url=$RABBITMQ_URL
EOF

secret payments-secrets <<EOF
PAYMENTS_DB_URL=$PAYMENTS_DB_URL
EOF

secret payments-worker-secrets <<EOF
PAYMENTS_DB_URL=$PAYMENTS_DB_URL
RABBITMQ_URL=$RABBITMQ_URL
EOF

secret gateway-secrets <<EOF
REDIS_URL=redis://:$REDIS_PASSWORD@redis:6379
GATEWAY_DB_URL=postgres://gateway:$GATEWAY_DB_PASSWORD@postgres:5432/gateway
ADMIN_PASSWORD=$ADMIN_PASSWORD
INTERNAL_API_TOKEN=$INTERNAL_API_TOKEN
EOF

if [[ -n "$TUNNEL_TOKEN" ]]; then
  secret cloudflared-secrets <<EOF
TUNNEL_TOKEN=$TUNNEL_TOKEN
EOF
else
  echo "SHOP_TUNNEL_TOKEN is empty: no cloudflared secret (the tunnel is optional)"
fi
