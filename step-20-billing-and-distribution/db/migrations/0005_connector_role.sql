-- 0005_connector_role
--
-- TWO ROLES (book lesson 19.8): the OWNER role (neondb_owner) owns the tables
-- and runs these migrations and the seed. The CONNECTOR role, stockroom_app,
-- is the only role the Worker connects as, through Hyperdrive. It may read the
-- business tables and nothing more; later migrations grant exactly what each
-- new tool needs (INSERT for create_order, in its own migration).
--
-- WHY IN SQL, NOT IN THE NEON CONSOLE: a role made in the console, the API or
-- `neon roles create` joins neon_superuser, which has BYPASSRLS, so it would
-- skip every row-level security policy. A role made with CREATE ROLE gets only
-- what is granted here. The checks below refuse a role that has either.
--
-- NO PASSWORD HERE: this file is committed. You set the password by hand on
-- each branch (ALTER ROLE stockroom_app WITH PASSWORD '...'), and the tests
-- set a random one for each run.
--
-- A role belongs to the whole Neon branch, not to one database, and the tests
-- run this file in a new database each time, so it creates the role only if
-- it doesn't exist yet. The grants are per database, so they always run.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;

  -- If the role already existed (made earlier on this branch, or by hand),
  -- refuse it unless it is as weak as the one above. ALTER ROLE can't take
  -- these rights away here: only a superuser may change them.
  IF EXISTS (SELECT 1 FROM pg_roles
              WHERE rolname = 'stockroom_app'
                AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) THEN
    RAISE EXCEPTION 'Role stockroom_app has superuser, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION. Drop it and run the migrations again, so this file creates it without them.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m
               JOIN pg_roles r ON r.oid = m.member
              WHERE r.rolname = 'stockroom_app') THEN
    RAISE EXCEPTION 'Role stockroom_app is a member of another role (for example neon_superuser, which has BYPASSRLS). Revoke that membership, or drop the role and let this migration create it.';
  END IF;

  -- The database name can't be a parameter, so format() quotes it as an identifier.
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END $$;

-- Read the business tables and the flat spreadsheet (compare_designs), and
-- nothing else: no INSERT, UPDATE, DELETE or TRUNCATE, no CREATE in any schema,
-- and no access to public.schema_migrations. No ALTER DEFAULT PRIVILEGES either:
-- a new table is closed to the server until a migration grants it on purpose.
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
GRANT SELECT ON public.categories, public.customers, public.products,
                public.orders, public.order_items, staging.flat_sales
  TO stockroom_app;

-- PostgreSQL 15 and later already deny CREATE on public to everyone but its
-- owner; say it anyway, so no older default lets the server change the schema.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
