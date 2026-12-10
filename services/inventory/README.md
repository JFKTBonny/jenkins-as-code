# inventory — Go / net/http (standard library only)

Sample Tasks API used to exercise the DevSecOps `Jenkinsfile` in this folder.
See the top-level README for the API, Jenkins setup, and how to trip each security gate.

## Run locally

```bash
go run .
curl -s localhost:8080/health
curl -s -X POST localhost:8080/api/tasks -H 'Content-Type: application/json' -d '{"title":"hello"}'
```

## Test

```bash
go test -race -cover ./...
```

## Container

```bash
docker build -t inventory:dev .
docker run --rm -p 8080:8080 --read-only --tmpfs /tmp inventory:dev
```
