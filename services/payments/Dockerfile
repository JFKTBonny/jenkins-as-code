FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# Base images lag behind Debian security updates: apply them at build time
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
# pip is only needed to install; removing it shrinks the runtime surface
# (and drops its vendored pkg_resources/setuptools SBOM entry)
RUN pip install -r requirements.txt && pip uninstall -y pip

COPY app ./app
COPY wsgi.py .

USER 10001:10001
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=2).status == 200 else 1)"]

# The read-only HTTP API. /dev/shm for worker heartbeats, so the root
# filesystem can stay read-only; --preload creates the schema once, before
# the workers fork. The RabbitMQ worker runs from the same image with
#   python -m app.worker        (see services/compose.yaml)
CMD ["gunicorn", "--bind", "0.0.0.0:8080", "--workers", "2", "--worker-tmp-dir", "/dev/shm", "--preload", "--access-logfile", "-", "wsgi:app"]
