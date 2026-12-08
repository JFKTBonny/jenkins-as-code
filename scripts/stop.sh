#!/usr/bin/env bash

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"

COMPOSE_FILE="docker-compose.yaml"
CONTAINER="jenkins-controller"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"
}

if ! command -v docker >/dev/null 2>&1; then
    log "ERROR: Docker is not installed."
    exit 1
fi

if [[ ! -f "$COMPOSE_FILE" ]]; then
    log "ERROR: $COMPOSE_FILE not found."
    exit 1
fi

RUNNING=$(docker compose ps --status running --quiet)

if [[ -z "$RUNNING" ]]; then
    log "Jenkins stack is not currently running."
    exit 0
fi

# Stops Jenkins, nginx and the tunnel; containers and volumes are kept.
log "Stopping Jenkins stack gracefully..."

docker compose stop

CONTAINER_STATE=$(docker inspect \
    --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)

if [[ -n "$CONTAINER_STATE" && "$CONTAINER_STATE" != "exited" ]]; then
    log "ERROR: Jenkins did not stop successfully (state: $CONTAINER_STATE)."
    exit 1
fi

log "Jenkins stack stopped successfully."
log "Persistent Jenkins data has been preserved."
