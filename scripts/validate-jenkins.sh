
#!/usr/bin/env bash

set -Eeuo pipefail

# --------------------------------------------------
# Jenkins deployment validation
# --------------------------------------------------

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${PROJECT_DIR}/docker-compose.yaml"

CONTAINER_NAME="${JENKINS_CONTAINER_NAME:-jenkins-controller}"
JENKINS_URL="${JENKINS_URL:-http://localhost:8090/jenkins/login}"
CASC_DIR="/var/jenkins_home/casc_configs"

AGENT_IMAGES=(
    "santonix/jenkins-agent-python:local"
    "santonix/jenkins-agent-node:local"
    "santonix/jenkins-agent-java:local"
    "santonix/jenkins-agent-docker:local"
)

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
# 3. Jenkins container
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
# 4. Jenkins HTTP readiness
# --------------------------------------------------

echo
echo "===== JENKINS HTTP READINESS ====="

READY=false

for attempt in {1..30}; do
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
# 5. JCasC configuration files
# --------------------------------------------------

echo
echo "===== JCAS CONFIGURATION ====="

for file in jenkins.yaml docker-cloud.yaml; do
    if [[ -f "${PROJECT_DIR}/casc/${file}" ]]; then
        check_pass "Host configuration exists: ${file}"
    else
        check_fail "Missing host configuration: ${file}"
    fi

    if docker exec "$CONTAINER_NAME" \
        test -r "${CASC_DIR}/${file}"; then
        check_pass "Container can read: ${file}"
    else
        check_fail "Container cannot read: ${file}"
    fi
done

# --------------------------------------------------
# 6. Agent images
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

# --------------------------------------------------
# 7. Final report
# --------------------------------------------------

echo
echo "======================================"
echo " Jenkins Deployment Validation"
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
