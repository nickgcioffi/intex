-- Proposed migration. Review and approve before running on INTEX.
-- Existing databases may already have a username column. Fresh databases using
-- intex_auth_schema.sql need this column. Assign unique names before staff log in.
BEGIN;

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS username varchar(50);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON public.users (username);

-- Store one authenticator enrollment per user, including recovery hashes and attempt counters.
CREATE TABLE public.user_mfa (
    user_id integer PRIMARY KEY REFERENCES public.users (user_id) ON DELETE CASCADE,
    encrypted_secret text,
    last_totp_step bigint CHECK (last_totp_step >= 0),
    recovery_code_hashes jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(recovery_code_hashes) = 'array'),
    failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
    attempt_window_started_at timestamptz,
    CHECK ((encrypted_secret IS NULL) = (last_totp_step IS NULL)),
    CHECK ((failed_attempts = 0) = (attempt_window_started_at IS NULL))
);

COMMIT;
