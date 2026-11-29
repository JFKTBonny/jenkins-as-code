
#!/usr/bin/env bash

set -euo pipefail

COMPOSE_FILE="docker-compose.yaml"
SERVICE="jenkins"
CONTAINER="jenkins-controller"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"
}

if ! command -v docker >/dev/null 2>&1; then
    log "ERROR: Docker is not installed."
    exit 1
fi

if [[ ! -f "$COMPOSE_FILE" ]]; then
    log "ERROR: $COMPOSE_FILE not found. Run this script from the project root."
    exit 1
fi

CONTAINER_STATE=$(docker inspect \
    --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)

if [[ "$CONTAINER_STATE" != "running" ]]; then
    log "Jenkins is not currently running (state: ${CONTAINER_STATE:-not found})."
    exit 0
fi

log "Stopping Jenkins gracefully..."

docker compose stop "$SERVICE"

CONTAINER_STATE=$(docker inspect \
    --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)

if [[ "$CONTAINER_STATE" != "exited" ]]; then
    log "ERROR: Jenkins did not stop successfully (state: ${CONTAINER_STATE:-unknown})."
    exit 1
fi

log "Jenkins stopped successfully."
log "Persistent Jenkins data has been preserved."
