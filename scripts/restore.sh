#!/usr/bin/env bash

set -Eeuo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

COMPOSE_FILE="${PROJECT_DIR}/docker-compose.yaml"
CONTAINER="jenkins-controller"
SERVICE="jenkins"
VOLUME="jcasc_jenkins_home"
BACKUP_DIR="$HOME/BACKUPS"
JENKINS_URL="http://localhost:8090/jenkins/login"
TIMEOUT=150
INTERVAL=5
HELPER_IMAGE="alpine:3.20"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"
}

if [[ $# -ne 1 ]]; then
    log "Usage: $0 <backup-file>"
    exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
    log "ERROR: Docker is not installed."
    exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
    log "ERROR: curl is not installed."
    exit 1
fi

if [[ ! -f "$COMPOSE_FILE" ]]; then
    log "ERROR: Compose file not found."
    exit 1
fi

if [[ ! -d "$BACKUP_DIR" ]]; then
    log "ERROR: Backup directory does not exist: $BACKUP_DIR"
    exit 1
fi

BACKUP_PATH=$(realpath "$1") || {
    log "ERROR: Backup file not found."
    exit 1
}

cd "$PROJECT_DIR"

if [[ ! -f "$BACKUP_PATH" ]]; then
    log "ERROR: Backup file does not exist."
    exit 1
fi

BACKUP_NAME=$(basename "$BACKUP_PATH")
BACKUP_PARENT=$(dirname "$BACKUP_PATH")

if ! tar -tzf "$BACKUP_PATH" >/dev/null 2>&1; then
    log "ERROR: Selected backup archive is invalid."
    exit 1
fi

if ! docker volume inspect "$VOLUME" >/dev/null 2>&1; then
    log "ERROR: Jenkins volume does not exist."
    exit 1
fi

CONTAINER_STATE=$(docker inspect \
    --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)

WAS_RUNNING=false

if [[ "$CONTAINER_STATE" == "running" ]]; then
    WAS_RUNNING=true
elif [[ "$CONTAINER_STATE" != "exited" ]]; then
    log "ERROR: Unexpected container state: ${CONTAINER_STATE:-not found}"
    exit 1
fi

TIMESTAMP=$(date '+%Y%m%d_%H%M%S')
SAFETY_BACKUP="JCasC_pre_restore_${TIMESTAMP}.tar.gz"
SAFETY_PATH="$BACKUP_DIR/$SAFETY_BACKUP"

RESTART_REQUIRED=false

restart_jenkins() {
    if [[ "$RESTART_REQUIRED" == "true" ]]; then
        log "Restarting Jenkins..."

        if docker compose start "$SERVICE"; then
            RESTART_REQUIRED=false
            log "Jenkins restarted."
        else
            log "ERROR: Jenkins could not be restarted."
            return 1
        fi
    fi
}

cleanup() {
    if [[ "$RESTART_REQUIRED" == "true" ]]; then
        restart_jenkins || true
    fi
}

trap cleanup EXIT

if [[ "$WAS_RUNNING" == "true" ]]; then
    log "Stopping Jenkins..."
    docker compose stop "$SERVICE"
    RESTART_REQUIRED=true
fi

log "Creating safety backup of current Jenkins data..."

# Private archive owned by the invoking user (see backup.sh).
docker run --rm \
    -v "${VOLUME}:/data:ro" \
    -v "${BACKUP_DIR}:/backup" \
    "$HELPER_IMAGE" \
    sh -c 'umask 077 && tar -czf "/backup/$1" -C /data . && chown "$2" "/backup/$1"' \
    sh "$SAFETY_BACKUP" "$(id -u):$(id -g)"

if ! tar -tzf "$SAFETY_PATH" >/dev/null 2>&1; then
    log "ERROR: Safety backup verification failed."
    exit 1
fi

log "Safety backup verified: $SAFETY_PATH"

log "Restoring Jenkins data from: $BACKUP_NAME"

docker run --rm \
    -v "${VOLUME}:/data" \
    -v "${BACKUP_PARENT}:/source:ro" \
    -v "${BACKUP_DIR}:/safety:ro" \
    "$HELPER_IMAGE" sh -c '
        set -eu

        mkdir -p /tmp/restore

        # Extract into staging before modifying Jenkins data.
        tar -xzf "/source/$1" -C /tmp/restore

        # Replace volume contents.
        find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +

        if ! cp -a /tmp/restore/. /data/; then
            echo "ERROR: Restore failed. Rolling back..."

            find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +

            if tar -xzf "/safety/$2" -C /data; then
                echo "Rollback completed successfully."
            else
                echo "CRITICAL: Automatic rollback failed."
            fi

            exit 1
        fi

        echo "Restore operation completed."
    ' sh "$BACKUP_NAME" "$SAFETY_BACKUP"

log "Jenkins data restored successfully."

if [[ "$WAS_RUNNING" == "true" ]]; then
    restart_jenkins

    log "Waiting for Jenkins HTTP readiness..."

    ELAPSED=0

    until curl -fIsS "$JENKINS_URL" >/dev/null 2>&1; do
        if [[ "$ELAPSED" -ge "$TIMEOUT" ]]; then
            log "ERROR: Jenkins did not become HTTP-ready."
            docker compose logs --tail=50 "$SERVICE"
            exit 1
        fi

        sleep "$INTERVAL"
        ELAPSED=$((ELAPSED + INTERVAL))
    done

    log "Jenkins HTTP endpoint is responding."
else
    log "Jenkins was stopped before restoration; leaving it stopped."
fi

log "Restore process completed successfully."
log "Safety backup: $SAFETY_PATH"
