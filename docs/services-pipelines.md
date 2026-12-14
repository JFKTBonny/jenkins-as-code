# Services DevSecOps Pipelines

> **Renamed on 2026-12-10.** The folders, jobs and app names now say what each service does:
> `dotnet` → `orders`, `golang` → `inventory`, `java-springboot` → `catalog`,
> `nodejs` → `gateway`, `python` → `payments` (see [ecommerce-architecture.md](ecommerce-architecture.md)).
> This page is the record of how the pipelines were made green, so it keeps the old names.

How the five sample services in `services/` (dotnet, golang,
java-springboot, nodejs, python) were made to run their own DevSecOps
pipelines on this Jenkins. Covered here: the tools, credentials, directories
and networks, the order of the changes, and every problem found on the way
with its fix.

Work branch: `feature/services-samples`. Gate: each `services/<app>`
pipeline must pass on Jenkins before the branch is merged into `develop`.

---

New to DevSecOps? Read [devsecops-tutorial.md](devsecops-tutorial.md) first: it explains the concepts, then every stage's tools.

## 1. The big picture

```mermaid
flowchart LR
    GH[GitHub<br/>JFKTBonny/jenkins-as-code] -- "webhook (push / PR)" --> CF[Cloudflare Tunnel] --> NX[nginx] --> JC

    subgraph host[Docker host]
      subgraph jnet[jenkins-network]
        JC[Jenkins controller<br/>0 executors]
        AG[devsecops agent<br/>label: docker]
        SQ[SonarQube 26.12]
        BC[build containers<br/>python / golang / maven / node / dotnet]
        SC[sonar-scanner-cli]
      end
      subgraph snet[sonar-internal - no internet]
        DB[(Postgres 17)]
      end
      SOCK[/var/run/docker.sock/]
      WS[(host folder<br/>DOCKER_AGENT_WORKDIR)]
    end

    JC -- "starts on demand (Docker cloud)" --> AG
    AG -- "docker run via socket" --> SOCK
    SOCK -. creates .-> BC
    SOCK -. creates .-> SC
    SC -- "analysis" --> SQ
    SQ -- "signed quality-gate webhook" --> JC
    SQ --- DB
    AG --- WS
    BC --- WS
```

- **Nothing runs on the controller.** Every build runs in a fresh agent
  container that the Docker cloud starts for the build and removes after it.
- **Build and test steps run in build images** (`docker.image(...).inside`):
  the upstream language image, or for golang, python and dotnet a local image
  from `agents/build/` that adds that language's scanners (section 4.4).
  The agent starts them through the host's Docker socket, so they are
  *siblings* of the agent on the host, not nested inside it.
- **Security tools** (gitleaks, trivy, syft, cosign, kubectl, semgrep,
  checkov) are baked into the agent image at pinned versions and run inside
  the agent container. A build downloads no tools, only data (Semgrep rules,
  the Trivy DB, dependencies).
- **SonarQube** is a long-running compose service. Its database sits on an
  internal network that nothing else uses.

---

## 2. Step 1: restore the services on a clean branch

`develop` and `main` were identical, so they became the baseline. The services
had been merged in PR #6 and reverted in PR #7, which means their commits were
already part of `develop`'s history and merging the old branch again would have
changed nothing.

| Action | Result |
|---|---|
| Deleted the merged branches (`feature/public-https`, `feature/service-node`, `revert/pr-6-services`, local `feature/security-hardening`) | only `develop`, `main` and `feature/services-samples` remain |
| Fast-forwarded `feature/services-samples` to `develop` | no force-push needed |
| `git revert 9b30f11` (reverted the revert) | commit `de78a7d`: the services are back, with files identical to the original branch |

---

## 3. Step 2: Jenkins plugins

Added to `plugins/plugins.txt` and pinned, with their dependencies resolved by
`jenkins-plugin-cli` against the existing list:

| Plugin | Why |
|---|---|
| `docker-workflow` | `docker.image(...).inside` in every Jenkinsfile |
| `sonar` | `withSonarQubeEnv`, `waitForQualityGate` |
| `warnings-ng` | `recordIssues` publishes every SARIF report |
| deps: `analysis-model-api`, `data-tables-api`, `forensics-api`, `jsoup` | required by the above |

Applied with `docker compose up -d --build jenkins`.

---

