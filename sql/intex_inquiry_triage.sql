BEGIN;

-- Give each inquiry one assessment job and a place to store its result.
CREATE TABLE IF NOT EXISTS inquiry_triage (
    inquiry_id bigint PRIMARY KEY REFERENCES inquiries(inquiry_id),
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'processing', 'complete', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    run_after timestamptz NOT NULL DEFAULT now(),
    lease_id uuid,
    suggestion jsonb,
    attempt_log jsonb NOT NULL DEFAULT '[]',
    last_error text,
    completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS inquiry_triage_due ON inquiry_triage (run_after) WHERE state IN ('queued', 'processing');

-- Save staff review decisions as separate records to retain their history.
CREATE TABLE IF NOT EXISTS inquiry_triage_reviews (
    review_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    inquiry_id bigint NOT NULL REFERENCES inquiries(inquiry_id),
    reviewed_by text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT now(),
    compared_to_ai boolean NOT NULL,
    decisions jsonb NOT NULL,
    approved_values jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS inquiry_triage_reviews_recent ON inquiry_triage_reviews (inquiry_id, review_id DESC);

-- Keep outgoing emails in the database until the worker can send them.
CREATE TABLE IF NOT EXISTS inquiry_email_outbox (
    email_id uuid PRIMARY KEY,
    inquiry_id bigint NOT NULL REFERENCES inquiries(inquiry_id),
    event_key text NOT NULL UNIQUE,
    kind text NOT NULL CHECK (kind IN ('acknowledgment', 'assignment', 'reminder', 'response')),
    recipient text NOT NULL,
    subject text NOT NULL,
    body text NOT NULL,
    staff_owner text,
    approved_by text,
    review_id bigint REFERENCES inquiry_triage_reviews(review_id),
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'processing', 'accepted', 'failed', 'canceled', 'uncertain')),
    attempts integer NOT NULL DEFAULT 0,
    run_after timestamptz NOT NULL DEFAULT now(),
    lease_id uuid,
    first_attempt_at timestamptz,
    uncertain_attempt boolean NOT NULL DEFAULT false,
    provider_id text,
    provider_event text,
    check_after timestamptz,
    accepted_at timestamptz,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inquiry_email_due ON inquiry_email_outbox (run_after) WHERE state IN ('queued', 'processing');
CREATE INDEX IF NOT EXISTS inquiry_email_receipts ON inquiry_email_outbox (check_after) WHERE state = 'accepted';
CREATE INDEX IF NOT EXISTS inquiry_email_history ON inquiry_email_outbox (inquiry_id, created_at DESC);

COMMIT;
