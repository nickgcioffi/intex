BEGIN;

-- Historical program totals describe the whole reporting period, separately from individual visits.
CREATE TABLE IF NOT EXISTS public.program_outcome_reports (
    metric text NOT NULL CHECK (metric IN ('students_supported', 'wash_stations_built', 'local_employees')),
    report_month date NOT NULL CHECK (EXTRACT(DAY FROM report_month) = 1),
    reported_count integer NOT NULL CHECK (reported_count >= 0),
    source text NOT NULL CHECK (btrim(source) <> ''),
    approved boolean NOT NULL DEFAULT false,
    PRIMARY KEY (metric, report_month)
);

-- Preserve any staff correction when the migration is reapplied.
INSERT INTO public.program_outcome_reports (metric, report_month, reported_count, source, approved)
VALUES
    ('students_supported', DATE '2026-11-01', 977, 'SR&C program summary', true),
    ('wash_stations_built', DATE '2026-11-01', 105, 'SR&C program summary', true),
    ('local_employees', DATE '2026-11-01', 110, 'SR&C program summary', true)
ON CONFLICT (metric, report_month) DO NOTHING;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'intex_app') THEN
        GRANT SELECT ON public.program_outcome_reports TO intex_app;
    END IF;
END
$$;

COMMIT;
