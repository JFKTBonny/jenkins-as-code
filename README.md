# Jenkins as Code

A Docker-based Jenkins environment managed through Jenkins Configuration as Code (JCasC).

This project provides a Jenkins controller, automated configuration, specialized ephemeral Docker agents, and lifecycle management scripts.

## Architecture

- **Jenkins Controller:** Custom Docker image running Jenkins.
- **Configuration as Code:** Modular YAML configuration.
- **Docker Cloud:** Dynamically provisions specialized Jenkins agents.
- **Persistent Storage:** Jenkins home stored in a Docker named volume.
- **HTTPS Reverse Proxy:** nginx terminates TLS with a Let's Encrypt certificate.
- **Public Access:** Cloudflare Tunnel publishes `https://bonnyzone.site/jenkins/` without opening router ports.
- **Demo shop:** the Afro Market e-commerce services run beside Jenkins (`services/compose.yaml`) and are published at `https://afro-shop.bonnyzone.site/` through a tunnel of their own. See [services/README.md](services/README.md).
- **Lifecycle Automation:** Deployment, validation, backup, restore, and service management scripts.

## Jenkins Agents

| Agent | Image | Label |
|---|---|---|
| Python | `santonix/jenkins-agent-python:local` | `python` |
| Node.js | `santonix/jenkins-agent-node:local` | `node` |
| Java/Maven | `santonix/jenkins-agent-java:local` | `java` |
| Docker Builder | `santonix/jenkins-agent-docker:local` | `container-builder` |

## Project Structure

- `agents/` — Specialized agent Dockerfiles.
- `casc/` — Jenkins Configuration as Code.
- `docs/` — Project documentation.
- `jobs/` — Job DSL scripts loaded by JCasC.
- `nginx/` — Reverse-proxy configuration.
- `plugins/` — Jenkins plugin list.
- `scripts/` — Lifecycle and maintenance scripts.
- `services/` — E-commerce microservices (gateway, catalog, inventory, orders, payments), each with its DevSecOps pipeline. Design: [docs/ecommerce-architecture.md](docs/ecommerce-architecture.md).
- `Dockerfile` — Jenkins controller image.
- `docker-compose.yaml` — Container orchestration (Jenkins, nginx, Cloudflare Tunnel).
- `Jenkinsfile` — Pull request validation (shellcheck, yamllint).
- `.env.example` — Environment variable template.
- `notes.txt` — Implementation and test history.

## Prerequisites

- Docker Engine
- Docker Compose
- Git
- GitHub CLI (`gh`) for GitHub repository management

## Deployment

1. Create your environment file using `.env.example`.
2. Edit `.env` and provide the required values.
3. Run `./scripts/deploy.sh`.
4. Access Jenkins at `http://localhost:8090/jenkins/` (local) or `https://bonnyzone.site/jenkins/` (public, once the Cloudflare Tunnel is set up).

See [Deployment Guide](docs/deployment.md).

## Management Scripts

| Script | Purpose |
|---|---|
| `scripts/validate-jenkins.sh` | Validate prerequisites and configuration |
| `scripts/deploy.sh` | Build and deploy the stack |
| `scripts/start.sh` | Start Jenkins, nginx and the tunnel |
| `scripts/stop.sh` | Stop the stack without deleting persistent data |
| `scripts/status.sh` | Check Jenkins and HTTPS status |
| `scripts/repo-branches-security.sh` | Inspect and apply GitHub branch protection |
| `scripts/backup.sh` | Back up Jenkins data |
| `scripts/restore.sh` | Restore a Jenkins backup |

## Documentation

- [Architecture](docs/architecture.md)
- [Deployment](docs/deployment.md)
- [Backup and Restore](docs/backup-and-restore.md)
- [Security](docs/security.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Services DevSecOps Pipelines](docs/services-pipelines.md)
- [DevSecOps Tutorial](docs/devsecops-tutorial.md)
- [Roadmap](docs/roadmap.md)

## Security Considerations

- Store credentials in `.env`, never directly in configuration files.
- Keep `.env` and other secret-bearing files out of version control.
- Use `.env.example` as the safe configuration template.
- Docker socket access grants significant host-level privileges.
- Restrict Docker Builder jobs to trusted workloads.
- Protect backups because they contain sensitive Jenkins data.

## Important

Do not use `docker compose down -v` for routine shutdowns. The `-v` option removes named volumes and can delete persistent Jenkins data.

## Project Status

The local Jenkins environment, configuration, agent templates, lifecycle scripts, and backup/restore workflow have been implemented and tested.

See `notes.txt` for the implementation and verification history.
