-- Run as the object owner after reviewing the target database's ACLs and dependencies.
-- Targets the application role and two objects only. RESTRICT preserves other grants.
BEGIN;
SET LOCAL search_path TO pg_catalog;
SET LOCAL lock_timeout TO '5s';
LOCK TABLE public.audit_history IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
    app_role oid := 'intex_app'::regrole;
    history oid := 'public.audit_history'::regclass;
    id_sequence regclass := pg_get_serial_sequence('public.audit_history', 'audit_event_id')::regclass;
    id_kind "char";
    member record;
    dependent_view oid;
BEGIN
    SELECT attidentity INTO id_kind FROM pg_attribute
        WHERE attrelid = history AND attname = 'audit_event_id' AND NOT attisdropped;
    IF id_sequence IS NULL OR id_kind IS NULL THEN
        RAISE EXCEPTION 'Expected an owned sequence for public.audit_history.audit_event_id';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid = history AND relkind <> 'r')
        OR EXISTS (SELECT 1 FROM pg_inherits WHERE history IN (inhparent, inhrelid)) THEN
        RAISE EXCEPTION 'Review permissions for inherited or partitioned audit tables separately';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = history AND contype = 'f'
        AND (confupdtype IN ('c','n','d') OR confdeltype IN ('c','n','d'))) THEN
        RAISE EXCEPTION 'A referential action can rewrite audit rows. Review the foreign key before proceeding';
    END IF;

    -- Table-level REVOKE also removes corresponding direct column-level privileges.
    REVOKE ALL PRIVILEGES ON TABLE public.audit_history FROM intex_app RESTRICT;
    GRANT SELECT, INSERT ON TABLE public.audit_history TO intex_app;
    EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %s FROM intex_app RESTRICT', id_sequence);
    -- IDENTITY assigns values internally. A serial default calls nextval, which needs USAGE.
    IF id_kind = '' THEN
        EXECUTE format('GRANT USAGE ON SEQUENCE %s TO intex_app', id_sequence);
    END IF;

    -- Consider every direct/indirect member role, including roles reachable via SET ROLE.
    -- Refuse shared or ownership paths instead of changing PUBLIC, role memberships or owners.
    FOR member IN SELECT * FROM pg_roles WHERE pg_has_role(app_role, oid, 'MEMBER') LOOP
        IF member.rolsuper OR member.rolcreaterole OR member.rolname = 'rds_superuser'
            OR EXISTS (SELECT 1 FROM pg_class WHERE oid IN (history, id_sequence) AND relowner = member.oid)
            OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND nspowner = member.oid)
            OR EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = member.oid)
            OR has_table_privilege(member.oid, history, 'UPDATE,DELETE,TRUNCATE,TRIGGER')
            OR has_any_column_privilege(member.oid, history, 'UPDATE')
            OR has_sequence_privilege(member.oid, id_sequence, 'UPDATE')
        THEN
            RAISE EXCEPTION 'Role % retains administrative or write access to audit history. Review shared privileges and ownership', member.rolname;
        END IF;
    END LOOP;
    -- Follow views of views too. Writable view privileges can be exercised via the view owner.
    WITH RECURSIVE dependent_relations(oid) AS (
        VALUES (history)
        UNION
        SELECT rule.ev_class
          FROM dependent_relations parent
          JOIN pg_depend dep ON dep.refclassid = 'pg_class'::regclass AND dep.refobjid = parent.oid
          JOIN pg_rewrite rule ON dep.classid = 'pg_rewrite'::regclass AND dep.objid = rule.oid
          JOIN pg_class rel ON rel.oid = rule.ev_class AND rel.relkind = 'v'
    )
    SELECT view.oid INTO dependent_view FROM dependent_relations view
      JOIN pg_roles role ON pg_has_role(app_role, role.oid, 'MEMBER')
     WHERE view.oid <> history
       AND (has_any_column_privilege(role.oid, view.oid, 'UPDATE')
            OR has_table_privilege(role.oid, view.oid, 'DELETE'))
     LIMIT 1;
    IF dependent_view IS NOT NULL THEN
        RAISE EXCEPTION 'Review write privileges on dependent view %', dependent_view::regclass;
    END IF;
    IF NOT has_schema_privilege(app_role, 'public', 'USAGE')
        OR NOT has_table_privilege(app_role, history, 'SELECT')
        OR NOT has_table_privilege(app_role, history, 'INSERT')
        OR (id_kind = '' AND NOT has_sequence_privilege(app_role, id_sequence, 'USAGE')) THEN
        RAISE EXCEPTION 'Application lacks required audit permissions';
    END IF;
END $$;
COMMIT;
