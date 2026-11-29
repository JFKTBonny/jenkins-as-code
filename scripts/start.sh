
#!/usr/bin/env bash

set -euo pipefail

COMPOSE_FILE="docker-compose.yaml"
SERVICE="jenkins"
CONTAINER="jenkins-controller"
JENKINS_URL="http://localhost:8090/jenkins/login"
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
    log "Run this script from the project root."
    exit 1
fi

CONTAINER_STATE=$(docker inspect \
    --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)

if [[ "$CONTAINER_STATE" == "running" ]]; then
    log "Jenkins is already running."
else
    log "Starting Jenkins..."

    docker compose start "$SERVICE"
fi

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

log "Checking final container state..."

docker compose ps

log "Jenkins started successfully."
log "URL: http://localhost:8090/jenkins/"
