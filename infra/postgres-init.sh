#!/bin/bash
# One database and one login role per service. A service's credentials cannot open another
# service's database, so "no service reads another's database" is enforced by Postgres itself.
set -euo pipefail
for s in identity applications payments allocation admitcards scanning keys scoring results lookup notifications departments ledger; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-EOSQL
    CREATE ROLE svc_$s LOGIN PASSWORD 'svc_$s';
    CREATE DATABASE $s OWNER svc_$s;
    REVOKE ALL ON DATABASE $s FROM PUBLIC;
EOSQL
done
