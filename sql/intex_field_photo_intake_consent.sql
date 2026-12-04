-- Apply after intex_field_sync_migration.sql. Existing photos have no intake classification.
ALTER TABLE public.media
    ADD COLUMN field_consent_at_upload text CHECK (field_consent_at_upload IN ('adult', 'guardian', 'pending'));
