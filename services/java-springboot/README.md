# spring-app — Java 21 / Spring Boot

Sample Tasks API used to exercise the DevSecOps `Jenkinsfile` in this folder.
See the top-level README for the API, Jenkins setup, and how to trip each security gate.

## Run locally

```bash
mvn spring-boot:run
curl -s localhost:8080/health
curl -s -X POST localhost:8080/api/tasks -H 'Content-Type: application/json' -d '{"title":"hello"}'
```

## Test

```bash
mvn test   # the pipeline also adds JaCoCo coverage
```

## Container

```bash
docker build -t spring-app:dev .
docker run --rm -p 8080:8080 --read-only --tmpfs /tmp spring-app:dev
```
