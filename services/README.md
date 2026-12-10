# E-commerce microservices with DevSecOps Jenkinsfiles

Five services that together make a small shop, one per framework, each with its own
`Jenkinsfile`, so every stage of the pipeline has real work to do. The design (roles,
checkout flow, RabbitMQ and Kafka contracts) is in
[docs/ecommerce-architecture.md](../docs/ecommerce-architecture.md).

> **Work in progress.** The folders already carry their shop names. Their code is still the
> sample Tasks API described below until each service's step of the build plan lands.

| Folder (= app name, Jenkins job, Sonar project, k8s Deployment) | Role | Stack | Pipeline-specific tooling it exercises |
|---|---|---|---|
| `gateway/` | Storefront entry point, carts | Node.js 24, Express 5, Helmet | Jest + jest-junit, npm audit |
| `catalog/` | Products and prices | Java 21, Spring Boot 3.5, Maven | JaCoCo, sonar-maven-plugin, OWASP Dependency-Check |
| `inventory/` | Stock and reservations | Go, standard library only | gotestsum, gosec, govulncheck |
| `orders/` | Checkout and order state | .NET 10 minimal API | xUnit, coverlet, dotnet-sonarscanner |
| `payments/` | Fake payment provider | Python 3.13, Flask, Gunicorn | pytest-cov, Bandit, pip-audit |

## What's in each app

```
<app>/
├── Jenkinsfile                 # the matching DevSecOps pipeline (APP_NAME already set)
├── Dockerfile                  # multi-stage, non-root (UID 10001), HEALTHCHECK
├── .dockerignore / .gitignore  # keep pipeline caches (.tools, .m2, node_modules…) out
├── k8s/deployment.yaml         # hardened Deployment + Service + NetworkPolicy
├── sonar-project.properties    # Node/Python/Go (Java uses pom.xml, .NET uses the scanner)
├── src … / tests …             # app code and tests
└── README.md                   # run / test / container commands
```

## The current API (identical in all five, until each is rewritten)

| Method | Path | Result |
|---|---|---|
| GET | `/` | service info |
| GET | `/health` | `{"status":"UP"}`, used by probes and the HEALTHCHECK |
| GET | `/api/tasks` | list tasks |
| POST | `/api/tasks` | body `{"title":"…"}` (1–200 chars) → `201` + `Location` header, or `400` |
| GET | `/api/tasks/{id}` | `200` or `404` |
| DELETE | `/api/tasks/{id}` | `204` or `404` |

Data is in memory. Every response carries security headers (`X-Content-Type-Options`,
`X-Frame-Options`, `Content-Security-Policy`, `Cache-Control: no-store`…), so the
OWASP ZAP baseline scan has clean results. Errors are JSON with no stack traces, and
request bodies are capped at 10 KB.

## Run all five locally

`compose.yaml` builds every service from its own Dockerfile and runs it with
the hardening from its `k8s/deployment.yaml`: read-only root filesystem,
writable `/tmp`, all capabilities dropped, no privilege escalation, and the
same CPU and memory limits.

```bash
cd services
docker compose up -d --build
docker compose ps                                  # wait for (healthy)
curl -s localhost:8083/health                      # {"status":"UP"}
curl -s -X POST -H 'Content-Type: application/json' \
     -d '{"title":"try me"}' localhost:8083/api/tasks
docker compose down
```

| Service | URL (127.0.0.1 only) |
|---|---|
| orders | http://localhost:8081 |
| inventory | http://localhost:8082 |
| catalog | http://localhost:8083 |
| gateway | http://localhost:8084 |
| payments | http://localhost:8085 |
| RabbitMQ management UI | http://localhost:15672 (user and password from `.env`) |

Postgres, Redis and Kafka are not published: they sit on the internal `shop-data`
network. Copy `.env.example` to `.env` first (the file explains how to generate the
passwords).

## How each stage is satisfied

| Pipeline stage | What the app provides |
|---|---|
| Secrets scan | No secrets anywhere in the code |
| Build | Standard project files (`pom.xml`, `package-lock.json`, `requirements.txt`, `.slnx`, `go.mod`) |
| Unit tests & coverage | Tests cover every endpoint, validation, and error paths. Coverage is about 100% for Node and Python and 82% for Go, with entry points excluded |
| SAST | Code written to pass Bandit and gosec, e.g. Go servers set timeouts and Python binds through the Gunicorn command rather than in code |
| Quality gate | High coverage on new code, so the default "Sonar way" gate passes |
| SCA | Pinned, current dependencies |
| IaC scan (Checkov) | Passes all Dockerfile and Kubernetes checks |
| Image build / scan | Slim or distroless runtimes. npm is removed from the Node runtime image |
| Deploy | Deployment is named after `APP_NAME`, with a container named `app`, as `kubectl set image` expects |
| DAST | `/` and `/health` return headers ZAP checks for |

