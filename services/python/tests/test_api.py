import pytest

from app import create_app


@pytest.fixture
def client():
    app = create_app()
    app.config["TESTING"] = True
    return app.test_client()


def test_index_and_health(client):
    assert client.get("/").get_json() == {"service": "python-app", "docs": "/api/tasks"}
    res = client.get("/health")
    assert res.status_code == 200
    assert res.get_json() == {"status": "UP"}


def test_security_headers(client):
    res = client.get("/health")
    assert res.headers["X-Content-Type-Options"] == "nosniff"
    assert res.headers["X-Frame-Options"] == "DENY"
    assert "Content-Security-Policy" in res.headers
    assert res.headers["Cache-Control"] == "no-store"


def test_create_list_get_delete(client):
    res = client.post("/api/tasks", json={"title": "  Write tests  "})
    assert res.status_code == 201
    assert res.headers["Location"] == "/api/tasks/1"
    assert res.get_json() == {"id": 1, "title": "Write tests", "done": False}

    client.post("/api/tasks", json={"title": "Second"})
    assert [t["id"] for t in client.get("/api/tasks").get_json()] == [1, 2]

    assert client.get("/api/tasks/1").status_code == 200
    assert client.delete("/api/tasks/1").status_code == 204
    assert client.get("/api/tasks/1").status_code == 404
    assert client.delete("/api/tasks/1").status_code == 404


@pytest.mark.parametrize(
    "payload",
    [{"title": "   "}, {}, {"title": 42}, {"title": "x" * 201}, ["not", "an", "object"]],
)
def test_rejects_invalid_titles(client, payload):
    assert client.post("/api/tasks", json=payload).status_code == 400


def test_malformed_json_and_unknown_route(client):
    res = client.post("/api/tasks", data='{"title":', content_type="application/json")
    assert res.status_code == 400
    res = client.get("/nope")
    assert res.status_code == 404
    assert res.get_json() == {"error": "not found"}


def test_oversized_body_is_rejected(client):
    res = client.post("/api/tasks", data="x" * 20_000, content_type="application/json")
    assert res.status_code == 413
