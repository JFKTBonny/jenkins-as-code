#!/bin/sh
# Runs once, on the first start of an empty Postgres volume
# (docker-entrypoint-initdb.d). Safe to run again: existing roles and
# databases are skipped, so a database added later can be created on an
# existing volume with:
#   docker compose exec postgres sh /docker-entrypoint-initdb.d/01-service-databases.sh Creates one database per service, each owned
# by its own role, so a service can never read another service's tables.
#
# Passwords come from the environment (services/.env). They are passed to
# psql as variables (-v) and quoted with :'var', never pasted into the SQL
# text, so a password containing a quote cannot break or inject SQL.
set -eu

create_service_db() {
  name="$1"
  password="$2"
  psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname postgres \
       -v name="$name" -v password="$password" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'name', :'password')
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'name') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'name', :'name')
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'name') \gexec
-- By default every role may connect to every database: take that away.
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'name') \gexec
SQL
  echo "database and role ready: $name"
}

create_service_db catalog   "$CATALOG_DB_PASSWORD"
create_service_db inventory "$INVENTORY_DB_PASSWORD"
create_service_db orders    "$ORDERS_DB_PASSWORD"
create_service_db payments  "$PAYMENTS_DB_PASSWORD"
create_service_db gateway   "$GATEWAY_DB_PASSWORD"   # shopper accounts
