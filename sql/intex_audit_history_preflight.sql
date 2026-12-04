-- Capture sanitized catalog metadata before and after a separately approved staging change.
-- Read-only. No audit-history rows, credentials, function bodies or role settings are read.
BEGIN READ ONLY;
SET LOCAL search_path TO pg_catalog;
SELECT current_database(), current_user, version();

-- Effective privileges, including PUBLIC, inheritance and roles the app may assume.
WITH member AS (
  SELECT oid, rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication
  FROM pg_roles WHERE pg_has_role('intex_app', oid, 'MEMBER')
)
SELECT m.rolname, m.rolsuper, m.rolcreaterole, m.rolcreatedb, m.rolreplication,
       pg_has_role('intex_app', m.oid, 'USAGE') AS inherited_now,
       has_table_privilege(m.oid, 'public.audit_history', 'SELECT') AS can_select,
       has_table_privilege(m.oid, 'public.audit_history', 'INSERT') AS can_insert,
       has_any_column_privilege(m.oid, 'public.audit_history', 'UPDATE') AS can_update_any_column,
       has_table_privilege(m.oid, 'public.audit_history', 'DELETE') AS can_delete,
       has_table_privilege(m.oid, 'public.audit_history', 'TRUNCATE') AS can_truncate,
       has_table_privilege(m.oid, 'public.audit_history', 'TRIGGER') AS can_add_trigger
FROM member m ORDER BY m.rolname;

SELECT c.oid::regclass AS object, c.relkind, pg_get_userbyid(c.relowner) AS owner, c.relacl
FROM pg_class c WHERE c.oid IN ('public.audit_history'::regclass,
  pg_get_serial_sequence('public.audit_history','audit_event_id')::regclass);
SELECT attname, attidentity, attacl FROM pg_attribute
WHERE attrelid = 'public.audit_history'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum;
SELECT nspname, pg_get_userbyid(nspowner) AS schema_owner, nspacl FROM pg_namespace WHERE nspname='public';
SELECT datname, pg_get_userbyid(datdba) AS database_owner FROM pg_database WHERE datname=current_database();

SELECT rolname, has_sequence_privilege(oid, seq, 'USAGE') AS can_advance,
  has_sequence_privilege(oid, seq, 'SELECT') AS can_read,
  has_sequence_privilege(oid, seq, 'UPDATE') AS can_reset
FROM pg_roles CROSS JOIN LATERAL (SELECT pg_get_serial_sequence('public.audit_history','audit_event_id')::regclass AS seq) id
WHERE pg_has_role('intex_app', oid, 'MEMBER') ORDER BY rolname;

SELECT conname, conrelid::regclass AS referencing_table, confrelid::regclass AS referenced_table,
       pg_get_constraintdef(oid) AS definition
FROM pg_constraint WHERE contype = 'f' AND 'public.audit_history'::regclass IN (conrelid, confrelid);
SELECT pg_describe_object(classid, objid, objsubid) AS dependency, deptype
FROM pg_depend WHERE refclassid = 'pg_class'::regclass AND refobjid = 'public.audit_history'::regclass;
SELECT inhparent::regclass, inhrelid::regclass FROM pg_inherits
WHERE 'public.audit_history'::regclass IN (inhparent, inhrelid);

-- Have the DB owner inspect these routine bodies privately, including dynamic SQL and routines they call.
-- Include all non-system trigger functions, even when attached to a different table.
SELECT p.oid::regprocedure AS routine, pg_get_userbyid(p.proowner) AS owner,
       has_function_privilege('intex_app',p.oid,'EXECUTE') AS app_execute
FROM pg_proc p JOIN pg_namespace ns ON ns.oid=p.pronamespace
WHERE p.prosecdef AND ns.nspname !~ '^pg_' AND ns.nspname <> 'information_schema' ORDER BY 1;
SELECT t.tgrelid::regclass AS relation, t.tgname, t.tgfoid::regprocedure AS routine, p.prosecdef
FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace ns ON ns.oid=c.relnamespace
WHERE NOT t.tgisinternal AND ns.nspname !~ '^pg_' AND ns.nspname <> 'information_schema' ORDER BY 1, 2;
SELECT c.oid::regclass AS relation, r.rulename, r.ev_type, r.is_instead
FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class JOIN pg_namespace ns ON ns.oid=c.relnamespace
WHERE r.rulename <> '_RETURN' AND ns.nspname !~ '^pg_' AND ns.nspname <> 'information_schema' ORDER BY 1, 2;
ROLLBACK;
