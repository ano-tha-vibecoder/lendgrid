#!/bin/sh
# Runs once, on an empty data directory. Creates the app login role; migrations then grant it table
# access. lendgrid_app never bypasses RLS (CLAUDE.md rule 4).
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v app_password="$APP_DB_PASSWORD" <<'SQL'
CREATE ROLE lendgrid_app LOGIN NOBYPASSRLS PASSWORD :'app_password';
SQL
