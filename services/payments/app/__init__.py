"""Afro Market payments: a fake payment provider.

Charges happen only through RabbitMQ (app.worker); this HTTP API is read-only.
"""

import secrets

from flask import Flask, jsonify
from flask_wtf.csrf import CSRFProtect
from sqlalchemy import Engine, select, text
from sqlalchemy.exc import SQLAlchemyError
from werkzeug.exceptions import HTTPException

from .db import payments, to_dict
from .processing import UUID_RE

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "geolocation=(), camera=(), microphone=()",
}


def create_app(engine: Engine) -> Flask:
    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = 10 * 1024  # reject request bodies over 10 KB
    # Every route is a GET today and there are no cookies, but CSRF protection
    # stays on so that a state-changing route added later is covered. The key
    # only signs CSRF tokens, so a fresh one per process is enough.
    app.config["SECRET_KEY"] = secrets.token_hex(32)
    CSRFProtect(app)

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
        return jsonify(service="payments", docs="/payments/<orderId>")

    @app.get("/health")
    def health():
        return jsonify(status="UP")

    @app.get("/ready")
    def ready():
        try:
            with engine.connect() as conn:
                conn.execute(text("SELECT 1"))
        except SQLAlchemyError:
            return jsonify(status="DATABASE_DOWN"), 503
        return jsonify(status="READY")

    @app.get("/payments/<order_id>")
    def get_payment(order_id: str):
        order_id = order_id.lower()
        if not UUID_RE.match(order_id):
            return jsonify(error="not found"), 404
        with engine.connect() as conn:
            row = conn.execute(select(payments).where(payments.c.order_id == order_id)).first()
        if row is None:
            return jsonify(error="not found"), 404
        return jsonify(to_dict(row))

    return app
