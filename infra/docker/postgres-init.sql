-- Dev only: the app login role. Migrations run as lendgrid_owner; the app connects as lendgrid_app (no BYPASSRLS).
CREATE ROLE lendgrid_app LOGIN PASSWORD 'lendgrid_app' NOBYPASSRLS;
