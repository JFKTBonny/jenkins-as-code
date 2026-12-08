"""Sample Tasks API (Flask) for the DevSecOps pipeline."""

from flask import Flask, jsonify, request
from werkzeug.exceptions import HTTPException

from .store import MAX_TITLE_LENGTH, TaskStore

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "geolocation=(), camera=(), microphone=()",
}


def create_app(store: TaskStore | None = None) -> Flask:
    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = 10 * 1024  # reject request bodies over 10 KB
    tasks = store or TaskStore()

    @app.after_request
    def add_security_headers(response):
        response.headers.update(SECURITY_HEADERS)
        return response

    @app.errorhandler(HTTPException)
    def handle_http_error(err: HTTPException):
        # JSON errors, never HTML pages or stack traces
        return jsonify(error=err.name.lower()), err.code

    @app.get("/")
    def index():
        return jsonify(service="python-app", docs="/api/tasks")

    @app.get("/health")
    def health():
        return jsonify(status="UP")

    @app.get("/api/tasks")
    def list_tasks():
        return jsonify([t.to_dict() for t in tasks.find_all()])

    @app.get("/api/tasks/<int:task_id>")
    def get_task(task_id: int):
        task = tasks.find_by_id(task_id)
        if task is None:
            return jsonify(error="not found"), 404
        return jsonify(task.to_dict())

    @app.post("/api/tasks")
    def create_task():
        payload = request.get_json(silent=True)
        raw = payload.get("title") if isinstance(payload, dict) else None
        title = raw.strip() if isinstance(raw, str) else ""
        if not title or len(title) > MAX_TITLE_LENGTH:
            message = f"title is required and must be at most {MAX_TITLE_LENGTH} characters"
            return jsonify(error=message), 400
        task = tasks.create(title)
        return jsonify(task.to_dict()), 201, {"Location": f"/api/tasks/{task.id}"}

    @app.delete("/api/tasks/<int:task_id>")
    def delete_task(task_id: int):
        if not tasks.delete(task_id):
            return jsonify(error="not found"), 404
        return "", 204

    return app
