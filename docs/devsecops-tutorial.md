# DevSecOps Tutorial

This tutorial has two parts:

- **Part 1** explains DevSecOps in general: what it is, why it exists, and its main ideas.
- **Part 2** goes through the pipeline in this repository (`services/<app>/Jenkinsfile`) stage by stage. For each stage it covers the tools used, how they are called, and what makes a build fail.

For the setup itself (agent, SonarQube, credentials, jobs), see
[services-pipelines.md](services-pipelines.md).

---

# Part 1: DevSecOps in general

## 1.1 From DevOps to DevSecOps

**DevOps** joined development and operations. Small changes flow through an automated pipeline (build, test, deploy) many times a day instead of in large, rare releases.

Security did not keep up. It often stayed a separate team that reviewed the software at the end, just before release. With weekly or daily releases, that final review either became a bottleneck or got skipped.

**DevSecOps** makes security part of the same pipeline. Security checks are automated and run on every change, and developers see the results within minutes, in the same place they see test failures.

> Security is everyone's job, and the pipeline enforces it.

## 1.2 Shift left

Picture the software lifecycle as a line from left (code) to right (production). The later a problem is found, the more it costs to fix:

| Found while... | Cost to fix |
|---|---|
| writing the code (IDE, pre-commit) | minutes |
| building the commit (CI pipeline) | an hour |
| testing in staging | days: rebuild, redeploy, retest |
| running in production | an incident, possibly a breach |

*Shift left* means moving checks as early as possible. Secret scanning and SAST run right after checkout. Nothing waits for a penetration test at the end.

DevSecOps also shifts **right**: images are scanned, signed, and checked again before deployment, and the running application is tested (DAST).

## 1.3 Defense in depth

No single scanner finds everything. A DevSecOps pipeline layers checks that look at different things:

| Layer | Question it answers | Typical tools |
|---|---|---|
| **Secrets scanning** | Did someone commit a password, token or key? | Gitleaks, TruffleHog |
| **SAST** (Static Application Security Testing) | Is *our* code written insecurely (injection, weak crypto...)? | Semgrep, SonarQube, gosec, Bandit |
| **SCA** (Software Composition Analysis) | Do our *dependencies* have known CVEs? | Trivy, OWASP Dependency-Check, npm audit, pip-audit, govulncheck |
| **IaC scanning** | Are our Dockerfiles / Kubernetes manifests misconfigured? | Checkov, tfsec, kube-linter |
| **Container image scanning** | Does the final image (OS packages + app) contain CVEs? | Trivy, Grype |
| **SBOM** (Software Bill of Materials) | What exactly is inside this image? | Syft, CycloneDX tools |
| **Signing / provenance** | Is the image we deploy the one we built? | Cosign (Sigstore) |
| **DAST** (Dynamic Application Security Testing) | Does the *running* app behave insecurely? | OWASP ZAP, Burp |

Most real applications are about 80–90 % third-party code, so SCA and image scanning catch far more issues than SAST alone.

## 1.4 Quality gates: fail the build

A scanner that only writes a report gets ignored. A DevSecOps pipeline sets **gates**: rules such as "no HIGH or CRITICAL vulnerability with a fix available" or "SonarQube quality gate passed". The build **fails** when a rule is broken.

Gates should be:

- **Strict on what matters**: secrets, reachable or high-severity CVEs, failed quality gates.
- **Reasoned when bypassed**: a false positive is suppressed in the code, with a written justification next to it (`#nosec ... -- reason`, `nosemgrep`). Turning the scanner off is not a fix.
- **Visible**: reports go into the build in a standard format (SARIF), so findings appear in the Jenkins UI.

## 1.5 The software supply chain

Attacks such as SolarWinds and Codecov compromised the *build process*, not the application code. DevSecOps therefore also protects the chain:

- **Pin tool and dependency versions** (lockfiles, `go.sum`, pinned images). `@latest` means you do not know what ran.
- **Verify downloads** against checksums.
- **Build in clean, ephemeral environments.**
- **Produce an SBOM** for every image.
- **Sign the image** and **verify the signature before deploying it**.
- **Least privilege**: non-root containers, minimal base images, credentials injected only in the stage that needs them.

## 1.6 The usual pipeline shape

