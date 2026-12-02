ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS can_edit_content boolean NOT NULL DEFAULT false;