## Wire one into Jenkins

> **Status:** these pipelines do not run on this repository's Jenkins yet. They need:
> - an agent labelled `docker` built from `agents/devsecops` (Docker CLI and every security tool),
>   and the build images from `agents/build/`: run `scripts/build-agent-images.sh`;
> - the `docker-workflow`, `sonar` and `warnings-ng` plugins;
> - a SonarQube server named `sonarqube`, with a webhook to `https://<jenkins>/sonarqube-webhook/`;
> - the credentials `registry-creds`, `cosign-key`, `cosign-password`, `kubeconfig-staging`,
>   `kubeconfig-prod` and, for Java, `nvd-api-key`.
>
> Setting this up is planned as a separate change.

1. Push a folder as its own Git repository. The `Jenkinsfile` must sit at the repo root.
2. Edit `REGISTRY` and `STAGING_URL` at the top of the `Jenkinsfile`.
3. Create a **Multibranch Pipeline** job pointing at the repo.
4. Before the first `main` build, create the workloads once per environment:
   ```bash
   kubectl create namespace staging
   kubectl apply -n staging -f k8s/
   ```
   From then on, the pipeline only runs `kubectl set image`.
5. Push to a feature branch first. That runs stages 1–12 (everything up to the SBOM)
   without needing a registry, cluster or signing key.

## Prove the gates work: break the build on purpose

Make one change on a throwaway branch, push, and confirm the named stage fails.
Then revert.

| Gate | How to trip it |
|---|---|
| **Gitleaks** | Commit a line like `GITHUB_TOKEN=ghp_` followed by 36 random letters and digits |
| **Semgrep** | Node: add `eval(req.query.code)` in a route. Python: `subprocess.run(cmd, shell=True)` |
| **Bandit** (Python) | Add `import pickle` and `pickle.loads(request.data)` in a route |
| **gosec** (Go) | Replace `newServer(...)` with a bare `http.ListenAndServe(":8080", nil)` |
| **Quality gate** | Add a new untested function with branches, or delete most of the tests |
| **SCA** | Java: add `org.apache.commons:commons-text:1.9`. Node: `npm i lodash@4.17.15`. Python: add `requests==2.19.0`. .NET: add `Newtonsoft.Json` `12.0.3`. Go: `go get github.com/dgrijalva/jwt-go@v3.2.0+incompatible` and import it |
| **Checkov** | Delete the `USER` line from the Dockerfile, or set `privileged: true` in `k8s/deployment.yaml` |
| **Trivy image** | Change the runtime base image to an old one, e.g. `FROM node:16-alpine` |
| **Unit tests** | Change an expected status code in a test |
| **Cosign verify** (prod) | Deploy an image tag that was pushed without signing |

## What was verified

Checked on 2026-12-08, each app in its pipeline's build image:

| App | Build and tests | Security checks |
|---|---|---|
| Node.js | 6 tests pass, coverage threshold met | `npm audit --omit=dev --audit-level=high`: no findings |
| Python | 10 tests, 100% coverage | Bandit and pip-audit: no findings |
| Go | `go vet`, 7 tests with `-race`, 83% coverage | gosec (pipeline flags) and govulncheck: no findings |
| .NET | Release build, 10 tests pass | `dotnet list package --vulnerable`: none |
| Java | 7 tests pass | Not run: OWASP Dependency-Check needs an NVD API key |

The Node.js and Go images were built and their HEALTHCHECK commands run in a read-only
container.

**Not verified yet:** Semgrep, Checkov, Trivy, SonarQube, and a full pipeline run in Jenkins.

Go's three gosec findings in `main.go` are false positives. The health probe only calls
`127.0.0.1` with a validated integer port. Each one is suppressed with `#nosec` and a
written reason, so reviewers can see it.

## Before the first run

- **Bump dependency versions.** Spring Boot `3.5.6` and the .NET test packages are pinned
  to versions known to exist, but may be behind current patches. Older patches will fail
  the SCA gate, which is a good first test of it. Use `mvn versions:update-parent` and
  `dotnet list package --outdated`.
- **Go version:** `go.mod` says `go 1.24`, and the build uses the `golang:1.26` image.
  If Trivy reports standard-library CVEs from `go.mod`, add a
  `toolchain go1.26.x` line with the current patch.
