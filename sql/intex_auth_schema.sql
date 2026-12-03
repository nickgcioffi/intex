BEGIN;

-- Separate assignable roles from the accounts that reference them.
CREATE TABLE public.roles (
    role_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    role_name varchar(50) NOT NULL UNIQUE,
    description text
);

-- Store login accounts and their password hashes.
CREATE TABLE public.users (
    user_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    first_name varchar(50) NOT NULL,
    last_name varchar(50) NOT NULL,
    email varchar(255) NOT NULL UNIQUE,
    password_hash text NOT NULL,
    role_id integer NOT NULL REFERENCES public.roles (role_id),
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
