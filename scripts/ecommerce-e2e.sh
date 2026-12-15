#!/usr/bin/env bash
# End-to-end check of the Afro Market shop running in compose. It shops
# through the gateway exactly like the browser does (cookie, CSRF token,
# Idempotency-Key) and checks what every service did:
#
#   1. an approved payment: order PAID, stock taken, sold count up   (orders, inventory, catalog, Kafka)
#   2. a declined payment:  order CANCELLED, stock given back          (payments, RabbitMQ, Kafka)
#   3. the same Idempotency-Key twice: one order
#   4. more than the stock: refused
#
# Usage:  cd services && docker compose up -d --build && ../scripts/ecommerce-e2e.sh
# Needs:  curl, jq, and ADMIN_PASSWORD in services/.env (for the back-office checks)
set -euo pipefail

BASE="${SHOP_URL:-http://127.0.0.1:8084}"
ENV_FILE="$(dirname "$0")/../services/.env"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-$(sed -n 's/^ADMIN_PASSWORD=//p' "$ENV_FILE" 2>/dev/null)}"
SHEA=a0000000-0000-4000-8000-000000000011
DJEMBE=a0000000-0000-4000-8000-000000000016

JAR="$(mktemp)"
LAPTOP="$JAR"
PHONE="$(mktemp)" # a second browser, for the accounts check
trap 'rm -f "$LAPTOP" "$PHONE"' EXIT
CSRF=""
pass=0

