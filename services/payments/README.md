# python-app — Python 3.13 / Flask

Sample Tasks API used to exercise the DevSecOps `Jenkinsfile` in this folder.
See the top-level README for the API, Jenkins setup, and how to trip each security gate.

## Run locally

```bash
python -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt
python wsgi.py
curl -s localhost:8080/health
curl -s -X POST localhost:8080/api/tasks -H 'Content-Type: application/json' -d '{"title":"hello"}'
```

## Test

```bash
pip install pytest pytest-cov && pytest --cov=app
```

## Container

```bash
docker build -t python-app:dev .
docker run --rm -p 8080:8080 --read-only --tmpfs /tmp python-app:dev
```