## 4. Step 3: the `docker` agent

### 4.1 Agent image: `agents/devsecops/Dockerfile`

Based on `jenkins/inbound-agent:latest-jdk21`, it adds:

- `docker-ce-cli` and `docker-buildx-plugin`: to start build containers and build images
- `git`: gitleaks reads the history
- gitleaks, trivy, syft, cosign and kubectl in `/usr/local/bin`, each pinned
  by an `ARG` and checked against its release's checksum file
- semgrep and checkov, pinned, each in its own venv (`/opt/semgrep`,
  `/opt/checkov`) linked onto the `PATH`
- a last `RUN` that starts every tool, so a broken version fails the image
  build instead of a pipeline

Stage 2 of every Jenkinsfile (*Security Tools*) only prints the versions.

The image is built locally like the other agents (the cloud uses `PULL_NEVER`):

```bash
scripts/build-agent-images.sh devsecops
```

### 4.2 Docker cloud template: `casc/docker-cloud.yaml`

| Setting | Value | Reason |
|---|---|---|
| `labelString` | `docker` | what `agent { label 'docker' }` asks for |
| `instanceCapStr` | `2` | at most 2 pipelines at once (`containerCap` raised 4 → 6) |
| `cpus` / `memoryLimit` | `4` / `6144` MB | semgrep, checkov and trivy run inside the agent |
| `extraGroups` | `${DOCKER_GID}` | lets the agent's `jenkins` user use the socket |
| mount | `/var/run/docker.sock` | Docker access |
| mount | `${DOCKER_AGENT_WORKDIR}` → **same path** | see 4.3 |
| `remoteFs` | `${DOCKER_AGENT_WORKDIR}` | the workspace lives in that folder |

### 4.3 Why the workspace has the same path on the host and in the agent

A build container is started by the **host's** Docker daemon. When a pipeline
runs `docker run -v "$WORKSPACE:/usr/src" ...`, the daemon looks for
`$WORKSPACE` **on the host**, not inside the agent.

```mermaid
flowchart TB
    subgraph wrong["Default agent workspace (/home/jenkins/agent)"]
      A1[agent: /home/jenkins/agent/workspace/x] -.->|"docker run -v $WORKSPACE"| H1[host: /home/jenkins/agent/... does not exist<br/>container sees an empty folder]
    end
    subgraph right["Same-path bind mount (used here)"]
      A2[agent: /home/bonny/jenkins-agent-work/workspace/x] ==>|"docker run -v $WORKSPACE"| H2[host: /home/bonny/jenkins-agent-work/workspace/x<br/>same files]
    end
```

The host folder `/home/bonny/jenkins-agent-work` belongs to uid 1000, the same
uid as the agent's `jenkins` user. It also holds `cache/dependency-check`, the
NVD database, which therefore survives `cleanWs`.

---

### 4.4 Build images: `agents/build/<lang>/Dockerfile`

Tools that must run next to the language toolchain are baked into a build
image instead of being installed on every run. Each is the upstream image
plus pinned tools:

| Image | Based on | Adds | Used for |
|---|---|---|---|
| `santonix/ci-golang:local` | `golang:1.26-bookworm` | gotestsum, gosec, govulncheck (in `/usr/local/bin`, outside the workspace `GOPATH`) | tests, SAST, SCA |
| `santonix/ci-python:local` | `python:3.13-slim` | pytest + pytest-cov (system site-packages); bandit and pip-audit (own venvs) | tests, SAST, SCA |
| `santonix/ci-dotnet:local` | `mcr.microsoft.com/dotnet/sdk:10.0` | dotnet-sonarscanner in `/opt/dotnet-tools` (on the `PATH`; `DOTNET_CLI_HOME` points at the workspace) | SonarQube |

java (`maven:3.9-eclipse-temurin-21`) and nodejs (`node:24-bookworm`) keep
the upstream image: their scanners are Maven plugins or project
dependencies, and SonarQube for nodejs, golang and python runs in the
`sonarsource/sonar-scanner-cli` container.

python creates the project venv with `--system-site-packages` and runs
`python -m pytest`: the image's `pytest` script would use the system
interpreter and not see the project's packages.

`docker.image(...).inside` pulls an image only when it is missing, and these
`:local` tags exist nowhere else, so build them on the Docker host before the
first run and after editing a Dockerfile:

