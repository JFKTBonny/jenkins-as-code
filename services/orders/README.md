# dotnet-app — .NET 10 / ASP.NET Core minimal API

Sample Tasks API used to exercise the DevSecOps `Jenkinsfile` in this folder.
See the top-level README for the API, Jenkins setup, and how to trip each security gate.

## Run locally

```bash
dotnet run --project src/DotnetApp
curl -s localhost:8080/health
curl -s -X POST localhost:8080/api/tasks -H 'Content-Type: application/json' -d '{"title":"hello"}'
```

## Test

```bash
dotnet test
```

## Container

```bash
docker build -t dotnet-app:dev .
docker run --rm -p 8080:8080 --read-only --tmpfs /tmp dotnet-app:dev
```
