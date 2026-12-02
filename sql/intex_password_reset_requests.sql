ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS password_reset_requested_at timestamptz;
