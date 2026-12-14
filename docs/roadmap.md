# Roadmap

Where this Jenkins-as-Code project stands and what comes next. Each phase has:

- a goal
- what is in scope
- **Done when**: checks you can verify, so a phase clearly ends
- its status

Rules that apply to every phase:

- **Security is part of every phase, not a phase of its own.** Each phase must keep the security baseline (section 2) intact and pass its own gates.
- **One phase, or one part of a phase, = one feature branch** cut from `develop`. It merges only when its pipeline is green. `develop` needs no approval; `main` needs a second account to approve.
- **Small steps.** If a part cannot be finished and proven in one branch, split it.

Last update: 2026-12-10.

---

## 1. Overview

```mermaid
flowchart LR
  P1[1 Jenkins image] --> P2[2 Configuration as code] --> P3[3 Deploy & validate]
  P3 --> P4[4 Pipeline automation] --> P5[5 DevSecOps services]
  P5 --> P6[6 Hardening backlog]
  P6 --> P7[7 Registry & signed images]
  P7 --> P8[8 Kubernetes]
  P8 --> P9[9 GitOps with ArgoCD]
  P9 --> P10[10 Policy & DAST]
  P10 --> P11[11 Observability]
  classDef done fill:#d4edda,stroke:#28a745
  classDef wip fill:#fff3cd,stroke:#ffc107
  class P1,P2,P3,P4,P5 done
  class P6 wip
```

