-- Run once after intex_auth_schema.sql, before enabling database-backed sessions.
-- Table layout expected by connect-pg-simple. No automatic DDL at app startup.
BEGIN;
CREATE TABLE public.session (
    sid varchar NOT NULL PRIMARY KEY,
    sess json NOT NULL,
    expire timestamp(6) NOT NULL
);
CREATE INDEX session_expire_idx ON public.session (expire);
COMMIT;
