BEGIN;

-- A cleared record makes a library asset available across all public pages.
CREATE TABLE IF NOT EXISTS public.profile_photo_reviews (
    photo_key text PRIMARY KEY CHECK (photo_key ~ '^[a-z0-9-]+$'),
    legacy_confirmed_at timestamptz,
    cleared_at timestamptz,
    withdrawn_at timestamptz,
    withdrawn_by text,
    CHECK ((withdrawn_at IS NULL) = (withdrawn_by IS NULL))
);

-- Keep individual and guardian details private, separate from profile versions.
CREATE TABLE IF NOT EXISTS public.profile_photo_permissions (
    photo_key text NOT NULL REFERENCES public.profile_photo_reviews(photo_key),
    subject_name text NOT NULL CHECK (length(btrim(subject_name)) BETWEEN 1 AND 120),
    permission_date date NOT NULL,
    guardian_name text CHECK (length(btrim(guardian_name)) BETWEEN 1 AND 120),
    recorded_by text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (photo_key, subject_name)
);

-- The site team confirmed permission, including guardian permission where applicable.
-- Migration time records when this confirmation was logged. Original names and dates are unknown.
INSERT INTO public.profile_photo_reviews (photo_key, legacy_confirmed_at, cleared_at)
SELECT photo_key, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM (VALUES
    ('srca-education'), ('srca-students'), ('srca-sanitation'), ('srca-home-repair'),
    ('srca-water-tank'), ('srca-job-creation-masonry'), ('srca-construction'),
    ('srca-business-training'), ('srca-detail-enterprise-garden')
) AS existing(photo_key)
ON CONFLICT (photo_key) DO NOTHING;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'intex_app') THEN
        GRANT SELECT, INSERT, UPDATE ON public.profile_photo_reviews TO intex_app;
        GRANT SELECT, INSERT ON public.profile_photo_permissions TO intex_app;
    END IF;
END
$$;

COMMIT;