| # | Phase | Status |
|---|---|---|
| 1 | Jenkins Docker image | ✅ done |
| 2 | Configuration as code (JCasC) | ✅ done |
| 3 | Deployment & validation | ✅ done |
| 4 | Pipeline automation | ✅ done |
| 5 | DevSecOps pipelines for the services | ✅ done (PR #8, 2026-12-09) |
| 6 | Hardening backlog | ⬜ next |
| 7 | Registry, push & signed images | ⬜ |
| 8 | Kubernetes (local cluster, pod agents) | ⬜ |
| 9 | GitOps deployments with ArgoCD | ⬜ |
| 10 | Admission policy & real DAST | ⬜ |
| 11 | Observability | ⬜ |
| E | E-commerce domain (runs alongside 6–11) | 🟡 step 1 of 6 |

---

## 2. Security baseline: already in place, keep it intact

Every later phase must preserve these:

| Control | Where |
|---|---|
| The controller runs no builds (`numExecutors: 0`); builds run in throwaway agent containers | `casc/jenkins.yaml`, `casc/docker-cloud.yaml` |
| Login required; matrix authorization (admin / developer) | `casc/jenkins.yaml` |
| Secrets only in `.env` (git-ignored) and Jenkins credentials, never in the repo | `.env.example`, `credentials:` in JCasC |
| Jenkins and SonarQube bound to `127.0.0.1`; public access only through nginx with TLS, via a Cloudflare Tunnel (router ports stay closed) | `docker-compose.yaml`, `nginx/` |
| Plugins pinned to exact versions | `plugins/plugins.txt` |
| Pipeline tools pinned and checksum-verified, baked into images | `agents/` |
| Branch protection: PRs required; `main` needs a second approver | `scripts/repo-branches-security.sh` |
| Pipeline gates: secrets, SAST, quality gate, SCA, IaC, image scan | `services/*/Jenkinsfile` |

---

## 3. Completed phases

### Phase 1: Jenkins Docker image ✅

- `Dockerfile` based on `jenkins/jenkins:lts-jdk21`, with plugins installed from `plugins/plugins.txt` (102 plugins, pinned)
- `docker-compose.yaml` with the `jenkins_home` volume
- **Done:** image builds, controller starts with every plugin loaded.

### Phase 2: Configuration as code ✅

- `casc/jenkins.yaml`: security realm, admin and developer users from `.env`, global matrix authorization, credentials
- `casc/docker-cloud.yaml`: agent templates (python, node, java, docker-builder, devsecops)
- Job DSL seeds jobs from `jobs/*.groovy`
- **Done:** a fresh `jenkins_home` comes up fully configured, with no manual steps in the UI.

### Phase 3: Deployment & validation ✅

- `scripts/validate-jenkins.sh` (also `--pre-deploy`), `deploy.sh`, `start.sh`, `stop.sh`, `status.sh`
- nginx with TLS (wildcard Let's Encrypt cert), Cloudflare Tunnel, `https://bonnyzone.site/jenkins`
- **Done:** validation passes and login works locally and publicly.

### Phase 4: Pipeline automation ✅

- The repo's own multibranch pipeline (shellcheck, yamllint), triggered by the GitHub webhook through the tunnel
- Smoke-test jobs for the python, node, java and docker-builder agents
- **Done:** every PR to `develop`/`main` is built and reported on GitHub. Baseline reached on 2026-12-08 (`develop` = `main`).

---

## 4. Latest completed phase

### Phase 5: DevSecOps pipelines for the services ✅

Five sample APIs (`services/`), each with a 17-stage DevSecOps pipeline (see [devsecops-tutorial.md](devsecops-tutorial.md) and [services-pipelines.md](services-pipelines.md)).

- [x] Jenkins infrastructure: `docker` agent, SonarQube with its quality-gate webhook, `services/*` jobs, credentials
- [x] Tools baked into images (`agents/devsecops`, `agents/build/*`)
- [x] Shared host caches for Trivy and Dependency-Check
- [x] All five green: builds #15 and #16 (2026-12-09)
- [x] PR #8 `feature/services-samples` → `develop` opened
- [x] **PR #8 merged** (2026-12-09, `f9b138d`)
- [x] `services/compose.yaml`: run all five locally

**Done:** PR #8 merged; the five jobs run on `develop`.

---

## 5. Next phases

### Phase 6: Hardening backlog

Items found during phases 1–5. Each one is small and gets its own branch.

| Item | Why | Done when |
|---|---|---|
| **Pin the Jenkins base image** (`jenkins/jenkins:<version>-lts-jdk21`, ideally by digest) | `lts-jdk21` moves while plugins are pinned: one day a rebuild breaks startup | `Dockerfile` names an exact version; an upgrade is a reviewed PR |
| **Plugin/core update routine** | pinned versions go stale and collect CVEs | a documented monthly check (Jenkins security advisories + plugin update), tested on a branch |
| **Restore test** | `backup.sh` exists, but a backup is unproven until restored | backup restored into a fresh volume; Jenkins starts with jobs and credentials; steps written in `docs/backup-and-restore.md` |
| **Disk housekeeping** | disk is 84 % used; images, the Trivy cache (~3.4 GB) and SonarQube data grow | scheduled `docker image prune` / builder prune; alert or check in `status.sh` above 85 % |
| **Base-image refresh** | runtime images lag behind security updates (glibc CVE hit dotnet and java) | a weekly scheduled build of the five services, so the Trivy gate catches new CVEs before a release does |
| **Multibranch discovery for `develop`** | `strategyId(1)` hides `develop` while a `develop → main` PR is open | decision taken (strategy 3, or a separate source for `develop`/`main`) before the next promotion PR |
| **Second approver for `main`** | `main` needs real two-person review | a second account or collaborator exists; promotion PR approved by them |
| **TLS renewal** | the wildcard cert needs a manual DNS-01 renewal and expires 2027-03-07 | renewed before 2027-02-21 (2 weeks of margin), or automated with the Cloudflare DNS API |

**Phase done when:** every row's "Done when" is met.

### Phase 7: Registry, push & signed images

Stages 13–17 of the service pipelines are placeholders (`registry.example.com`). Make the first of them real.

- Choose a registry: **GHCR** (free, tied to the GitHub repo) or a local `registry:2` on `jenkins-network`
- Credentials: `registry-creds`; generate the cosign key pair (`cosign-key`, `cosign-password`); commit `cosign.pub`
- Enable stage 13 for `main`: push by digest, `cosign sign`, `cosign attest` with the CycloneDX SBOM
- Image tags: commit SHA, not only the build number

**Done when:** a `main` build pushes all five images, and `cosign verify` succeeds against `cosign.pub` from another machine.

### Phase 8: Kubernetes

- Local cluster: **k3d** (k3s in Docker), which fits the host (12 CPUs, ~13 GB RAM free)
- Namespaces `staging` and `production`, and the five `k8s/deployment.yaml` manifests (Deployment + Service) applied
- **Jenkins Kubernetes plugin:** agents become pods in the cluster. This removes `docker.sock` from the controller, the biggest remaining privilege on the host. Image builds move to rootless BuildKit or Kaniko.

**Done when:** the five apps run healthy in `staging`; a services pipeline runs entirely on pod agents; the controller no longer mounts `docker.sock`.

### Phase 9: GitOps deployments with ArgoCD

This changes the deployment model, not just the tooling:

| Today | With ArgoCD |
|---|---|
| Jenkins runs `kubectl set image` (stages 14, 17) | Jenkins **commits the new image tag** to a GitOps repo (or opens a PR) |
| Approval = Jenkins `input` step | Approval = **merging the promotion PR** in Git, which is auditable |
| Cluster state = whatever was applied last | Cluster state = what is in Git; ArgoCD reverts drift |

- A GitOps repo (or a `deploy/` folder) with Kustomize overlays `staging` and `production`
- ArgoCD in the cluster, one Application per environment
- Remove the `kubectl` deploy stages from the Jenkinsfiles (two tools must not fight over the same deployments)

**Done when:** a merge to `main` ends with ArgoCD syncing the new signed image to `staging` with no `kubectl` call from Jenkins, and production changes only through a merged promotion PR.

### Phase 10: Admission policy & real DAST

- **Kyverno** (or Sigstore policy-controller): the cluster refuses any image not signed with the project key. This enforces in the cluster what stage 17 does in the pipeline, and nothing can bypass it, not even a manual `kubectl`.
- Policies for the pod security already in the manifests (non-root, read-only rootfs, no privilege escalation)
- **OWASP ZAP** against the real staging URL after each sync; drop `-I` so DAST becomes a gate

**Done when:** an unsigned image is rejected by the cluster (tested on purpose); the ZAP baseline is clean and its stage fails on new warnings.

### Phase 11: Observability

- Prometheus + Grafana (in the cluster): Jenkins (`prometheus` plugin), the five apps, ArgoCD, node metrics
- Alerts: failed `main` builds, disk > 85 %, certificate expiry < 14 days, an ArgoCD app out of sync
- Optional: Loki for logs

**Done when:** one dashboard shows Jenkins, cluster and app health, and each alert has been triggered once on purpose.

### Track E: E-commerce domain

The five services become **Afro Market**, a shop for African products with a storefront and a
back-office, using Postgres, Redis, RabbitMQ and Kafka. The design and contracts are in
[ecommerce-architecture.md](ecommerce-architecture.md). It runs alongside phases 6–11: each later
phase then has real services that talk to each other to work with (more NetworkPolicies, more
images to sign, more to observe).

- [x] Step 1: architecture, shared infrastructure in `services/compose.yaml`, folders renamed
      after their role (`gateway`, `catalog`, `inventory`, `orders`, `payments`)
- [x] Steps 2–6, delivered together on `feature/afro-market` (2026-12-14): catalog, inventory,
      payments, orders, gateway with the storefront and back-office UI, `scripts/ecommerce-e2e.sh`
- [ ] The whole shop on Kubernetes (with the k3d phase)

**Done when:** `scripts/ecommerce-e2e.sh` buys a product through the gateway in compose, a declined
payment releases its stock, and all five pipelines are green.

---

## 6. Constraints and risks

| Risk | Impact | Mitigation |
|---|---|---|
| Single host: Jenkins, SonarQube, agents, the shop infrastructure (~0.5 GB idle), and later k3d + ArgoCD | RAM and disk pressure | agent `instanceCap` 2; disk housekeeping (phase 6); watch with `status.sh` |
| `docker.sock` is root-equivalent | a malicious pipeline owns the host | only this repo's branches and PRs build (no forks); removed in phase 8 |
| Upstream image and tool updates break gates | red builds unrelated to the change | pinned versions, weekly refresh builds, fix at the root cause |
| Solo maintainer | `main` promotion blocked on a second approver | keep `develop` as the reference branch until a collaborator exists |
| Manual certificate renewal | public site breaks on 2027-03-07 | calendar reminder; automate DNS-01 |

---

## 7. How to update this file

- Tick items and change statuses in the same PR that finishes them.
- Add new items to the right phase's table with a "Done when".
- Keep the overview table (section 1) and the diagram classes in step.