```bash
scripts/build-agent-images.sh            # all four
scripts/build-agent-images.sh python     # one
```

---

## 5. Step 4: SonarQube

### 5.1 Compose services (`docker-compose.yaml`)

| Service | Image | Networks | Exposed |
|---|---|---|---|
| `sonarqube` | `sonarqube:26.12.0.136340-community` | `jenkins-network`, `sonar-internal` | `127.0.0.1:9000` only (not through nginx or the tunnel) |
| `sonar-db` | `postgres:17-alpine` | `sonar-internal` (`internal: true`, no internet) | none |

Volumes: `sonarqube_data`, `sonarqube_extensions`, `sonarqube_logs`, `sonar_db`.

### 5.2 One-time setup (done through the SonarQube API)

1. Changed the default `admin/admin` password to `SONAR_ADMIN_PASSWORD`.
2. Generated a **global analysis token** named `jenkins` and saved it as `SONAR_TOKEN`.
3. Allowed webhooks to the `jenkins-network` subnet:
   `sonar.validateWebhooks.allowedAddresses = 172.21.0.0/16`. By default,
   SonarQube refuses webhooks to private addresses.
4. Created the webhook `jenkins` → `http://jenkins:8080/jenkins/sonarqube-webhook/`,
   signed with `SONAR_WEBHOOK_SECRET`.
5. Turned on `sonar.forceAuthentication = true`: nothing is visible without logging in.

> If `jenkins-network` is ever recreated with another subnet, update the
> allowed address in step 3.

### 5.3 Quality-gate flow

```mermaid
sequenceDiagram
    participant P as Pipeline (agent)
    participant S as sonar-scanner container
    participant Q as SonarQube
    participant J as Jenkins controller
    P->>S: docker run --network jenkins-network ...
    S->>Q: upload analysis (SONAR_TOKEN)
    S-->>P: .scannerwork/report-task.txt (task id)
    P->>J: waitForQualityGate (reads the task id)
    Q->>J: POST /sonarqube-webhook/ (HMAC with webhook secret)
    J-->>P: gate OK or FAILED
```

---

## 6. Step 5: credentials and `.env`

Every secret lives in `.env` (git-ignored, mode 600). CasC turns them into
Jenkins credentials, and the pipelines use them by ID only.

| `.env` variable | Jenkins credential ID | Used by |
|---|---|---|
| `SONAR_TOKEN` | `sonarqube-token` (string) | `withSonarQubeEnv('sonarqube')`, all 5 services |
| `SONAR_WEBHOOK_SECRET` | `sonarqube-webhook-secret` (string) | Jenkins checks the signatures of SonarQube webhooks |
| `NVD_API_KEY` | `nvd-api-key` (string, optional) | OWASP Dependency-Check (java) |
| `SONAR_DB_PASSWORD` | none | sonarqube ↔ postgres only |
| `SONAR_ADMIN_PASSWORD` | none | human login at http://127.0.0.1:9000 (user `admin`) |
| `DOCKER_AGENT_WORKDIR` | none | agent workspace path (section 4.3) |

Also configured in CasC (`casc/jenkins.yaml`): the SonarQube server named
`sonarqube` at `http://sonarqube:9000`, using the token and webhook-secret
credentials above.

Credentials used **only on `main`** (`registry-creds`, `cosign-key`,
`cosign-password`, `kubeconfig-staging`, `kubeconfig-prod`) are not
configured yet. See section 10.

Changing a value in `.env` takes effect after `docker compose up -d jenkins`,
which recreates the controller so it reads the environment again.

---

## 7. Step 6: the jobs (`jobs/services-multibranch.groovy`)

A `services` folder with one multibranch job per service:

| Setting | Value |
|---|---|
| Script path | `services/<app>/Jenkinsfile` |
| Branches built | `develop`, `feature/*`, and PRs (`main` is excluded, see section 10) |
| Discovery | branches not filed as PRs, plus PR heads (same as the existing job) |
| Triggers | GitHub webhook, with a daily scan as fallback |
| Retention | Jenkinsfile `buildDiscarder`: last **3** builds per branch; jobs of deleted branches: 3 kept |

The same 3-build retention applies to every job on this Jenkins: the root
`Jenkinsfile` (`jenkins-as-code-multibranch`) and the agent smoke tests
(`logRotator` in `jobs/agent-tests.groovy`).

