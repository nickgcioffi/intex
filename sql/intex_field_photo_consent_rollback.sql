-- Destructive: archive consent and audit records with restricted access first.
BEGIN;

-- Drop dependent event and subject tables before the photo review table.
DROP TABLE public.field_photo_events;
DROP TABLE public.field_photo_subjects;
DROP TABLE public.field_photo_reviews;

COMMIT;
