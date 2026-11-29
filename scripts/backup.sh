
#!/usr/bin/env bash

set -euo pipefail

COMPOSE_FILE="docker-compose.yaml"
SERVICE="jenkins"
CONTAINER="jenkins-controller"
VOLUME="jcasc_jenkins_home"
BACKUP_DIR="/home/bonny/BACKUPS"
RETENTION=5

TIMESTAMP=$(date '+%Y%m%d_%H%M%S')
BACKUP_FILE="JCasC_backup_${TIMESTAMP}.tar.gz"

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

if ! docker volume inspect "$VOLUME" >/dev/null 2>&1; then
    log "ERROR: Jenkins volume $VOLUME does not exist."
    exit 1
fi

mkdir -p "$BACKUP_DIR"

BACKUP_DIR=$(realpath "$BACKUP_DIR")
BACKUP_PATH="$BACKUP_DIR/$BACKUP_FILE"

CONTAINER_STATE=$(docker inspect \
    --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)

WAS_RUNNING=false

if [[ "$CONTAINER_STATE" == "running" ]]; then
    WAS_RUNNING=true
fi

RESTART_REQUIRED=false

restart_jenkins() {
    if [[ "$RESTART_REQUIRED" == "true" ]]; then
        log "Restarting Jenkins..."

        if docker compose start "$SERVICE"; then
            RESTART_REQUIRED=false
            log "Jenkins restarted successfully."
        else
            log "ERROR: Failed to restart Jenkins."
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
    log "Stopping Jenkins for a consistent backup..."

    docker compose stop "$SERVICE"

    RESTART_REQUIRED=true
fi

log "Creating backup archive..."

docker run --rm \
    -v "${VOLUME}:/data:ro" \
    -v "${BACKUP_DIR}:/backup" \
    alpine \
    tar -czf "/backup/${BACKUP_FILE}" -C /data .

log "Verifying backup archive..."

if ! tar -tzf "$BACKUP_PATH" >/dev/null 2>&1; then
    log "ERROR: Backup archive verification failed."
    rm -f "$BACKUP_PATH"
    exit 1
fi

log "Backup verified successfully."
log "Backup file: $BACKUP_PATH"

log "Applying retention policy..."

mapfile -t BACKUPS < <(
    find "$BACKUP_DIR" \
        -maxdepth 1 \
        -type f \
        -name 'JCasC_backup_*.tar.gz' \
        -printf '%f\n' |
    sort
)

while [[ "${#BACKUPS[@]}" -gt "$RETENTION" ]]; do
    OLDEST="${BACKUPS[0]}"

    log "Removing old backup: $OLDEST"

    rm -f "$BACKUP_DIR/$OLDEST"

    BACKUPS=("${BACKUPS[@]:1}")
done

log "Backup process completed successfully."
