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

| Variable | Purpose |
|---|---|
| `JENKINS_ADMIN_ID`, `JENKINS_ADMIN_PASSWORD` | Administrator account |
| `JENKINS_DEV_ID`, `JENKINS_DEV_PASSWORD` | Developer account |
| `DOCKER_GID` | Group ID of `/var/run/docker.sock` (`stat -c %g /var/run/docker.sock`) |
| `GITHUB_USERNAME`, `GITHUB_TOKEN` | GitHub Branch Source credentials |
| `GITHUB_WEBHOOK_SECRET` | Webhook signature secret (`openssl rand -hex 32`); same value in GitHub |
| `CLOUDFLARE_TUNNEL_TOKEN` | Cloudflare Tunnel token (see section 6) |
| `COMPOSE_PROFILES` | Set to `tunnel` once the tunnel token is filled in |

Never commit `.env` to Git.

## 3. Deploy Jenkins

From the project root:

```bash
./scripts/deploy.sh
```

The deployment script:

1. Runs `validate-jenkins.sh --pre-deploy` (Docker, Compose file,
   configuration files, agent images).
2. Builds the custom Jenkins image.
3. Starts the stack (`docker compose up -d`), recreating containers whose
   configuration changed.
4. Waits for Jenkins HTTP readiness.
5. Runs the full `validate-jenkins.sh` (container, JCasC, nginx, HTTPS).

## 4. Lifecycle Management

The lifecycle scripts can be run from any directory and manage the
whole stack: Jenkins, nginx and (when enabled) the Cloudflare Tunnel.

### Start Jenkins

```bash
./scripts/start.sh
```

Creates missing containers and starts stopped ones, without recreating
existing containers.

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

| Access | URL |
|---|---|
| Local (this host only) | `http://localhost:8090/jenkins/` |
| Public | `https://bonnyzone.site/jenkins/` |

Log in using the administrator or developer account.

## 6. Public HTTPS Access (Cloudflare Tunnel)

The home router keeps ports 80 and 443 closed. Public traffic arrives
through an outbound Cloudflare Tunnel.

One-time setup in Cloudflare:

1. Add `bonnyzone.site` to a Cloudflare account (Free plan) and switch
   the nameservers at the registrar to the ones Cloudflare provides.
2. In Cloudflare DNS, delete any `A` record for `bonnyzone.site`.
3. SSL/TLS: set the mode to **Full (strict)** and enable
   **Always Use HTTPS**.
4. Zero Trust → Networks → Tunnels → create a `cloudflared` tunnel.
   Copy its token into `.env` as `CLOUDFLARE_TUNNEL_TOKEN` and set
   `COMPOSE_PROFILES=tunnel`.
5. Add a public hostname: domain `bonnyzone.site`, service
   `HTTPS` → `jenkins-proxy:443`, TLS origin server name
   `bonnyzone.site`.
6. Recommended: Zero Trust → Access → Applications:
   - `bonnyzone.site/jenkins`: Allow, your e-mail address only.
   - `bonnyzone.site/jenkins/github-webhook`: Bypass, Everyone.
7. Run `./scripts/start.sh`.

GitHub webhook settings:

- Payload URL: `https://bonnyzone.site/jenkins/github-webhook/`
- Content type: `application/json`
- Secret: the value of `GITHUB_WEBHOOK_SECRET` from `.env`

### The Afro Market shop

The demo shop has its own stack and its own tunnel. It is started from
`services/`, not by `scripts/start.sh`:

```bash
cd services
docker compose --profile tunnel up -d    # needs SHOP_TUNNEL_TOKEN in services/.env
```

Full steps, including Cloudflare's **Always Use HTTPS** setting, are in
[services/README.md](../services/README.md#put-the-shop-on-the-internet-cloudflare-tunnel).

## 7. TLS Certificate Renewal

The certificate is a Let's Encrypt wildcard (`*.bonnyzone.site`) issued
with a manual DNS challenge, stored as `bonnyzone.site-0001`. It does not
renew automatically. Before it expires (`notAfter` 2027-03-07):

```bash
sudo certbot certonly --manual --preferred-challenges dns \
     -d bonnyzone.site -d '*.bonnyzone.site' --cert-name bonnyzone.site-0001
docker exec jenkins-proxy nginx -s reload
```

## 8. Docker Compose Operations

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

## 9. Important Data Protection Rule

Do not use:

```bash
docker compose down -v
```

The `-v` option removes named volumes and can permanently delete
persistent Jenkins data.

Use the lifecycle scripts for normal start and stop operations.
