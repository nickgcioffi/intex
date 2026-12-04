BEGIN;

-- Extend existing applications with proposal, review, and archive details.
ALTER TABLE public.university_project_applications
    ADD COLUMN IF NOT EXISTS contact_email text,
    ADD COLUMN IF NOT EXISTS university_name text,
    ADD COLUMN IF NOT EXISTS proposal text,
    ADD COLUMN IF NOT EXISTS tracking_hash text,
    ADD COLUMN IF NOT EXISTS funding_budget numeric(12,2),
    ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
    ADD COLUMN IF NOT EXISTS archived_at timestamptz,
    ADD COLUMN IF NOT EXISTS archived_by text;

-- Look up private status links by hash and allow only one approved application per project.
CREATE UNIQUE INDEX IF NOT EXISTS university_application_tracking_key
    ON public.university_project_applications (tracking_hash);
CREATE UNIQUE INDEX IF NOT EXISTS university_one_approved_team
    ON public.university_project_applications (university_project_id)
    WHERE application_status = 'approved';

-- Record the amount, time, and staff member for each payment made outside the site.
ALTER TABLE public.university_project_milestones
    ADD COLUMN IF NOT EXISTS funding_released numeric(12,2),
    ADD COLUMN IF NOT EXISTS released_at timestamptz,
    ADD COLUMN IF NOT EXISTS released_by text;

-- Give the two example projects the same starting rubric.
INSERT INTO public.university_project_rubric (university_project_id, criterion_number, criterion_text)
SELECT project.university_project_id, criteria.number, criteria.description
FROM public.university_projects AS project
CROSS JOIN (VALUES
    (1, 'Fit with the project objective'),
    (2, 'Feasibility of the approach'),
    (3, 'Value to the community and quality of the handoff')
) AS criteria(number, description)
WHERE project.project_title IN ('Offline learning resource guide', 'Community water maintenance tracker')
ON CONFLICT DO NOTHING;

-- Seed a milestone sequence for the example projects while preserving any existing rows.
INSERT INTO public.university_project_milestones (university_project_id, milestone_number, milestone_text)
SELECT project.university_project_id, milestones.number, milestones.description
FROM public.university_projects AS project
CROSS JOIN (VALUES
    (1, 'Confirm scope and share a work plan'),
    (2, 'Demonstrate the prototype and summarize feedback'),
    (3, 'Deliver the final prototype and handoff instructions')
) AS milestones(number, description)
WHERE project.project_title IN ('Offline learning resource guide', 'Community water maintenance tracker')
ON CONFLICT DO NOTHING;

COMMIT;