> Job DSL in CasC runs before Jenkins loads jobs from disk, so a **new**
> folder only appears after one more controller restart. This happened on
> the first deployment.

---

## 8. Step 7: Jenkinsfile changes (all five services)

The Jenkinsfiles were written for a repository with the service at the root.
Here every service lives in `services/<app>`.

| Change | Why |
|---|---|
| `SERVICE_DIR = 'services/<app>'`, and every stage after Checkout wrapped in `dir(env.SERVICE_DIR)` | build, test and scan the service, not the whole repo |
| Report and junit paths prefixed with `${env.SERVICE_DIR}`; `$WORKSPACE/$SERVICE_DIR` in `docker run -v` | archived reports and SARIF are found |
| Scanner containers run with `--network jenkins-network` | they reach `http://sonarqube:9000` |
| `-Dsonar.working.directory=/usr/src/.scannerwork` | the scanner image defaults to `/tmp`, so `report-task.txt` never reached the workspace |
| gitleaks `--log-opts="-- ."` | scan only this service's history (section 9) |
| Tool versions: gitleaks 8.30.1, trivy 0.77.0, syft 1.57.2, from release tarballs | trivy 0.56.2 had been removed from GitHub; piping `install.sh` from `main` was a supply-chain risk |
| checkov `--output-file-path console,reports/checkov.sarif` | newer checkov expects a file, not a folder |
| `buildDiscarder` keeps 3 builds | requested retention |
| *Install Security Tools* replaced by *Security Tools* (version print); `$BIN/`, `$VENV/`, `go install`, `pip install` of scanners and `dotnet tool install` removed | tools are baked into the agent and build images (sections 4.1, 4.4) |

All five files pass Jenkins' declarative linter
(`/pipeline-model-converter/validate`).

---

## 9. Step 8: run, fail, fix, repeat

Every fix was reproduced locally first (agent image, scanner container,
semgrep, gitleaks, trivy) and pushed as its own commit.

