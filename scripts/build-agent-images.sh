#!/usr/bin/env bash
# Build the local images the services/<app> pipelines run on.
# The Docker cloud uses PULL_NEVER and the build images have :local tags, so
# these must exist on the Docker host before a pipeline runs.
#   santonix/jenkins-agent-devsecops:local  agent (label "docker"), security tools
#   santonix/ci-golang:local                golang build image + gotestsum/gosec/govulncheck
#   santonix/ci-python:local                python build image + pytest/bandit/pip-audit
#   santonix/ci-dotnet:local                .NET SDK + dotnet-sonarscanner
# Usage: scripts/build-agent-images.sh [devsecops|golang|python|dotnet ...]
set -euo pipefail

cd "$(dirname "$0")/.."

declare -A images=(
  [devsecops]="santonix/jenkins-agent-devsecops:local agents/devsecops"
  [golang]="santonix/ci-golang:local agents/build/golang"
  [python]="santonix/ci-python:local agents/build/python"
  [dotnet]="santonix/ci-dotnet:local agents/build/dotnet"
)

targets=("$@")
[ ${#targets[@]} -gt 0 ] || targets=(devsecops golang python dotnet)

for t in "${targets[@]}"; do
  if [ -z "${images[$t]:-}" ]; then
    echo "unknown image: $t (expected: ${!images[*]})" >&2
    exit 1
  fi
  read -r tag context <<<"${images[$t]}"
  echo "==> $tag ($context)"
  docker build --pull -t "$tag" "$context"
done
