cat > docs/deployment.md <<'EOF'

# Jenkins Deployment Guide

## 1. Prerequisites

The deployment environment requires:

- Ubuntu Linux
- Docker Engine
- Docker Compose
- Git
- Required Jenkins environment variables

## 2. Environment Configuration

Create your local environment file from the template:

```bash
cp .env.example .env
```

Edit `.env` and provide your own values:

- `JENKINS_ADMIN_ID`
- `JENKINS_ADMIN_PASSWORD`
- `JENKINS_DEV_ID`
- `JENKINS_DEV_PASSWORD`
- `DOCKER_GID`

Never commit `.env` to Git.

## 3. Deploy Jenkins

From the project root:

```bash
./scripts/deploy.sh
```

The deployment script validates prerequisites, builds the custom Jenkins
image, starts the Jenkins service and checks HTTP readiness.

## 4. Lifecycle Management

### Start Jenkins

```bash
./scripts/start.sh
```

### Stop Jenkins

```bash
./scripts/stop.sh
```

This performs a graceful stop while preserving persistent Jenkins data.

### Check Jenkins status

```bash
./scripts/status.sh
```

### Validate the deployment environment

```bash
./scripts/validate-jenkins.sh
```

## 5. Access Jenkins

Local URL:

http://localhost:8090/jenkins/

Log in using the administrator or developer account.

## 6. Docker Compose Operations

Inspect running services:

```bash
docker compose ps
```

Inspect Jenkins logs:

```bash
docker compose logs -f jenkins
```

Validate Compose configuration:

```bash
docker compose config --quiet
```

## 7. Important Data Protection Rule

Do not use:

```bash
docker compose down -v
```

The `-v` option removes named volumes and can permanently delete
persistent Jenkins data.

Use the lifecycle scripts for normal start and stop operations.
EOF
