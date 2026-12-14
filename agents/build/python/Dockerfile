FROM python:3.13-slim

# Build image for services/payments (used through docker.image().inside).
# Adds the tools the pipeline used to pip install on every run, pinned:
#   pytest, pytest-cov  in the system site-packages: the pipeline creates the
#                       project venv with --system-site-packages, so they run
#                       next to the project's own dependencies
#   bandit, pip-audit   each in its own venv under /opt, linked onto the PATH,
#                       so their dependencies never mix with the project's

ARG PYTEST_VERSION=9.2.0
ARG PYTEST_COV_VERSION=7.1.0
ARG BANDIT_VERSION=1.9.4
ARG PIP_AUDIT_VERSION=2.10.1

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_ROOT_USER_ACTION=ignore

RUN set -eux; \
    pip install --no-cache-dir -q "pytest==${PYTEST_VERSION}" "pytest-cov==${PYTEST_COV_VERSION}"; \
    python -m venv /opt/bandit; \
    /opt/bandit/bin/pip install --no-cache-dir -q "bandit[sarif]==${BANDIT_VERSION}"; \
    python -m venv /opt/pip-audit; \
    /opt/pip-audit/bin/pip install --no-cache-dir -q "pip-audit==${PIP_AUDIT_VERSION}"; \
    ln -s /opt/bandit/bin/bandit /usr/local/bin/bandit; \
    ln -s /opt/pip-audit/bin/pip-audit /usr/local/bin/pip-audit; \
    pytest --version && bandit --version && pip-audit --version
