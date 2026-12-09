#!/usr/bin/env bash

set -Eeuo pipefail

# --------------------------------------------------
# Jenkins deployment validation
#
# Usage:
#   validate-jenkins.sh              Full validation of a running deployment
#   validate-jenkins.sh --pre-deploy Checks that need no running containers
#                                    (used by deploy.sh before it starts them)
# --------------------------------------------------

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${PROJECT_DIR}/docker-compose.yaml"

CONTAINER_NAME="${JENKINS_CONTAINER_NAME:-jenkins-controller}"
PROXY_CONTAINER="jenkins-proxy"
JENKINS_URL="${JENKINS_URL:-http://localhost:8090/jenkins/login}"
PUBLIC_HOST="bonnyzone.site"
CASC_DIR="/var/jenkins_home/casc_configs"

AGENT_IMAGES=(
    "santonix/jenkins-agent-python:local"
    "santonix/jenkins-agent-node:local"
    "santonix/jenkins-agent-java:local"
    "santonix/jenkins-agent-docker:local"
    "santonix/jenkins-agent-devsecops:local"
    "santonix/ci-golang:local"
    "santonix/ci-python:local"
    "santonix/ci-dotnet:local"
)

case "${1:-}" in
    "")           MODE="full" ;;
    --pre-deploy) MODE="pre-deploy" ;;
    *)
        echo "Usage: $0 [--pre-deploy]" >&2
        exit 1
        ;;
esac

PASS=0
FAIL=0

# --------------------------------------------------
# Reporting
# --------------------------------------------------

check_pass() {
    echo "[PASS] $1"
    ((PASS+=1))
}

check_fail() {
    echo "[FAIL] $1" >&2
    ((FAIL+=1))
}

# --------------------------------------------------
# 1. Docker Engine
# --------------------------------------------------

echo
echo "===== DOCKER ENGINE ====="

if docker info >/dev/null 2>&1; then
    check_pass "Docker Engine is available"
else
    check_fail "Docker Engine is unavailable"
    exit 1
fi

# --------------------------------------------------
# 2. Docker Compose configuration
# --------------------------------------------------

echo
echo "===== DOCKER COMPOSE ====="

if docker compose -f "$COMPOSE_FILE" config --quiet; then
    check_pass "Docker Compose configuration is valid"
else
    check_fail "Docker Compose configuration is invalid"
    exit 1
fi

# --------------------------------------------------
# 3. Host configuration files
# --------------------------------------------------

echo
echo "===== HOST CONFIGURATION ====="

for file in casc/jenkins.yaml casc/docker-cloud.yaml nginx/jenkins.conf; do
    if [[ -f "${PROJECT_DIR}/${file}" ]]; then
        check_pass "Host configuration exists: ${file}"
    else
        check_fail "Missing host configuration: ${file}"
    fi
done

# --------------------------------------------------
# 4. Agent images
# --------------------------------------------------

echo
echo "===== AGENT IMAGES ====="

for image in "${AGENT_IMAGES[@]}"; do
    if docker image inspect "$image" >/dev/null 2>&1; then
        check_pass "Image available: $image"
    else
        check_fail "Image missing: $image"
    fi
done

if [[ "$MODE" == "full" ]]; then

    # --------------------------------------------------
    # 5. Jenkins container
    # --------------------------------------------------

    echo
    echo "===== JENKINS CONTAINER ====="

    if docker inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
        STATUS="$(docker inspect \
            --format '{{.State.Status}}' "$CONTAINER_NAME")"

        if [[ "$STATUS" == "running" ]]; then
            check_pass "Jenkins container is running"
        else
            check_fail "Jenkins container state: $STATUS"
            exit 1
        fi
    else
        check_fail "Jenkins container does not exist"
        exit 1
    fi

    # --------------------------------------------------
    # 6. Jenkins HTTP readiness
    # --------------------------------------------------

    echo
    echo "===== JENKINS HTTP READINESS ====="

    READY=false

    for _ in {1..30}; do
        if curl --silent --fail --location \
            --output /dev/null "$JENKINS_URL"; then
            READY=true
            break
        fi

        sleep 5
    done

    if [[ "$READY" == true ]]; then
        check_pass "Jenkins HTTP endpoint is responding"
    else
        check_fail "Jenkins did not become HTTP-ready"
    fi

    # --------------------------------------------------
    # 7. JCasC files inside the container
    # --------------------------------------------------

    echo
    echo "===== JCASC CONFIGURATION ====="

    for file in jenkins.yaml docker-cloud.yaml; do
        if docker exec "$CONTAINER_NAME" \
            test -r "${CASC_DIR}/${file}"; then
            check_pass "Container can read: ${file}"
        else
            check_fail "Container cannot read: ${file}"
        fi
    done

    # --------------------------------------------------
    # 8. nginx reverse proxy
    # --------------------------------------------------

    echo
    echo "===== NGINX REVERSE PROXY ====="

    if docker exec "$PROXY_CONTAINER" nginx -t >/dev/null 2>&1; then
        check_pass "nginx configuration is valid"
    else
        check_fail "nginx configuration is invalid or proxy is not running"
    fi

    if curl --silent --fail --output /dev/null \
        --resolve "${PUBLIC_HOST}:443:127.0.0.1" \
        "https://${PUBLIC_HOST}/jenkins/login"; then
        check_pass "HTTPS via nginx is responding with a valid certificate"
    else
        check_fail "HTTPS via nginx is not responding"
    fi
fi

# --------------------------------------------------
# Final report
# --------------------------------------------------

echo
echo "======================================"
echo " Jenkins Deployment Validation (${MODE})"
echo "======================================"
echo "Passed: $PASS"
echo "Failed: $FAIL"
echo "======================================"

if (( FAIL > 0 )); then
    echo "Deployment validation FAILED."
    exit 1
fi

echo "Deployment validation SUCCESSFUL."
exit 0
