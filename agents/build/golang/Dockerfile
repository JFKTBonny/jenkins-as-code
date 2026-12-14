FROM golang:1.26-bookworm

# Build image for services/inventory (used through docker.image().inside).
# Adds the Go tools the pipeline used to `go install @latest` on every run,
# pinned here instead:
#   gotestsum   (JUnit XML from go test)
#   gosec       (Go SAST)
#   govulncheck (reachable-vulnerability SCA)
# The pipeline sets GOPATH to the workspace, so the tools go to /usr/local/bin
# (GOBIN), which stays on the PATH whatever GOPATH is.

ARG GOTESTSUM_VERSION=v1.13.0
ARG GOSEC_VERSION=v2.30.0
ARG GOVULNCHECK_VERSION=v1.10.0

RUN set -eux; \
    export GOBIN=/usr/local/bin GOPATH=/tmp/gopath GOCACHE=/tmp/gocache; \
    go install "gotest.tools/gotestsum@${GOTESTSUM_VERSION}"; \
    go install "github.com/securego/gosec/v2/cmd/gosec@${GOSEC_VERSION}"; \
    go install "golang.org/x/vuln/cmd/govulncheck@${GOVULNCHECK_VERSION}"; \
    rm -rf /tmp/gopath /tmp/gocache; \
    gotestsum --version && gosec -version && govulncheck -version
