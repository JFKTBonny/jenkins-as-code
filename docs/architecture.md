# Jenkins-as-Code Architecture

## 1. Project Overview

This project provides a containerized Jenkins deployment managed through
Jenkins Configuration as Code (JCasC).

The objective is to make Jenkins configuration reproducible, maintainable,
and easier to deploy and recover.

## 2. Architecture Components

### Jenkins Controller

- Runs as a Docker container.
- Container name: `jenkins-controller`.
- Compose service: `jenkins`.
- Custom image: `custom-jenkins:1.0`.
- Local HTTP endpoint: `http://localhost:8090/jenkins/` (bound to `127.0.0.1` only).
- Public endpoint: `https://bonnyzone.site/jenkins/` (through nginx and the Cloudflare Tunnel).
- Uses a persistent Docker volume: `jcasc_jenkins_home`.

### Jenkins Configuration as Code

Jenkins configuration is maintained in YAML files:

- `casc/jenkins.yaml`: Jenkins core configuration, security and authorization.
- `casc/docker-cloud.yaml`: Docker Cloud and agent templates.

JCasC is loaded from:

`/var/jenkins_home/casc_configs`

### Docker Cloud Agents

The controller provisions specialized, ephemeral Docker agents.

| Agent          | Image                               | Label             |
| -------------- | ----------------------------------- | ----------------- |
| Python         | santonix/jenkins-agent-python:local | python            |
| Node.js        | santonix/jenkins-agent-node:local   | node              |
| Java/Maven     | santonix/jenkins-agent-java:local   | java              |
| Docker Builder | santonix/jenkins-agent-docker:local | container-builder |

Each agent template is configured with one executor.

The Docker Builder agent has access to the Docker socket and is intended
for trusted jobs only.

### Docker Networking

The controller and agents communicate through the Docker network:

`jenkins-network`

The Docker socket is mounted into the controller to allow Docker Cloud
to provision agent containers.

Inbound agents reach the controller on `jenkins:8080` and `jenkins:50000`
inside this network. Port 50000 is not published on the host.

### Reverse Proxy (nginx)

- Container name: `jenkins-proxy`. Compose service: `nginx`.
- Configuration: `nginx/jenkins.conf`.
- Terminates HTTPS for `bonnyzone.site` with a Let's Encrypt wildcard
  certificate mounted read-only from `/etc/letsencrypt`.
- Forwards `/jenkins/` to `jenkins:8080` with the `X-Forwarded-*` headers
  Jenkins needs to generate correct `https://` links.
- Published on `127.0.0.1:443` only, for local testing.

### Public Access (Cloudflare Tunnel)

- Container name: `jenkins-tunnel`. Compose service: `cloudflared`.
- Opens an outbound-only connection to Cloudflare, so the home router
  keeps ports 80 and 443 closed.
- Cloudflare routes `bonnyzone.site` through the tunnel to
  `https://jenkins-proxy:443`.
- Enabled with `COMPOSE_PROFILES=tunnel` and `CLOUDFLARE_TUNNEL_TOKEN`
  in `.env`.

### Afro Market shop (second public site)

The e-commerce services built by the pipelines also run on this host, as a
separate Compose project (`shop`, file `services/compose.yaml`):

- Public endpoint: `https://afro-shop.bonnyzone.site/`, through a **second
  tunnel** with its own token (`SHOP_TUNNEL_TOKEN` in `services/.env`),
  routed to the shop's gateway (`gateway:8080`). Local: `http://localhost:8084/`.
- Its own networks (`shop-edge`, `shop-services`, `shop-data`). No shop
  container is on `jenkins-network` or mounts the Docker socket, so the
  public shop has no path into Jenkins.
- Design and operations: [ecommerce-architecture.md](ecommerce-architecture.md)
  and [services/README.md](../services/README.md).

```text
Jenkins                                         Afro Market shop

Browser / GitHub webhook                        Shoppers
        │ HTTPS                                     │ HTTPS
        ▼                                           ▼
Cloudflare edge (bonnyzone.site,                Cloudflare edge (afro-shop.bonnyzone.site)
optional Cloudflare Access login)                   ▲ outbound tunnel, its own token
        ▲ outbound tunnel                           │
        │                                       cloudflared (shop-edge)
cloudflared                                         │ HTTP
        │ HTTPS                                     ▼
        ▼                                       gateway ──▶ catalog, inventory, orders,
nginx ──HTTP──▶ Jenkins controller ──▶ agents               payments (shop-services);
           (jenkins-network)                                Postgres, Redis, RabbitMQ,
                                                            Kafka (shop-data)
```

## 3. Persistent Storage

Jenkins data is stored in the named Docker volume:

`jcasc_jenkins_home`

The volume preserves Jenkins configuration, users, jobs, plugins,
credentials and other Jenkins runtime data across container restarts
and recreations.

## 4. Project Directory Structure

```text
JCasC/
├── agents/
│   ├── docker-builder/
│   ├── java/
│   ├── node/
│   └── python/
├── casc/
│   ├── docker-cloud.yaml
│   └── jenkins.yaml
├── docs/
├── jobs/
│   ├── agent-tests.groovy
│   └── jenkins-as-code-multibranch.groovy
├── nginx/
│   └── jenkins.conf
├── plugins/
│   └── plugins.txt
├── scripts/
├── services/
├── .env.example
├── .gitignore
├── .yamllint
├── Dockerfile
├── docker-compose.yaml
├── Jenkinsfile
├── README.md
└── notes.txt
```

- `jobs/`: Job DSL scripts loaded by JCasC (agent smoke tests and the
  multibranch pipeline for this repository).
- `nginx/`: reverse-proxy configuration.
- `services/`: the e-commerce microservices (gateway, catalog, inventory, orders, payments) and their shared infrastructure, built by the DevSecOps pipelines. See [ecommerce-architecture.md](ecommerce-architecture.md).
- `Jenkinsfile`: PR validation pipeline (shellcheck, yamllint, structure).

The Compose project name is fixed to `jcasc` in `docker-compose.yaml`,
so the volume is always `jcasc_jenkins_home`, whatever the clone
directory is called.

## 5. Security Considerations

- Credentials are supplied through environment variables.
- Actual environment files are excluded from Git.
- Jenkins users have separate authorization levels.
- The developer account follows least-privilege principles.
- Docker socket access is privileged and must be restricted to trusted jobs.

## 6. High-Level Architecture Flow

1. Docker Compose starts the Jenkins controller, nginx and, when enabled,
   the Cloudflare Tunnel.
2. Jenkins loads its configuration through JCasC, including the Job DSL
   scripts in `jobs/`.
3. Jenkins initializes authentication and authorization.
4. Users and GitHub webhooks reach Jenkins through Cloudflare, the tunnel
   and nginx. Shoppers reach the Afro Market shop through its own tunnel;
   that stack is started separately, from `services/`.
5. Docker Cloud provisions agents when jobs request matching labels.
6. Agents execute workloads and terminate when no longer needed.
7. Jenkins data persists in the named Docker volume.
