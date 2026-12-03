-- Give accounts a separate permission flag for editing public content drafts.
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS can_edit_content boolean NOT NULL DEFAULT false;
