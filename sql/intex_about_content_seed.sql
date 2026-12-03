-- Store the initial About copy as a published version for the public page and editor.
INSERT INTO public.public_content (
    page_name,
    page_url,
    content_section,
    content_body,
    publication_status,
    published_date,
    content_version
)
SELECT
    'About',
    '/about',
    'about_page',
    json_build_object(
        'heading', 'Working alongside communities',
        'intro', 'Solomon Rise & Care Association brings together education, basic human needs, and job creation to support opportunity close to home.',
        'story', 'The association was established in 2025 in the Solomon Islands. Its work includes helping people access essentials, find learning opportunities, and gain experience through local businesses.'
    )::text,
    'published',
    CURRENT_DATE,
    1
WHERE NOT EXISTS (
    SELECT 1
    FROM public.public_content
    WHERE page_url = '/about'
      AND content_section = 'about_page'
);
