-- Apply after intex_field_sync_migration.sql. This migration grants no consent.
BEGIN;

-- Track review and publication for each uploaded photo.
CREATE TABLE public.field_photo_reviews (
    media_id bigint PRIMARY KEY REFERENCES public.media(media_id),
    version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
    verified_at timestamptz,
    public_id uuid UNIQUE,
    published_entry_id bigint,
    published_at timestamptz,
    FOREIGN KEY (published_entry_id, media_id)
        REFERENCES public.field_entry_photos(field_entry_id, media_id),
    CHECK (num_nonnulls(public_id, published_entry_id, published_at) IN (0, 3)),
    CHECK (published_at IS NULL OR verified_at IS NOT NULL)
);

-- Keep each depicted subject's consent details in its own row.
CREATE TABLE public.field_photo_subjects (
    photo_subject_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    media_id bigint NOT NULL REFERENCES public.field_photo_reviews(media_id),
    subject_reference text NOT NULL CHECK (length(btrim(subject_reference)) BETWEEN 1 AND 120),
    authorization_type text NOT NULL CHECK (authorization_type IN ('adult', 'guardian')),
    consent_date date,
    guardian_reference text CHECK (length(btrim(guardian_reference)) BETWEEN 1 AND 120),
    guardian_authorized_date date,
    withdrawn_date date,
    UNIQUE (media_id, photo_subject_id),
    CHECK (
        (guardian_reference IS NULL AND guardian_authorized_date IS NULL
            AND (authorization_type = 'adult' OR consent_date IS NULL))
        OR (authorization_type = 'guardian' AND consent_date IS NOT NULL
            AND guardian_reference IS NOT NULL AND guardian_authorized_date IS NOT NULL)
    ),
    CHECK (withdrawn_date IS NULL OR consent_date IS NULL OR withdrawn_date >= consent_date)
);

CREATE UNIQUE INDEX field_photo_subject_reference
    ON public.field_photo_subjects (media_id, lower(subject_reference));

-- Record the history of consent and publishing actions.
CREATE TABLE public.field_photo_events (
    photo_event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    media_id bigint NOT NULL REFERENCES public.field_photo_reviews(media_id),
    photo_subject_id bigint,
    action text NOT NULL CHECK (action IN ('add-subject', 'record-consent', 'verify-roster', 'publish', 'unpublish', 'withdraw')),
    performed_by_username text NOT NULL,
    performed_at timestamptz NOT NULL DEFAULT now(),
    public_id uuid,
    FOREIGN KEY (media_id, photo_subject_id)
        REFERENCES public.field_photo_subjects(media_id, photo_subject_id),
    CHECK ((action IN ('add-subject', 'record-consent', 'withdraw')) = (photo_subject_id IS NOT NULL))
);

CREATE INDEX field_photo_events_by_photo ON public.field_photo_events (media_id, photo_event_id DESC);

COMMIT;