```mermaid
flowchart LR
  C[Commit] --> S[Secrets scan]
  S --> B[Build & unit tests]
  B --> SAST[SAST]
  SAST --> QG{Quality gate}
  QG --> SCA[SCA]
  SCA --> IaC[IaC scan]
  IaC --> IMG[Build image]
  IMG --> IS[Image scan]
  IS --> SBOM[SBOM]
  SBOM --> SIGN[Push & sign]
  SIGN --> STG[Deploy staging]
  STG --> DAST[DAST]
  DAST --> APP{Approval}
  APP --> PROD[Verify signature & deploy prod]
```

The pipeline in this repository follows this shape exactly.

---

# Part 2: The pipeline in this project

## 2.1 Where it runs

The repo holds five services (`services/gateway` in Node.js, `catalog` in Java, `inventory` in Go, `orders` in .NET, `payments` in Python), which are turning into an e-commerce shop ([ecommerce-architecture.md](ecommerce-architecture.md)). They still expose the same Tasks API, and each has its own Jenkinsfile with the **same 17 stages**. Only the language-specific tools differ.

```mermaid
flowchart TB
  subgraph Host[Docker host]
    CTRL[Jenkins controller<br/>runs no builds]
    AG[devsecops agent container<br/>label 'docker'<br/>gitleaks trivy syft cosign kubectl semgrep checkov]
    BI[build containers<br/>santonix/ci-golang / ci-python / ci-dotnet<br/>maven / node images]
    SQ[(SonarQube)]
    SC[sonar-scanner-cli / ZAP containers]
  end
  CTRL -->|starts per build| AG
  AG -->|docker.sock: docker.image.inside / docker run| BI
  AG -->|docker.sock| SC
  SC --> SQ
  BI --> SQ
  SQ -->|webhook: quality gate| CTRL
```

The project follows a few principles throughout:

- **Ephemeral agents**: each build gets a fresh agent container from the Docker cloud (`casc/docker-cloud.yaml`), and the container is removed afterwards. `cleanWs()` wipes the workspace.
- **Tools baked into images at pinned versions**: nothing is downloaded at build time.
  - `agents/devsecops/Dockerfile`: the agent and every security tool. Each binary is checked against its release's checksum file.
  - `agents/build/<lang>/Dockerfile`: language images plus their own scanners.
  - Build them with `scripts/build-agent-images.sh`.
- **Toolchains run in containers** (`docker.image(BUILD_IMAGE).inside`), so the agent stays small and every language uses its official image.
- **Every report is SARIF where possible**. The `post { always }` block archives `reports/**` and loads every `*.sarif` into the **Warnings NG** plugin (`recordIssues`), so all findings show up in one Jenkins view.

## 2.2 Stage-by-stage

The stages fall into two groups:

- **Stages 1–12** run on every branch and pull request.
- **Stages 13–17** run only on `main` (`when { branch 'main' }`): they push, sign and deploy.

| # | Stage | Tools | Branches |
|---|---|---|---|
| 1 | Checkout | git | all |
| 2 | Security Tools | version print | all |
| 3 | Secrets Scan | Gitleaks | all |
| 4 | Build | language toolchain | all |
| 5 | Unit Tests & Coverage | per language | all |
| 6 | SAST | Semgrep ‖ language SAST ‖ SonarQube | all |
| 7 | Quality Gate | SonarQube webhook | all |
| 8 | SCA | language SCA ‖ Trivy fs | all |
| 9 | IaC Scan | Checkov | all |
| 10 | Build Image | Docker (multi-stage) | all |
| 11 | Image Scan | Trivy image | all |
| 12 | SBOM | Syft | all |
| 13 | Push & Sign | Docker, Cosign | main |
| 14 | Deploy Staging | kubectl | main |
| 15 | DAST | OWASP ZAP | main |
| 16 | Approval | Jenkins `input` | main |
| 17 | Deploy Production | Cosign verify, kubectl | main |

`‖` means the tools run in `parallel` branches of the same stage.

---

### Stage 1: Checkout

```groovy
checkout scm
sh 'mkdir -p "$SERVICE_DIR/reports"'
```

The multibranch job checks out the commit that triggered the build. The GitHub webhook reaches Jenkins through the Cloudflare Tunnel. Every later stage runs inside `dir(env.SERVICE_DIR)`, so each service is built and scanned on its own, even though they share one repository.

