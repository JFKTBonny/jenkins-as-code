#!/usr/bin/env bash

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"

COMPOSE_FILE="docker-compose.yaml"
SERVICE="jenkins"
CONTAINER="jenkins-controller"
JENKINS_URL="http://localhost:8090/jenkins/login"
PUBLIC_HOST="bonnyzone.site"
TIMEOUT=150
INTERVAL=5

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

# --no-recreate: create containers that do not exist yet and start stopped
# ones, but never replace an existing container (that is deploy.sh's job).
log "Starting Jenkins stack (Jenkins, nginx and, if enabled, the tunnel)..."

docker compose up -d --no-recreate

log "Waiting for Jenkins to become ready..."

ELAPSED=0

while [[ "$ELAPSED" -lt "$TIMEOUT" ]]; do

    CONTAINER_STATE=$(docker inspect \
        --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)

    if [[ "$CONTAINER_STATE" != "running" ]]; then
        log "ERROR: Jenkins container is not running."
        docker compose ps -a
        docker compose logs --tail=50 "$SERVICE"
        exit 1
    fi

    if curl -fIsS "$JENKINS_URL" >/dev/null 2>&1; then
        log "Jenkins HTTP endpoint is responding."
        break
    fi

    sleep "$INTERVAL"
    ELAPSED=$((ELAPSED + INTERVAL))
done

if [[ "$ELAPSED" -ge "$TIMEOUT" ]]; then
    log "ERROR: Jenkins failed to become ready within ${TIMEOUT}s."
    docker compose ps -a
    docker compose logs --tail=50 "$SERVICE"
    exit 1
fi

log "Checking HTTPS through nginx..."

if curl -fIsS --resolve "${PUBLIC_HOST}:443:127.0.0.1" \
    "https://${PUBLIC_HOST}/jenkins/login" >/dev/null 2>&1; then
    log "nginx HTTPS endpoint is responding."
else
    log "WARNING: Jenkins is up, but nginx HTTPS is not responding."
    docker compose logs --tail=20 nginx
fi

log "Checking final container state..."

docker compose ps

log "Jenkins started successfully."
log "Local URL:  http://localhost:8090/jenkins/"
log "Public URL: https://${PUBLIC_HOST}/jenkins/"
