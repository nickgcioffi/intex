BEGIN;

-- Existing password hashes are preserved. A NULL hash means the account awaits setup.
ALTER TABLE public.users ALTER COLUMN password_hash DROP NOT NULL;

CREATE TABLE public.account_password_links (
    user_id integer NOT NULL REFERENCES public.users (user_id) ON DELETE CASCADE,
    purpose text NOT NULL CHECK (purpose IN ('setup', 'reset')),
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, purpose)
);

-- Recipient, status, or pending-account role changes revoke previously issued links.
-- Password changes also revoke any outstanding links, including changes outside the app.
CREATE FUNCTION public.revoke_changed_account_password_links()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    DELETE FROM public.account_password_links WHERE user_id = NEW.user_id;
    RETURN NULL;
END;
$$;

CREATE TRIGGER revoke_changed_account_password_links
    AFTER UPDATE OF email, is_active, role_id, password_hash ON public.users
    FOR EACH ROW
    WHEN (OLD.email IS DISTINCT FROM NEW.email
        OR (OLD.is_active AND NOT NEW.is_active)
        OR (OLD.password_hash IS NULL AND OLD.role_id IS DISTINCT FROM NEW.role_id)
        OR OLD.password_hash IS DISTINCT FROM NEW.password_hash)
    EXECUTE FUNCTION public.revoke_changed_account_password_links();

COMMIT;