**DevSecOps point:** the build is tied to an exact commit (`$GIT_COMMIT`), which later becomes an image label (stage 10).

---

### Stage 2: Security Tools

```sh
gitleaks version; trivy --version; syft version; cosign version
kubectl version --client; semgrep --version; checkov --version
```

The tools are already in the agent image, so this stage only records their versions in the build log.

**DevSecOps point:** the log shows exactly which version of every tool produced the results, so the results can be reproduced and audited. Changing a tool version is a reviewed commit to an `ARG` in a Dockerfile. It never happens silently.

---

### Stage 3: Secrets Scan with **Gitleaks**

```sh
gitleaks git --redact --exit-code 1 --log-opts="-- ." \
  --report-format sarif --report-path reports/gitleaks.sarif .
```

| Option | Why |
|---|---|
| `git` | scans the **whole Git history**, not just the current files: a secret deleted in a later commit is still in the history and still leaked |
| `--log-opts="-- ."` | limits the scan to this service's folder history (the monorepo holds other folders) |
| `--redact` | the log and report never print the secret itself |
| `--exit-code 1` | any finding fails the build |

**Why it runs first:** a leaked credential is the most urgent finding. It must be rotated, and later stages could copy it into images or reports.

---

### Stage 4: Build

Every service builds inside a container, as the Jenkins user, with caches kept in the workspace:

| Service | Build image | Commands |
|---|---|---|
| inventory (Go) | `santonix/ci-golang:local` (golang 1.26) | `go mod download`, **`go mod verify`**, `go vet`, `go build` |
| payments (Python) | `santonix/ci-python:local` (python 3.13-slim) | `python -m venv --system-site-packages .venv`, `pip install -r requirements.txt`, `compileall` |
| catalog (Java) | `maven:3.9-eclipse-temurin-21` | `mvn clean package -DskipTests` (repo in `.m2`) |
| gateway (Node) | `node:24-bookworm` | **`npm ci`** (exactly the lockfile), lint, build |
| orders (.NET) | `santonix/ci-dotnet:local` (SDK 10.0) | `dotnet restore`, `dotnet build -c Release` |

**DevSecOps point:** `go mod verify` checks every module against the hashes in `go.sum`. `npm ci` refuses to run if `package-lock.json` and `package.json` disagree. Both are cheap supply-chain integrity checks.

---

### Stage 5: Unit Tests & Coverage

| Service | Test tool | Coverage |
|---|---|---|
| inventory (Go) | **gotestsum** (JUnit XML) running `go test -race` | `coverage.out` |
| payments (Python) | **pytest** + **pytest-cov** (`python -m pytest`) | `coverage.xml` |
| catalog (Java) | Surefire + **JaCoCo** (called by plugin coordinates) | `jacoco.xml` |
| gateway (Node) | **Jest** + jest-junit | `lcov` |
| orders (.NET) | `dotnet test` + **coverlet** + JunitXml.TestLogger | OpenCover XML |

The `junit` step publishes the results to Jenkins. SonarQube reads the coverage files in the next stage.

**DevSecOps point:** tests guard behaviour. The sample apps include security tests: input validation, size limits and security headers. Coverage tells SonarQube which code no test exercises. `-race` in Go finds data races, which can become security bugs.

Python detail: pytest is baked into the image, and the project's venv is created with `--system-site-packages`. It has to be run as `python -m pytest`, because the image's `pytest` script runs on the system interpreter and would not see the project's dependencies.

---

### Stage 6: SAST, in parallel

Three kinds of static analysis run at the same time.

#### Semgrep (all services, in the agent)

```sh
semgrep scan --config p/default --config p/<lang> \
  --exclude <caches> --sarif --output reports/semgrep.sarif --error
```

Semgrep matches code against rule packs: `p/default` plus a language pack (`p/golang`, `p/python`, `p/java`, `p/javascript` + `p/typescript`, `p/csharp`). `--error` fails the build on any finding.

Example of a reasoned suppression in this project: `services/gateway/src/app.js` carries `// nosemgrep: ...express-check-csurf-middleware-usage`, with the reason written next to it. The API is a stateless JSON API with no cookies or sessions, so CSRF does not apply.

#### Language-specific SAST (in the build container)

