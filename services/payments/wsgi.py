"""WSGI entrypoint for gunicorn:  gunicorn wsgi:app"""

from app import create_app
from app.db import create_schema, engine_from_env

engine = engine_from_env()
create_schema(engine)
app = create_app(engine)
# gunicorn --preload imports this module once, before forking its workers:
# empty the pool so no worker inherits the master's database connection.
engine.dispose()
