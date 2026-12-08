#!/usr/bin/env bash

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"

COMPOSE_FILE="docker-compose.yaml"
CONTAINER="jenkins-controller"
JENKINS_URL="http://localhost:8090/jenkins/login"
PUBLIC_HOST="bonnyzone.site"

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

CONTAINER_STATE=$(docker inspect \
    --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)

if [[ -z "$CONTAINER_STATE" ]]; then
    log "Jenkins container does not exist."
    exit 1
fi

log "Container state: $CONTAINER_STATE"

if [[ "$CONTAINER_STATE" != "running" ]]; then
    log "Jenkins is stopped."
    docker compose ps -a
    exit 0
fi

log "Jenkins container is running."

if curl -fIsS "$JENKINS_URL" >/dev/null 2>&1; then
    log "Jenkins HTTP health: OK"
else
    log "WARNING: Container is running, but Jenkins HTTP is not responding."
    exit 1
fi

if curl -fIsS --resolve "${PUBLIC_HOST}:443:127.0.0.1" \
    "https://${PUBLIC_HOST}/jenkins/login" >/dev/null 2>&1; then
    log "nginx HTTPS health: OK"
else
    log "WARNING: nginx HTTPS is not responding."
    exit 1
fi

log "Jenkins is operational."

docker compose ps
