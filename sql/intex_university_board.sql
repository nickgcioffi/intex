BEGIN;

-- Default projects to private so the public board only shows explicitly listed entries.
ALTER TABLE public.university_projects
    ADD COLUMN IF NOT EXISTS public_listing boolean NOT NULL DEFAULT false;

-- Seed the example projects only when their pillar exists and the title is new.
WITH proposals (title, description, pillar_id) AS (
    VALUES
        ('Offline learning resource guide',
         'Design an offline-friendly guide that helps educators find and share learning materials. Deliver a prototype and a short guide that staff can maintain.',
         1),
        ('Community water maintenance tracker',
         'Prototype a simple way for staff to record water tank maintenance and follow-up tasks. Deliver a working prototype and instructions for the field team.',
         2)
)
INSERT INTO public.university_projects (project_title, description, pillar_id, public_listing)
SELECT proposal.title, proposal.description, pillar.pillar_id, true
FROM proposals AS proposal
JOIN public.pillars AS pillar ON pillar.pillar_id = proposal.pillar_id
WHERE NOT EXISTS (
    SELECT 1
    FROM public.university_projects AS existing
    WHERE existing.project_title = proposal.title
);

COMMIT;

SELECT university_project_id, project_title
FROM public.university_projects
WHERE public_listing
ORDER BY university_project_id;
