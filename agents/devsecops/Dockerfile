FROM jenkins/inbound-agent:latest-jdk21

# Agent for the services/<app> DevSecOps pipelines (label: docker).
# Build/test steps run in the build images under agents/build/ through the
# host Docker socket. Every security tool the pipelines call on the agent is
# baked in here at a pinned version, so builds no longer download them:
#   gitleaks, trivy, syft, cosign, kubectl (static binaries, checksum-verified)
#   semgrep, checkov                       (Python, one venv each)
# Bump a version: change its ARG, rebuild with scripts/build-agent-images.sh.

ARG GITLEAKS_VERSION=8.30.1
ARG TRIVY_VERSION=0.77.0
ARG SYFT_VERSION=1.57.2
ARG COSIGN_VERSION=2.4.1
ARG KUBECTL_VERSION=1.31.1
ARG SEMGREP_VERSION=1.188.0
ARG CHECKOV_VERSION=3.4.14

USER root

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Docker CLI + buildx (build containers, image builds), git (gitleaks),
# python3-venv (semgrep, checkov)
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    tar \
    python3 \
    python3-venv \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg \
    -o /etc/apt/keyrings/docker.asc \
    && chmod a+r /etc/apt/keyrings/docker.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo \"$VERSION_CODENAME\") stable" \
    > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends docker-ce-cli docker-buildx-plugin \
    && rm -rf /var/lib/apt/lists/*

# Static binaries, each checked against the checksum file of its release
WORKDIR /tmp/tools
RUN set -eux; \
    gh=https://github.com; \
    # gitleaks
    f="gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz"; \
    curl -fsSLO "$gh/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/$f"; \
    curl -fsSL "$gh/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_checksums.txt" \
      | grep " $f\$" | sha256sum -c -; \
    tar -xzf "$f" -C /usr/local/bin gitleaks; \
    # trivy
    f="trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz"; \
    curl -fsSLO "$gh/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/$f"; \
    curl -fsSL "$gh/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_checksums.txt" \
      | grep " $f\$" | sha256sum -c -; \
    tar -xzf "$f" -C /usr/local/bin trivy; \
    # syft
    f="syft_${SYFT_VERSION}_linux_amd64.tar.gz"; \
    curl -fsSLO "$gh/anchore/syft/releases/download/v${SYFT_VERSION}/$f"; \
    curl -fsSL "$gh/anchore/syft/releases/download/v${SYFT_VERSION}/syft_${SYFT_VERSION}_checksums.txt" \
      | grep " $f\$" | sha256sum -c -; \
    tar -xzf "$f" -C /usr/local/bin syft; \
    # cosign
    f=cosign-linux-amd64; \
    curl -fsSLO "$gh/sigstore/cosign/releases/download/v${COSIGN_VERSION}/$f"; \
    curl -fsSL "$gh/sigstore/cosign/releases/download/v${COSIGN_VERSION}/cosign_checksums.txt" \
      | grep " $f\$" | sha256sum -c -; \
    install -m 0755 "$f" /usr/local/bin/cosign; \
    # kubectl
    curl -fsSLO "https://dl.k8s.io/release/v${KUBECTL_VERSION}/bin/linux/amd64/kubectl"; \
    echo "$(curl -fsSL "https://dl.k8s.io/release/v${KUBECTL_VERSION}/bin/linux/amd64/kubectl.sha256")  kubectl" \
      | sha256sum -c -; \
    install -m 0755 kubectl /usr/local/bin/kubectl; \
    chown root:root /usr/local/bin/*; \
    cd / && rm -rf /tmp/tools

# semgrep and checkov in separate venvs (their dependencies conflict easily),
# linked onto the PATH
RUN set -eux; \
    python3 -m venv /opt/semgrep; \
    /opt/semgrep/bin/pip install --no-cache-dir -q "semgrep==${SEMGREP_VERSION}"; \
    python3 -m venv /opt/checkov; \
    /opt/checkov/bin/pip install --no-cache-dir -q "checkov==${CHECKOV_VERSION}"; \
    ln -s /opt/semgrep/bin/semgrep /usr/local/bin/semgrep; \
    ln -s /opt/checkov/bin/checkov /usr/local/bin/checkov

# Fail the image build, not a pipeline, if a tool does not start
RUN gitleaks version && trivy --version && syft version && cosign version \
    && kubectl version --client && semgrep --version && checkov --version

WORKDIR /home/jenkins
USER jenkins
