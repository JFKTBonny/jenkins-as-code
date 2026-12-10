#!/bin/sh
# Runs once, on the first start of an empty Postgres volume
# (docker-entrypoint-initdb.d). Creates one database per service, each owned
# by its own role, so a service can never read another service's tables.
#
# Passwords come from the environment (services/.env). They are passed to
# psql as variables (-v) and quoted with :'var', never pasted into the SQL
# text, so a password containing a quote cannot break or inject SQL.
set -eu

create_service_db() {
  name="$1"
  password="$2"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
       -v name="$name" -v password="$password" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'name', :'password') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'name', :'name') \gexec
-- By default every role may connect to every database: take that away.
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'name') \gexec
SQL
  echo "created database and role: $name"
}

create_service_db catalog   "$CATALOG_DB_PASSWORD"
create_service_db inventory "$INVENTORY_DB_PASSWORD"
create_service_db orders    "$ORDERS_DB_PASSWORD"
create_service_db payments  "$PAYMENTS_DB_PASSWORD"
