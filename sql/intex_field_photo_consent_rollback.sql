-- Destructive: archive consent and audit records with restricted access first.
BEGIN;

DROP TABLE public.field_photo_events;
DROP TABLE public.field_photo_subjects;
DROP TABLE public.field_photo_reviews;

COMMIT;