| Service | Tool | How it is used |
|---|---|---|
| inventory (Go) | **gosec** | `gosec -fmt sarif -out reports/gosec.sarif ./...`. Three findings are suppressed with `// #nosec G70x -- reason` (a validated integer port, a loopback health-check URL). |
| payments (Python) | **Bandit** | `bandit -r . -x ./.venv,./tests -ll -f sarif`: medium severity and above |
| catalog / orders / gateway | SonarQube | the language analyzers inside SonarQube cover this |

#### SonarQube (all services)

SonarQube runs a deep analysis covering bugs, vulnerabilities, security hotspots, code smells, duplication and coverage. `withSonarQubeEnv('sonarqube')` injects the server URL and token. The scanner differs by ecosystem:

| Service | Scanner |
|---|---|
| inventory, payments, gateway | `sonarsource/sonar-scanner-cli` container, settings in `sonar-project.properties` |
| catalog (Java) | `sonar-maven-plugin` (pinned coordinates), with JaCoCo coverage |
| orders (.NET) | **dotnet-sonarscanner** (baked into `ci-dotnet`): `begin` → `dotnet build` → `end`, because .NET analysis hooks into MSBuild |

The scanner containers join `jenkins-network` so they can reach `http://sonarqube:9000`. The SonarQube UI itself is only bound to `127.0.0.1`.

---

### Stage 7: Quality Gate

```groovy
timeout(time: 10, unit: 'MINUTES') {
  waitForQualityGate abortPipeline: true
}
```

SonarQube analyses in the background. When it finishes, a **webhook** calls Jenkins at `/sonarqube-webhook/`, signed with `SONAR_WEBHOOK_SECRET`, and reports pass or fail. `abortPipeline: true` turns a failed gate into a failed build.

**DevSecOps point:** this turns a report into a gate. The gate's conditions, such as "no new vulnerabilities" or "coverage on new code ≥ X %", are policy kept in SonarQube, not in each Jenkinsfile.

---

### Stage 8: SCA, in parallel

Two independent checks of the third-party dependencies.

#### Language-native SCA (in the build container)

| Service | Tool | Gate |
|---|---|---|
| inventory (Go) | **govulncheck** | fails on vulnerabilities that are **reachable** from our code (it analyses the call graph, so there is little noise) |
| payments (Python) | **pip-audit** `-r requirements.txt --strict` | any known vulnerability fails |
| catalog (Java) | **OWASP Dependency-Check** (maven plugin 13.0.0) | `-DfailBuildOnCVSS=7`; the NVD database is cached on the host (`cache/dependency-check`) and `nvd-api-key` is optional |
| gateway (Node) | **npm audit** `--omit=dev --audit-level=high` | high or critical in production dependencies |
| orders (.NET) | **`dotnet list package --vulnerable --include-transitive`** | fails if any vulnerable package is listed |

#### Trivy filesystem scan (all services, in the agent)

```sh
trivy fs --scanners vuln --skip-dirs <caches> --format sarif --output reports/trivy-fs.sarif .
trivy fs --scanners vuln --skip-dirs <caches> --severity HIGH,CRITICAL --exit-code 1 .
```

Trivy runs twice:

1. A full SARIF report, for visibility.
2. A gate that fails only on HIGH or CRITICAL findings.

Java detail: Trivy resolves POMs **offline** from the build's `.m2` repository, because online lookups got this IP rate-limited (HTTP 429) by Maven Central.

**Why two SCA tools?** They use different vulnerability databases and different matching logic. Each one regularly catches something the other misses.

---

### Stage 9: IaC Scan with **Checkov**

```sh
checkov -d . --framework dockerfile kubernetes helm terraform \
  --skip-path <caches> --output cli --output sarif \
  --output-file-path console,reports/checkov.sarif --compact
```

Checkov checks the service's `Dockerfile` and `k8s/deployment.yaml` against hundreds of policies, for example:

- the image runs as **non-root**, with a `USER` and a `HEALTHCHECK`
- the pod has a `securityContext` with `runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false` and dropped capabilities
- resource requests and limits, liveness and readiness probes, no `latest` tag

Any failed check fails the build. This is why the sample manifests and Dockerfiles in this repo are hardened.

---

### Stage 10: Build Image with **Docker**

```sh
docker build --pull -t "$IMAGE" --label org.opencontainers.image.revision="$GIT_COMMIT" .
```

