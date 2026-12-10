"""WSGI entrypoint for gunicorn:  gunicorn wsgi:app"""

from app import create_app

app = create_app()

if __name__ == "__main__":
    # Local development only; containers run gunicorn (see Dockerfile)
    app.run(host="127.0.0.1", port=8080)
