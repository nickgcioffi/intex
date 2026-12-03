-- Review and apply once before deploying field synchronization.
-- Existing rows keep their current identity, authorship and publication state.
BEGIN;

-- Add the browser draft ID, submitting account, and content fingerprint as a group.
ALTER TABLE public.field_entries
    ADD COLUMN client_uuid uuid UNIQUE,
    ADD COLUMN sync_user_id integer REFERENCES public.users(user_id),
    ADD COLUMN submission_hash text,
    ADD CONSTRAINT field_sync_identity CHECK (
        num_nonnulls(client_uuid, sync_user_id, submission_hash) IN (0, 3)
    );

-- Store the compressed photo bytes alongside the existing media record.
ALTER TABLE public.media
    ADD COLUMN photo_bytes bytea CHECK (octet_length(photo_bytes) BETWEEN 1 AND 196608);

COMMIT;
