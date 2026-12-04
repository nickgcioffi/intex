BEGIN;

-- Email identifies a contact. Inquiry submissions and their consent remain separate records.
CREATE TABLE IF NOT EXISTS public.crm_contacts (
    contact_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email text NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND length(email) BETWEEN 1 AND 255),
    contact_name text NOT NULL,
    phone text
);

ALTER TABLE public.inquiries ADD COLUMN IF NOT EXISTS crm_contact_id bigint REFERENCES public.crm_contacts(contact_id);
CREATE INDEX IF NOT EXISTS inquiries_crm_contact_idx ON public.inquiries (crm_contact_id, inquiry_id DESC);

-- A contact can represent several partners without duplicating the person.
CREATE TABLE IF NOT EXISTS public.crm_partner_contacts (
    partner_id bigint NOT NULL REFERENCES public.partners(partner_id) ON DELETE CASCADE,
    contact_id bigint NOT NULL REFERENCES public.crm_contacts(contact_id),
    contact_role text,
    PRIMARY KEY (partner_id, contact_id)
);
CREATE INDEX IF NOT EXISTS crm_partner_contacts_contact_idx ON public.crm_partner_contacts (contact_id);

-- Use the earliest inquiry's contact details; keep the original copy on every submission.
INSERT INTO public.crm_contacts (email, contact_name, phone)
SELECT DISTINCT ON (lower(btrim(email))) lower(btrim(email)),
       btrim(concat_ws(' ', first_name, last_name)), nullif(btrim(phone), '')
FROM public.inquiries
WHERE length(btrim(email)) BETWEEN 1 AND 255 AND btrim(email) ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
ORDER BY lower(btrim(email)), inquiry_id
ON CONFLICT (email) DO NOTHING;

UPDATE public.inquiries AS inquiry
SET crm_contact_id = contact.contact_id
FROM public.crm_contacts AS contact
WHERE inquiry.crm_contact_id IS NULL AND lower(btrim(inquiry.email)) = contact.email;

-- Existing partners retain their main contact and gain the same relationship link as new ones.
INSERT INTO public.crm_contacts (email, contact_name, phone)
SELECT DISTINCT ON (lower(btrim(email))) lower(btrim(email)),
       btrim(concat_ws(' ', partner_first, partner_last)), nullif(btrim(phone), '')
FROM public.partners
WHERE length(btrim(email)) BETWEEN 1 AND 255 AND btrim(email) ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
ORDER BY lower(btrim(email)), partner_id
ON CONFLICT (email) DO NOTHING;

INSERT INTO public.crm_partner_contacts (partner_id, contact_id, contact_role)
SELECT partner.partner_id, contact.contact_id, partner.position
FROM public.partners AS partner
JOIN public.crm_contacts AS contact ON contact.email = lower(btrim(partner.email))
ON CONFLICT (partner_id, contact_id) DO NOTHING;

-- Match on email inside the inquiry insert transaction, including concurrent submissions.
CREATE OR REPLACE FUNCTION public.match_inquiry_contact()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
    normalized_email text := lower(btrim(NEW.email));
BEGIN
    NEW.crm_contact_id := NULL;
    IF length(normalized_email) BETWEEN 1 AND 255 AND normalized_email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
        INSERT INTO public.crm_contacts (email, contact_name, phone)
        VALUES (normalized_email, btrim(concat_ws(' ', NEW.first_name, NEW.last_name)), nullif(btrim(NEW.phone), ''))
        ON CONFLICT (email) DO NOTHING;
        SELECT contact_id INTO NEW.crm_contact_id FROM public.crm_contacts WHERE email = normalized_email;
    END IF;
    RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS match_inquiry_contact ON public.inquiries;
CREATE TRIGGER match_inquiry_contact
    BEFORE INSERT OR UPDATE OF email ON public.inquiries
    FOR EACH ROW EXECUTE FUNCTION public.match_inquiry_contact();

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'intex_app') THEN
        GRANT SELECT, INSERT ON public.crm_contacts, public.crm_partner_contacts TO intex_app;
        GRANT USAGE ON SEQUENCE public.crm_contacts_contact_id_seq TO intex_app;
        GRANT SELECT ON public.partners TO intex_app;
        GRANT INSERT (organization) ON public.partners TO intex_app;
        GRANT USAGE ON SEQUENCE public.partners_partner_id_seq TO intex_app;
    END IF;
END
$$;

COMMIT;
