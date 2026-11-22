#!/bin/sh
# Runs once, when the Postgres volume is first created: one login and one database per service,
# so the issuer and the bank cannot read each other's books.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v issuer_pw="$ISSUER_DB_PASSWORD" -v bank_pw="$BANK_DB_PASSWORD" <<'SQL'
CREATE ROLE issuer LOGIN PASSWORD :'issuer_pw';
CREATE ROLE bank LOGIN PASSWORD :'bank_pw';
CREATE DATABASE issuer OWNER issuer;
CREATE DATABASE bank OWNER bank;
REVOKE ALL ON DATABASE issuer FROM PUBLIC;
REVOKE ALL ON DATABASE bank FROM PUBLIC;
SQL
