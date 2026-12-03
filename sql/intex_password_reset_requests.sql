-- Add a timestamp the staff list can use to flag a pending password reset request.
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS password_reset_requested_at timestamptz;