| Element | DevSecOps purpose |
|---|---|
| `--pull` | always start from the latest patched base image |
| revision label | links the image back to the exact commit (traceability) |
| multi-stage Dockerfiles | compilers and build tools stay in the build stage; the runtime stage only has the app |
| minimal runtime bases | e.g. Go uses `gcr.io/distroless/static-debian12:nonroot`: no shell, no package manager, so little to attack |
| `USER 10001` + `HEALTHCHECK` | non-root at runtime; satisfies the Checkov checks |

The build uses the host Docker daemon through the mounted socket. The trade-off: access to that socket is root-equivalent on the host. This is acceptable for a single-user lab. In a shared setup, use rootless BuildKit or Kaniko instead.

---

### Stage 11: Image Scan with **Trivy**

```sh
trivy image --format sarif --output reports/trivy-image.sarif "$IMAGE"
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 "$IMAGE"
```

The source scan (stage 8) cannot see OS packages in the base image. This scan covers **everything that ships**. `--ignore-unfixed` gates only on vulnerabilities that already have a fix, so the build fails only when there is something you can actually do.

Example from this project: the python (now payments) image failed this gate on HIGH OpenSSL, zstd and glibc CVEs that already had fixes, because the base image was behind on updates. It also failed on a vendored setuptools that only pip needed. The fix was to apply the Debian security updates at build time and remove pip from the runtime (commit `f9beb77`).

---

### Stage 12: SBOM with **Syft**

```sh
syft "docker:$IMAGE" -o cyclonedx-json=reports/sbom.cdx.json -o spdx-json=reports/sbom.spdx.json
```

This produces a **Software Bill of Materials** in the two standard formats:

- **CycloneDX** (OWASP)
- **SPDX** (Linux Foundation)

Both are archived with the build.

**Why:** when the next Log4Shell happens, you can answer "which of our images contain library X version Y?" in minutes, without rebuilding anything. In stage 13 the SBOM is also attached to the image.

---

### Stage 13: Push & Sign with **Docker** and **Cosign** (main only)

```sh
docker push "$IMAGE"
DIGEST=$(docker inspect --format='{{index .RepoDigests 0}}' "$IMAGE")
cosign sign   --yes --key "$COSIGN_KEY" "$DIGEST"
cosign attest --yes --key "$COSIGN_KEY" --type cyclonedx --predicate reports/sbom.cdx.json "$DIGEST"
```

- The image is signed by **digest** (`sha256:...`), not by tag, because tags can be moved.
- `cosign attest` attaches the SBOM to the image as a signed **attestation**.
- The secrets (`registry-creds`, `cosign-key`, `cosign-password`) are Jenkins credentials, injected with `withCredentials` only in this stage and masked in the log.

---

### Stage 14: Deploy to Staging with **kubectl** (main only)

```sh
kubectl -n staging set image deployment/"$APP_NAME" app="$IMAGE"
kubectl -n staging rollout status deployment/"$APP_NAME" --timeout=180s
```

The `kubeconfig-staging` credential is scoped to this stage. `rollout status` makes the build wait for the new pods to become healthy (probes pass), so a broken deployment fails the pipeline.

---

### Stage 15: DAST with **OWASP ZAP** (main only)

```sh
docker run --rm -v "$WORKSPACE/$SERVICE_DIR/reports:/zap/wrk:rw" ghcr.io/zaproxy/zaproxy:stable \
  zap-baseline.py -t "$STAGING_URL" -I -r zap-report.html -J zap-report.json -x zap-report.xml
```

ZAP's **baseline scan** crawls the running staging application and passively checks the responses: missing security headers, cookie flags, information leaks and so on. It produces HTML, JSON and XML reports.

The samples set these headers themselves:

- `X-Content-Type-Options`
- `X-Frame-Options`
- `Content-Security-Policy`
- `Referrer-Policy`

(see `SecurityHeadersFilter.java` and the equivalents in the other services).

`-I` means warnings do not fail the build. This is the usual way to start with DAST. Remove `-I` once the baseline is clean, to make DAST a gate.

---

### Stage 16: Approval (main only)

```groovy
timeout(time: 1, unit: 'DAYS') {
  input message: "Deploy ${IMAGE} to production?", ok: 'Deploy', submitter: 'release-managers'
}
```

