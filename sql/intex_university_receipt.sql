BEGIN;

-- Reuse the email outbox and allow one receipt per university application.
ALTER TABLE inquiry_email_outbox
    ADD COLUMN IF NOT EXISTS university_tracking_hash text UNIQUE
        REFERENCES university_project_applications (tracking_hash),
    ALTER COLUMN inquiry_id DROP NOT NULL,
    DROP CONSTRAINT IF EXISTS inquiry_email_outbox_kind_check,
    DROP CONSTRAINT IF EXISTS inquiry_email_outbox_source_check;

-- Require each queued email to reference the source that matches its kind.
ALTER TABLE inquiry_email_outbox
    ADD CONSTRAINT inquiry_email_outbox_source_check CHECK (
        (kind = 'university_receipt' AND inquiry_id IS NULL AND university_tracking_hash IS NOT NULL)
        OR (kind IN ('acknowledgment', 'assignment', 'reminder', 'response')
            AND inquiry_id IS NOT NULL AND university_tracking_hash IS NULL)
    );

COMMIT;
