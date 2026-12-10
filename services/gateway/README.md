# node-app — Node.js 24 / Express 5

Sample Tasks API used to exercise the DevSecOps `Jenkinsfile` in this folder.
See the top-level README for the API, Jenkins setup, and how to trip each security gate.

## Run locally

```bash
npm ci && npm start
curl -s localhost:8080/health
curl -s -X POST localhost:8080/api/tasks -H 'Content-Type: application/json' -d '{"title":"hello"}'
```

## Test

```bash
npm test   # Jest + coverage + JUnit XML in reports/junit
```

## Container

```bash
docker build -t node-app:dev .
docker run --rm -p 8080:8080 --read-only --tmpfs /tmp node-app:dev
```