A person reviews the reports before production. Only members of `release-managers` can approve: this is **separation of duties**, because the developer who pushes cannot release on their own. If nobody approves within a day, the build is aborted.

---

### Stage 17: Deploy to Production with **Cosign verify** and **kubectl** (main only)

```sh
cosign verify --key cosign.pub "$IMAGE" >/dev/null
kubectl -n production set image deployment/"$APP_NAME" app="$IMAGE"
kubectl -n production rollout status deployment/"$APP_NAME" --timeout=300s
```

The supply chain closes here. **Only an image whose signature verifies against the project's public key is deployed.** An image that was swapped in the registry, or built outside this pipeline, is rejected.

In a real cluster, also enforce this at admission time with Kyverno or Sigstore policy-controller, so even a manual `kubectl` cannot bypass it.

---

### Post: always

```groovy
archiveArtifacts artifacts: "${env.SERVICE_DIR}/reports/**", allowEmptyArchive: true
recordIssues enabledForFailure: true, tools: [sarif(pattern: "${env.SERVICE_DIR}/reports/*.sarif")]
sh 'docker rmi "$IMAGE" || true'
cleanWs()
```

| Step | What it does |
|---|---|
| `archiveArtifacts` | keeps every report: SARIF, SBOMs, ZAP, pip-audit, Dependency-Check |
| `recordIssues` | Warnings NG merges all SARIF findings (Gitleaks, Semgrep, gosec, Bandit, Trivy, Checkov) into one view per build, with trends |
| `docker rmi` + `cleanWs()` | removes the image and the workspace, so no state leaks into the next build |
| `buildDiscarder` | keeps the last 3 builds |

## 2.3 Tool summary

| Tool | Category | Runs in | Services | Stage(s) |
|---|---|---|---|---|
| Gitleaks | Secrets | agent | all | 3 |
| Semgrep | SAST | agent | all | 6 |
| gosec | SAST | ci-golang | golang | 6 |
| Bandit | SAST | ci-python | python | 6 |
| SonarQube (+ scanners) | SAST / quality | scanner container, Maven, ci-dotnet | all | 6, 7 |
| govulncheck | SCA | ci-golang | golang | 8 |
| pip-audit | SCA | ci-python | python | 8 |
| OWASP Dependency-Check | SCA | maven | java | 8 |
| npm audit | SCA | node | nodejs | 8 |
| dotnet list package --vulnerable | SCA | ci-dotnet | dotnet | 8 |
| Trivy | SCA + image scan | agent | all | 8, 11 |
| Checkov | IaC | agent | all | 9 |
| Docker / buildx | build | agent (host daemon) | all | 10, 13 |
| Syft | SBOM | agent | all | 12 |
| Cosign | signing / verification | agent | all | 13, 17 |
| kubectl | deploy | agent | all | 14, 17 |
| OWASP ZAP | DAST | zaproxy container | all | 15 |
| gotestsum, pytest/pytest-cov, JaCoCo, Jest, coverlet | tests & coverage | build containers | per language | 5 |

## 2.4 Try it: prove the gates work

A gate is only trustworthy once you have seen it fail. On a throwaway branch, try any of these and watch the named stage go red:

| Break it like this | Fails at |
|---|---|
| commit a fake AWS key in a service file | 3 · Gitleaks |
| add `eval(input())` in the payments app | 6 · Semgrep / Bandit |
| pin an old vulnerable dependency (e.g. an old `requests`) | 8 · pip-audit / Trivy fs |
| remove `USER` from a Dockerfile | 9 · Checkov |
| switch a runtime base image to an old, unpatched tag | 11 · Trivy image |

[services/README.md](../services/README.md) has more of these exercises. [services-pipelines.md](services-pipelines.md) section 9 lists the real failures this project hit and how each one was fixed at its root cause, without weakening the gate.

## 2.5 Going further

- Run Gitleaks and Semgrep as **pre-commit hooks**, so developers catch issues before pushing (further left).
- Make ZAP a gate (drop `-I`), and add authenticated scans.
- Enforce signatures in the cluster (Kyverno / policy-controller), and use keyless Cosign signing with OIDC.
- Generate **SLSA provenance** for every image.
- Rebuild the agent and build images on a schedule (`scripts/build-agent-images.sh`), so the pinned tools and their vulnerability databases stay current.
