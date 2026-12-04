const { readFileSync } = require('node:fs');
const path = require('node:path');
const MarkdownIt = require('markdown-it');

// Use the same Markdown rules for staff previews and public pages, with raw HTML and images disabled.
const markdown = new MarkdownIt({ html: false }).disable('image');
const documentLengthLimit = 25_000;
// Keep each public route, editor path, and fallback copy together so they use the same content key.
const documents = [
    { slug: 'annual-report', title: 'Annual report', back: 'accountability' },
    { slug: 'privacy', title: 'Privacy Policy', back: 'accountability', policy: true },
    { slug: 'usage', title: 'Terms of Use', back: 'history', policy: true },
].map(document => ({
    ...document,
    key: { page_url: `/${document.slug}`, content_section: 'document_page' },
    editorPath: `/admin/content-editor/pages/${document.slug}`,
    defaultBody: readFileSync(path.join(__dirname, 'document-copy', `${document.slug}.md`), 'utf8').trim(),
}));

// Format the stored calendar date in UTC so it stays the same across server time zones.
const publicationDateFormatter = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });

function formatPublicationDate(date) {
    return publicationDateFormatter.format(new Date(`${date}T00:00:00Z`));
}

function renderDocument(body) {
    return markdown.render(body);
}

module.exports = { documents, documentLengthLimit, formatPublicationDate, renderDocument };