| # | Symptom | Root cause | Fix (commit) |
|---|---|---|---|
| 1 | Every pipeline failed in *Install Security Tools*, with no message | trivy v0.56.2 release removed (404); `install.sh` exited silently | current pinned versions, direct tarballs (`8af9abd`) |
| 2 | Gitleaks: 35 leaks | `generic-api-key` false positives: plugin version strings in `plugins/plugins.txt` | scan each service's own folder history (`3885f8e`) |
| 3 | *Quality Gate*: "Unable to guess SonarQube task id" | scanner wrote `report-task.txt` to `/tmp` inside its container | explicit `sonar.working.directory` (`0bfb9a1`) |
| 4 | java: `No plugin found for prefix 'sonar'` | the short prefix does not resolve | full coordinates `org.sonarsource.scanner.maven:sonar-maven-plugin:5.9.0.7382:sonar` (`8b94b61`) |
| 5 | nodejs: semgrep *express-check-csurf-middleware-usage* | stateless JSON API: no cookies or sessions, JSON-only bodies, so CSRF does not apply | `nosemgrep` with the reason written next to it (`8b94b61`). **Since Afro Market** the gateway has session cookies: the suppression now rests on `SameSite=Strict` plus an `X-CSRF-Token` header checked on every change (`services/gateway/src/session.js`), and the comment says so |
| 6 | python: pip-audit crash | container user has an unwritable `HOME` | `--cache-dir "$PIP_CACHE_DIR/pip-audit"` (`ac4dc0b`) |
| 7 | java: Dependency-Check "Invalid API Key, length 0" | an empty key is rejected, and it is also read from the environment | key optional, empty variable unset; NVD data cached on the host (`ca0dae3`, `764c95c`) |
| 8 | python: image scan, 7 HIGH | base image behind Debian security updates (openssl, zstd, glibc); pip's vendored setuptools listed in its SBOM | `apt-get upgrade` at build time; uninstall pip from the runtime image (`f9beb77`) |
| 9 | All pipelines: checkov "Is a directory: reports" | checkov output path is now a file | `reports/checkov.sarif` (`f9beb77`) |
| 10 | java: Trivy FS HTTP 429 from Maven Central | trivy fetched parent POMs online and the IP got rate-limited | offline scan using the build's `.m2` through a generated `settings.xml` (`764c95c`) |
| 11 | java: 29 HIGH/CRITICAL in dependencies | Spring Boot 3.5.6; even 3.5.16 kept 13, and the spring-webmvc CRITICAL is fixed only in Spring 7 | **Spring Boot 4.2.0** (`starter-webmvc`, `starter-webmvc-test`); tests green, 0 HIGH/CRITICAL in code and image (`764c95c`) |
| 12 | dotnet #12: Trivy image, glibc CVE-2026-136270 (HIGH) | `aspnet:10.0` lags behind Ubuntu security updates | `apt-get upgrade` in the runtime stage, as for python (`bbf516a`) |
| 13 | dotnet #13: Trivy FS "failed to download vulnerability DB" | every fresh agent downloaded the ~150 MB DB; under parallel builds it stalled | `TRIVY_CACHE_DIR` on the host (`<agent root>/cache/trivy`), shared by builds; tested with 3 concurrent scans |
| 14 | java #14: Trivy image, same glibc CVE-2026-136270 (HIGH) | `eclipse-temurin:21-jre-noble` lags behind Ubuntu security updates | `apt-get upgrade` in the runtime stage. #13 had timed out first, downloading the ~1 GB Java DB per build: fixed by the shared cache |
| 15 | catalog (afro-market #1): Trivy FS, 3 HIGH | kafka-clients pulls `lz4-java` 1.11.2 and `snappy-java` 1.1.10.7 | patched versions pinned in `dependencyManagement` (`1391ea6`) |
| 16 | inventory, orders (afro-market #2): Trivy image "cache may be in use by another process: timeout" | five parallel builds share `TRIVY_CACHE_DIR`; Trivy locks the on-disk scan cache for a whole scan | `TRIVY_CACHE_BACKEND=memory`: the scan cache per run, the vulnerability DB still shared (`8433ac5`) |

No check was switched off. Every gate still enforces its threshold.

---

## 10. Status and what is left

On `feature/services-samples`, build #15 of every service ran on commit
`44435b6` (2026-12-09):

| Service | Result |
|---|---|
| dotnet | ✅ #15 green |
| golang | ✅ #15 green |
| java-springboot | ✅ #15 green |
| nodejs | ✅ #15 green |
| python | ✅ #15 green |

All stages that run outside `main` passed: Gitleaks, build, tests,
Semgrep, language SAST, SonarQube and its quality gate, both SCA scans,
Checkov, image build, Trivy image scan and SBOM.

Later: on `feature/afro-market` (the services renamed and turned into the Afro Market
shop), build #3 of `services/{gateway,catalog,inventory,orders,payments}` was green on
2026-12-14 after fixes 15 and 16 (PR #11).

Next: the PR `feature/services-samples` → `develop`, with these results.

Known limitations, as decisions for later:

- **`main` stages are placeholders.** Push & Sign, Deploy, DAST and Approval
  use `registry.example.com`, Kubernetes credentials and a cosign key that do
  not exist. `main` is therefore excluded from the services jobs until a real
  registry and cluster exist.
- **The Docker socket is root on the host.** Any pipeline on the `docker`
  label is fully trusted. This is fine for this repository's own branches and
  PRs. PRs from forks are not built, and should stay that way.
- **Base images lag behind security updates.** The python, dotnet and java
  runtime stages run `apt-get upgrade`, so the Trivy gate keeps passing
  between upstream releases. Rebuild the images regularly.
- **Pinned tools need bumping.** The tools are baked into the agent and
  build images (sections 4.1, 4.4). Rebuild them with
  `scripts/build-agent-images.sh` after changing a version.
- **Every push rebuilds all five services** (multibranch jobs do not filter by
  path).

---

## 11. Day-to-day commands

```bash
# SonarQube UI (local only): http://127.0.0.1:9000  user: admin
grep '^SONAR_ADMIN_PASSWORD=' .env

# Rebuild the agent and build images after editing agents/devsecops or agents/build
scripts/build-agent-images.sh

# Apply .env, CasC or plugin changes
docker compose up -d --build jenkins

# Start or stop SonarQube
docker compose up -d sonarqube sonar-db
docker compose stop sonarqube sonar-db
```

Jenkins UI: **Services** folder → service → branch → build → *Artifacts* holds
`reports/` (SARIF, SBOMs, dependency reports); the *SARIF* page lists the
findings.
