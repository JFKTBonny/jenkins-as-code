# Jenkins as Code

A Docker-based Jenkins environment managed through Jenkins Configuration as Code (JCasC).

This project provides a Jenkins controller, automated configuration, specialized ephemeral Docker agents, and lifecycle management scripts.

## Architecture

- **Jenkins Controller:** Custom Docker image running Jenkins.
- **Configuration as Code:** Modular YAML configuration.
- **Docker Cloud:** Dynamically provisions specialized Jenkins agents.
- **Persistent Storage:** Jenkins home stored in a Docker named volume.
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
- `plugins/` — Jenkins plugin list.
- `scripts/` — Lifecycle and maintenance scripts.
- `Dockerfile` — Jenkins controller image.
- `docker-compose.yaml` — Container orchestration.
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
4. Access Jenkins at `http://localhost:8090/jenkins/`.

See [Deployment Guide](docs/deployment.md).

## Management Scripts

| Script | Purpose |
|---|---|
| `scripts/validate-jenkins.sh` | Validate prerequisites and configuration |
| `scripts/deploy.sh` | Build and deploy Jenkins |
| `scripts/start.sh` | Start Jenkins |
| `scripts/stop.sh` | Stop Jenkins without deleting persistent data |
| `scripts/status.sh` | Check Jenkins status |
| `scripts/backup.sh` | Back up Jenkins data |
| `scripts/restore.sh` | Restore a Jenkins backup |

## Documentation

- [Architecture](docs/architecture.md)
- [Deployment](docs/deployment.md)
- [Backup and Restore](docs/backup-and-restore.md)
- [Security](docs/security.md)
- [Troubleshooting](docs/troubleshooting.md)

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
\nWebhook delivery test: 2026-11-29T19:27:36+01:00
