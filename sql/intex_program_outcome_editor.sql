BEGIN;

-- The staff publisher upserts dated reports inside the same transaction as its audit event.
-- Apply after intex_program_outcome_reports.sql. The app needs no delete permission.
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'intex_app') THEN
        GRANT INSERT (metric, report_month, reported_count, source, approved),
            UPDATE (reported_count, source, approved)
            ON public.program_outcome_reports TO intex_app;
    END IF;
END
$$;

COMMIT;
