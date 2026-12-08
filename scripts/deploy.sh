#!/usr/bin/env bash

set -Eeuo pipefail

# --------------------------------------------------
# Jenkins deployment
# --------------------------------------------------

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${PROJECT_DIR}/docker-compose.yaml"
VALIDATE_SCRIPT="${PROJECT_DIR}/scripts/validate-jenkins.sh"

CONTAINER_NAME="jenkins-controller"
JENKINS_URL="http://localhost:8090/jenkins/"

log() {
    echo
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"
}

fail() {
    echo "[ERROR] $1" >&2
    exit 1
}

show_diagnostics() {
    echo
    echo "===== CONTAINER STATUS ====="
    docker compose -f "$COMPOSE_FILE" ps

    echo
    echo "===== RECENT JENKINS LOGS ====="
    docker compose -f "$COMPOSE_FILE" logs --tail=50 jenkins
}

cd "$PROJECT_DIR"

# --------------------------------------------------
# 1. Prerequisites
# --------------------------------------------------

log "Checking prerequisites"

command -v docker >/dev/null 2>&1 ||
    fail "Docker CLI is not installed"

command -v curl >/dev/null 2>&1 ||
    fail "curl is not installed"

docker info >/dev/null 2>&1 ||
    fail "Docker Engine is unavailable"

[[ -f "$COMPOSE_FILE" ]] ||
    fail "Docker Compose file not found"

# --------------------------------------------------
# 2. Pre-deployment validation
# --------------------------------------------------

log "Checking validation script"

[[ -f "$VALIDATE_SCRIPT" ]] ||
    fail "Validation script does not exist"

[[ -x "$VALIDATE_SCRIPT" ]] ||
    fail "Validation script is not executable"

log "Running pre-deployment validation"

if ! "$VALIDATE_SCRIPT" --pre-deploy; then
    fail "Pre-deployment validation failed. Deployment aborted."
fi

log "Pre-deployment validation passed"

# --------------------------------------------------
# 3. Build Jenkins image
# --------------------------------------------------

log "Building Jenkins controller image"

docker compose -f "$COMPOSE_FILE" build jenkins ||
    fail "Jenkins image build failed"

# --------------------------------------------------
# 4. Start the stack
# --------------------------------------------------

# Recreates any container whose configuration changed. Starts Jenkins,
# nginx and, when COMPOSE_PROFILES=tunnel is set, the Cloudflare tunnel.
log "Starting Jenkins stack"

docker compose -f "$COMPOSE_FILE" up -d ||
    fail "Jenkins stack startup command failed"

# --------------------------------------------------
# 5. Wait for Jenkins readiness
# --------------------------------------------------

log "Waiting for Jenkins to become ready"

READY=false

for attempt in {1..30}; do

    STATUS="$(docker inspect \
        --format '{{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null || true)"

    if [[ "$STATUS" != "running" ]]; then
        log "Jenkins container state: ${STATUS:-unknown}"
        show_diagnostics
        fail "Jenkins container failed during startup"
    fi

    if curl -fIsS "${JENKINS_URL}login" >/dev/null 2>&1; then
        READY=true
        break
    fi

    log "Jenkins is initializing (attempt ${attempt}/30)"

    sleep 5
done

# --------------------------------------------------
# 6. Final validation
# --------------------------------------------------

if [[ "$READY" != true ]]; then
    show_diagnostics
    fail "Jenkins did not become HTTP-ready within 150 seconds"
fi

log "Jenkins HTTP endpoint is responding"

log "Running post-deployment validation"

if ! "$VALIDATE_SCRIPT"; then
    show_diagnostics
    fail "Post-deployment validation failed"
fi

log "Checking final container state"

docker compose -f "$COMPOSE_FILE" ps

log "Jenkins deployment completed successfully"