ok()   { pass=$((pass + 1)); printf '  \033[32m✓\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

# api METHOD PATH [JSON] [extra curl args...]  → prints the body, sets STATUS
api() {
  local method=$1 path=$2 body=${3:-}
  shift $(( $# < 3 ? $# : 3 ))
  local out
  out="$(curl -sS -b "$JAR" -c "$JAR" -X "$method" -w '\n%{http_code}' \
    -H 'Accept: application/json' -H "X-CSRF-Token: $CSRF" \
    ${body:+-H 'Content-Type: application/json' --data "$body"} "$@" "$BASE/api$path")"
  STATUS="${out##*$'\n'}"
  BODY="${out%$'\n'*}"
}

expect() { [[ "$STATUS" == "$1" ]] || fail "$2: HTTP $STATUS, expected $1: $BODY"; }

available() { api GET /products; jq -r --arg id "$1" '.[] | select(.id == $id) | .available' <<<"$BODY"; }

checkout() { # token key → order id
  api POST /checkout "{\"paymentToken\":\"$1\",\"shipping\":{\"name\":\"E2E Tester\",\"city\":\"Accra\",\"country\":\"Ghana\"}}" \
    -H "Idempotency-Key: $2"
}

wait_status() { # order id → final status
  local status=""
  for _ in $(seq 1 40); do
    api GET "/orders/$1"
    status="$(jq -r .status <<<"$BODY")"
    [[ "$status" != PENDING_PAYMENT ]] && break
    sleep 0.5
  done
  echo "$status"
}

wait_available() { # product expected → waits for the stock cache (5 s) and the Kafka consumer
  for _ in $(seq 1 30); do
    [[ "$(available "$1")" == "$2" ]] && return 0
    sleep 0.5
  done
  fail "stock of $1 is $(available "$1"), expected $2"
}

echo "Afro Market end-to-end check against $BASE"

api GET /session
expect 200 "session"
CSRF="$(jq -r .csrfToken <<<"$BODY")"
ok "session started (HttpOnly cookie + CSRF token)"

api PUT "/cart/items/$SHEA" '{"quantity":1}' -H 'X-CSRF-Token: wrong'
expect 403 "a change without the right CSRF token"
ok "a change without the CSRF token is refused"

# --- 1. approved ---------------------------------------------------------------
shea_before="$(available "$SHEA")"
api PUT "/cart/items/$SHEA" '{"quantity":2}'
expect 200 "add to basket"
[[ "$(jq .count <<<"$BODY")" == 2 ]] || fail "basket count: $BODY"
ok "2 × shea butter in the basket ($shea_before in stock)"

key="e2e-$(date +%s)-$RANDOM"
checkout tok_ok "$key"
expect 202 "checkout"
order="$(jq -r .id <<<"$BODY")"
ok "checkout accepted: order $order is $(jq -r .status <<<"$BODY")"

checkout tok_ok "$key"
expect 202 "replayed checkout"
[[ "$(jq -r .id <<<"$BODY")" == "$order" ]] || fail "replayed key answered another order: $BODY"
ok "the same Idempotency-Key answers the same order (no double purchase)"

[[ "$(wait_status "$order")" == PAID ]] || fail "order $order did not get PAID"
ok "payments approved it through RabbitMQ: order PAID"

wait_available "$SHEA" $((shea_before - 2))
ok "the stock went down: $((shea_before - 2)) left"

api GET /cart
[[ "$(jq .count <<<"$BODY")" == 0 ]] || fail "basket not emptied: $BODY"
ok "basket emptied"

# --- 2. declined ---------------------------------------------------------------
djembe_before="$(available "$DJEMBE")"
if (( djembe_before < 1 )); then
  fail "no djembe in stock: restock it from the back-office first"
fi
api PUT "/cart/items/$DJEMBE" '{"quantity":1}'
expect 200 "add djembe"
checkout tok_declined "e2e-$(date +%s)-$RANDOM"
expect 202 "declined checkout"
declined="$(jq -r .id <<<"$BODY")"
[[ "$(wait_status "$declined")" == CANCELLED ]] || fail "order $declined was not cancelled"
api GET "/orders/$declined"   # wait_status ran in a subshell: fetch the body here
[[ "$(jq -r .paymentReason <<<"$BODY")" == card_declined ]] || fail "reason: $BODY"
ok "a declined card cancels the order (card_declined)"

wait_available "$DJEMBE" "$djembe_before"
ok "inventory released the stock (OrderCancelled on Kafka): $djembe_before djembes again"

# --- 3. more than the stock ----------------------------------------------------
api PUT "/cart/items/$DJEMBE" "{\"quantity\":$((djembe_before + 1 > 10 ? 10 : djembe_before + 1))}"
if (( djembe_before < 10 )); then
  expect 409 "more than the stock"
  ok "more than the stock is refused ($(jq -r .error <<<"$BODY"))"
fi
api DELETE /cart

# --- 4. my orders and the back-office ------------------------------------------
api GET /orders
[[ "$(jq length <<<"$BODY")" -ge 2 ]] || fail "my orders: $BODY"
ok "my orders lists both orders"

if [[ -n "$ADMIN_PASSWORD" ]]; then
  api POST /admin/login "$(jq -cn --arg p "$ADMIN_PASSWORD" '{password: $p}')"
  expect 200 "back-office login"
  CSRF="$(jq -r .csrfToken <<<"$BODY")"
  for _ in $(seq 1 20); do
    api GET /admin/dashboard
    sold="$(jq -r --arg id "$SHEA" '.inventory[] | select(.id == $id) | .soldCount' <<<"$BODY")"
    (( sold >= 2 )) && break
    sleep 0.5
  done
  (( sold >= 2 )) || fail "catalog sold count did not move: $sold"
  ok "catalog counted the sale (OrderPaid on Kafka): shea sold $sold"
  # "available" drops as soon as stock is reserved, so only "reserved" shows the
  # reservation was committed. (A consumer with no partitions once passed every
  # other check here.)
  for _ in $(seq 1 20); do
    reserved="$(jq -r --arg id "$SHEA" '.inventory[] | select(.id == $id) | .reserved' <<<"$BODY")"
    (( reserved == 0 )) && break
    sleep 0.5
    api GET /admin/dashboard
  done
  (( reserved == 0 )) || fail "inventory still holds $reserved shea butter: OrderPaid did not commit the reservation"
  ok "inventory committed the reservation (OrderPaid on Kafka): no shea butter left on hold"
  ok "back-office: $(jq -r '.stats.totalOrders' <<<"$BODY") orders, revenue $(jq -r '.stats.revenueCents / 100' <<<"$BODY") EUR"
else
  echo "  (ADMIN_PASSWORD not set: back-office checks skipped)"
fi

# --- 5. accounts: sign up, orders on every device, sign in, sign out ------------
api POST /auth/signout
expect 200 "sign out"
CSRF="$(jq -r .csrfToken <<<"$BODY")"
[[ "$(jq -r '.account' <<<"$BODY")" == null && "$(jq -r .isAdmin <<<"$BODY")" == false ]] || fail "sign out left something behind: $BODY"
ok "signing out starts a clean session (no account, no back-office, empty basket)"

email="e2e-$(date +%s)-$RANDOM@example.com"
password="e2e-$(openssl rand -hex 12)"
credentials="$(jq -cn --arg e "$email" --arg p "$password" '{email: $e, password: $p}')"
api POST /auth/signup "$(jq -c '. + {name: "Kofi Boateng"}' <<<"$credentials")"
expect 201 "sign up"
CSRF="$(jq -r .csrfToken <<<"$BODY")"
ok "signed up as $(jq -r .account.email <<<"$BODY")"

api POST /auth/signup "$(jq -c '. + {name: "Someone Else"}' <<<"$credentials")"
expect 409 "a second account with the same email"
ok "one account per email"

api PUT "/cart/items/$SHEA" '{"quantity":1}'
expect 200 "add to the basket while signed in"
checkout tok_ok "e2e-$(date +%s)-$RANDOM"
account_order="$(jq -r .id <<<"$BODY")"

JAR="$PHONE"
api GET /session
CSRF="$(jq -r .csrfToken <<<"$BODY")"
api POST /auth/signin "$(jq -c '.password = "not-the-password"' <<<"$credentials")"
expect 401 "sign in with a wrong password"
api POST /auth/signin "$credentials"
expect 200 "sign in"
CSRF="$(jq -r .csrfToken <<<"$BODY")"
api GET /orders
jq -e --arg id "$account_order" 'any(.[]; .id == $id)' <<<"$BODY" >/dev/null || fail "the order is not on the second device: $BODY"
ok "signed in on a second browser: the order placed on the first one is there"
JAR="$LAPTOP"

echo "All $pass checks passed."
