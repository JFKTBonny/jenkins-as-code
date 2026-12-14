import pytest
from sqlalchemy import create_engine
from sqlalchemy.pool import StaticPool

from app import create_app
from app.db import create_schema


@pytest.fixture
def engine():
    # In-memory SQLite stands in for Postgres: one shared connection
    eng = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    create_schema(eng)
    yield eng
    eng.dispose()


@pytest.fixture
def client(engine):
    app = create_app(engine)
    app.config["TESTING"] = True
    return app.test_client()
