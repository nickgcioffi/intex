BEGIN;

-- Older inquiry records keep NULL for details the previous form did not collect.
ALTER TABLE public.inquiries
    ADD COLUMN IF NOT EXISTS giving_range text,
    ADD COLUMN IF NOT EXISTS university text,
    ADD COLUMN IF NOT EXISTS university_program text;

COMMIT;
