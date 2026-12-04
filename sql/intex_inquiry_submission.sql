BEGIN;
-- Keep existing installations compatible with the public inquiry transaction.
ALTER TABLE public.inquiries ADD COLUMN IF NOT EXISTS university_program text;
ALTER TABLE public.crm ADD COLUMN IF NOT EXISTS inquiry_id bigint REFERENCES public.inquiries (inquiry_id);

COMMIT;
