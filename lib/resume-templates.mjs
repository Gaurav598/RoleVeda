// @ts-check
/**
 * lib/resume-templates.mjs — Three clean, ATS-readable, single-column HTML
 * templates for resumes plus a clean cover-letter template.
 *
 * Design rules:
 *   - Zero hidden / white-on-white keywords.
 *   - Zero skill progress bars, decorative icons, or layout tables.
 *   - Reuses bundled SIL OFL 1.1 fonts (fonts/dm-sans-latin.woff2 &
 *     fonts/space-grotesk-latin.woff2) via optional data URI or file URL
 *     with safe system sans-serif fallbacks.
 *   - Strict HTML escaping on every interpolated user/source string.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const TEMPLATE_IDS = Object.freeze([
  'ats-classic',
  'modern-professional',
  'technical-engineer',
]);

const SECTION_LABELS = Object.freeze({
  summary: 'Professional Summary',
  skills: 'Skills',
  experience: 'Work Experience',
  projects: 'Projects',
  education: 'Education',
  open_source: 'Open Source',
  certifications: 'Certifications',
  achievements: 'Achievements',
});

export function escHtml(value) {
  if (value === null || value === undefined || typeof value === 'object') return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;');
}

function safeHref(url) {
  const s = String(url ?? '').trim();
  if (/^https?:\/\//i.test(s) || /^mailto:/i.test(s)) return escHtml(s);
  return '';
}

function loadBundledFontFaceCss(rootDir = resolve('.')) {
  const dmPath = join(rootDir, 'fonts', 'dm-sans-latin.woff2');
  const sgPath = join(rootDir, 'fonts', 'space-grotesk-latin.woff2');
  const parts = [];
  try {
    if (existsSync(dmPath)) {
      const b64 = readFileSync(dmPath).toString('base64');
      parts.push(`@font-face { font-family: 'DM Sans'; src: url('data:font/woff2;base64,${b64}') format('woff2'); font-weight: 400 700; font-display: swap; }`);
    }
    if (existsSync(sgPath)) {
      const b64 = readFileSync(sgPath).toString('base64');
      parts.push(`@font-face { font-family: 'Space Grotesk'; src: url('data:font/woff2;base64,${b64}') format('woff2'); font-weight: 500 700; font-display: swap; }`);
    }
  } catch {
    // Graceful fallback to system sans-serif if font files unavailable.
  }
  return parts.join('\n');
}

function cssForTemplate(templateId, pageFormat = 'A4', rootDir = resolve('.')) {
  const size = pageFormat === 'Letter' ? 'Letter' : 'A4';
  const fonts = templateId === 'modern-professional' || templateId === 'technical-engineer'
    ? loadBundledFontFaceCss(rootDir)
    : '';

  if (templateId === 'modern-professional') {
    return `${fonts}
@page { size: ${size}; margin: 0.55in 0.6in; }
* { box-sizing: border-box; }
body { font-family: 'DM Sans', Arial, Helvetica, sans-serif; font-size: 9.8pt; line-height: 1.38; color: #1f2933; margin: 0; padding: 0; }
.resume-header { border-bottom: 2px solid #1e3a5f; padding-bottom: 8pt; margin-bottom: 11pt; }
h1 { font-family: 'Space Grotesk', Arial, Helvetica, sans-serif; font-size: 20pt; margin: 0 0 2pt 0; color: #102a43; letter-spacing: -0.01em; }
.headline { font-size: 10.5pt; color: #334e68; font-weight: 600; margin: 0 0 4pt 0; }
.contact { font-size: 8.8pt; color: #486581; margin: 0; }
.contact a { color: #1e3a5f; text-decoration: none; }
section { margin-bottom: 10pt; break-inside: avoid-page; }
h2 { font-family: 'Space Grotesk', Arial, Helvetica, sans-serif; font-size: 10.5pt; text-transform: uppercase; letter-spacing: 0.06em; color: #1e3a5f; border-bottom: 0.8pt solid #bcccdc; padding-bottom: 2pt; margin: 0 0 5pt 0; break-after: avoid; }
p { margin: 0 0 4pt 0; }
.entry { margin-bottom: 6pt; break-inside: avoid; }
.entry-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8pt; }
.entry-title { font-weight: 700; color: #102a43; }
.entry-meta { font-size: 8.8pt; color: #486581; white-space: nowrap; }
.entry-sub { font-size: 9pt; color: #334e68; margin: 1pt 0 2pt 0; }
ul { margin: 2pt 0 0 14pt; padding: 0; }
li { margin-bottom: 2pt; }
.skills-line { margin: 0 0 3pt 0; }
.skills-cat { font-weight: 700; color: #102a43; }
`;
  }

  if (templateId === 'technical-engineer') {
    return `${fonts}
@page { size: ${size}; margin: 0.5in 0.55in; }
* { box-sizing: border-box; }
body { font-family: 'DM Sans', Calibri, Arial, sans-serif; font-size: 9.5pt; line-height: 1.34; color: #111827; margin: 0; padding: 0; }
.resume-header { margin-bottom: 9pt; border-bottom: 1.5pt solid #111827; padding-bottom: 6pt; }
h1 { font-family: 'Space Grotesk', Arial, sans-serif; font-size: 19pt; margin: 0 0 2pt 0; color: #111827; }
.headline { font-size: 10pt; font-weight: 600; color: #374151; margin: 0 0 3pt 0; }
.contact { font-size: 8.6pt; color: #374151; margin: 0; }
.contact a { color: #111827; text-decoration: underline; }
section { margin-bottom: 9pt; }
h2 { font-size: 9.8pt; text-transform: uppercase; letter-spacing: 0.07em; color: #111827; border-bottom: 0.75pt solid #9ca3af; padding-bottom: 1.5pt; margin: 0 0 4pt 0; break-after: avoid; }
p { margin: 0 0 3pt 0; }
.entry { margin-bottom: 5pt; break-inside: avoid; }
.entry-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8pt; }
.entry-title { font-weight: 700; }
.entry-meta { font-size: 8.5pt; color: #4b5563; white-space: nowrap; }
.entry-sub { font-size: 8.8pt; color: #374151; font-style: italic; margin: 1pt 0 2pt 0; }
ul { margin: 2pt 0 0 13pt; padding: 0; }
li { margin-bottom: 1.8pt; }
.skills-line { margin: 0 0 2.5pt 0; }
.skills-cat { font-weight: 700; }
`;
  }

  // Default: ats-classic — ultra-readable conservative single-column layout
  return `
@page { size: ${size}; margin: 0.6in 0.6in; }
* { box-sizing: border-box; }
body { font-family: Arial, Helvetica, sans-serif; font-size: 10pt; line-height: 1.38; color: #111111; margin: 0; padding: 0; }
.resume-header { text-align: left; border-bottom: 1.2pt solid #222222; padding-bottom: 6pt; margin-bottom: 10pt; }
h1 { font-size: 19pt; margin: 0 0 2pt 0; font-weight: 700; }
.headline { font-size: 10.2pt; margin: 0 0 3pt 0; color: #333333; }
.contact { font-size: 9pt; color: #333333; margin: 0; }
.contact a { color: #111111; text-decoration: none; }
section { margin-bottom: 10pt; }
h2 { font-size: 10.5pt; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; border-bottom: 0.75pt solid #555555; padding-bottom: 1.5pt; margin: 0 0 4.5pt 0; break-after: avoid; }
p { margin: 0 0 4pt 0; }
.entry { margin-bottom: 6pt; break-inside: avoid; }
.entry-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8pt; }
.entry-title { font-weight: 700; }
.entry-meta { font-size: 9pt; color: #333333; white-space: nowrap; }
.entry-sub { font-size: 9.2pt; color: #333333; margin: 1pt 0 2pt 0; }
ul { margin: 2pt 0 0 15pt; padding: 0; }
li { margin-bottom: 2pt; }
.skills-line { margin: 0 0 3pt 0; }
.skills-cat { font-weight: 700; }
`;
}

function renderSection(key, doc) {
  const s = doc.sections?.[key];
  if (!s) return '';
  const heading = SECTION_LABELS[key] ?? key;

  if (key === 'summary') {
    if (!s.text || !String(s.text).trim()) return '';
    return `<section id="sec-summary"><h2>${escHtml(heading)}</h2><p>${escHtml(s.text)}</p></section>`;
  }

  if (key === 'skills') {
    const items = Array.isArray(s.items) ? s.items : [];
    if (!items.length) return '';
    const groups = new Map();
    for (const item of items) {
      const cat = item.group || 'Technical Skills';
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(item.name);
    }
    const lines = [...groups.entries()].map(
      ([cat, names]) => `<p class="skills-line"><span class="skills-cat">${escHtml(cat)}:</span> ${escHtml(names.join(', '))}</p>`,
    );
    return `<section id="sec-skills"><h2>${escHtml(heading)}</h2>${lines.join('\n')}</section>`;
  }

  if (key === 'experience' || key === 'projects' || key === 'open_source') {
    const entries = Array.isArray(s.entries) ? s.entries : [];
    if (!entries.length) return '';
    const htmlEntries = entries.map((e) => {
      const meta = [e.location, e.dates].filter(Boolean).join(' | ');
      const subParts = [e.organization || e.role_type || '', e.tech?.length ? `Tech: ${e.tech.join(', ')}` : ''].filter(Boolean);
      const linkHtml = e.url && safeHref(e.url) ? ` — <a href="${safeHref(e.url)}">${escHtml(e.url)}</a>` : '';
      const bullets = Array.isArray(e.bullets) && e.bullets.length
        ? `<ul>${e.bullets.map((b) => `<li>${escHtml(typeof b === 'string' ? b : b.text)}</li>`).join('')}</ul>`
        : '';
      return `<div class="entry">
        <div class="entry-head"><span class="entry-title">${escHtml(e.title)}</span><span class="entry-meta">${escHtml(meta)}</span></div>
        ${(subParts.length || linkHtml) ? `<div class="entry-sub">${escHtml(subParts.join(' · '))}${linkHtml}</div>` : ''}
        ${bullets}
      </div>`;
    });
    return `<section id="sec-${escHtml(key)}"><h2>${escHtml(heading)}</h2>${htmlEntries.join('\n')}</section>`;
  }

  if (key === 'education') {
    const entries = Array.isArray(s.entries) ? s.entries : [];
    if (!entries.length) return '';
    const htmlEntries = entries.map((e) => {
      const meta = [e.dates, e.grade].filter(Boolean).join(' | ');
      const sub = e.coursework ? `<div class="entry-sub">${escHtml(e.coursework)}</div>` : '';
      return `<div class="entry">
        <div class="entry-head"><span class="entry-title">${escHtml(e.title)}</span><span class="entry-meta">${escHtml(meta)}</span></div>
        ${e.institution ? `<div class="entry-sub">${escHtml(e.institution)}</div>` : ''}
        ${sub}
      </div>`;
    });
    return `<section id="sec-education"><h2>${escHtml(heading)}</h2>${htmlEntries.join('\n')}</section>`;
  }

  const listItems = Array.isArray(s.items) ? s.items : [];
  if (!listItems.length) return '';
  return `<section id="sec-${escHtml(key)}"><h2>${escHtml(heading)}</h2><ul>${listItems.map((item) => `<li>${escHtml(typeof item === 'string' ? item : item.text)}</li>`).join('')}</ul></section>`;
}

/**
 * Render a structured Resume document object into standalone ATS-readable HTML.
 */
export function renderResumeHtml(doc, { templateId = 'ats-classic', pageFormat = 'A4', rootDir = resolve('.') } = {}) {
  const safeTemplate = TEMPLATE_IDS.includes(templateId) ? templateId : 'ats-classic';
  const contact = doc.header?.contact ?? {};
  const contactParts = [];
  if (contact.location) contactParts.push(escHtml(contact.location));
  if (contact.email) contactParts.push(`<a href="mailto:${escHtml(contact.email)}">${escHtml(contact.email)}</a>`);
  if (contact.phone) contactParts.push(escHtml(contact.phone));
  for (const link of Array.isArray(contact.links) ? contact.links : []) {
    const href = safeHref(link);
    if (href) contactParts.push(`<a href="${href}">${escHtml(link.replace(/^https?:\/\//i, ''))}</a>`);
  }

  const order = Array.isArray(doc.section_order) && doc.section_order.length
    ? doc.section_order
    : Object.keys(SECTION_LABELS);
  const renderedSections = order.map((k) => renderSection(k, doc)).filter(Boolean).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(doc.header?.name || 'Resume')} — ${escHtml(doc.header?.headline || 'Resume')}</title>
  <style>${cssForTemplate(safeTemplate, pageFormat, rootDir)}</style>
</head>
<body>
  <main>
    <div class="resume-header">
      <h1>${escHtml(doc.header?.name || 'Candidate')}</h1>
      ${doc.header?.headline ? `<p class="headline">${escHtml(doc.header.headline)}</p>` : ''}
      ${contactParts.length ? `<p class="contact">${contactParts.join(' · ')}</p>` : ''}
    </div>
${renderedSections}
  </main>
</body>
</html>
`;
}

/**
 * Render a structured Cover Letter document into standalone clean HTML.
 */
export function renderCoverLetterHtml(letter, { pageFormat = 'A4' } = {}) {
  const size = pageFormat === 'Letter' ? 'Letter' : 'A4';
  const contact = letter.header?.contact ?? {};
  const contactLine = [contact.location, contact.email, contact.phone].filter(Boolean).map(escHtml).join(' · ');
  const paragraphs = (Array.isArray(letter.paragraphs) ? letter.paragraphs : [])
    .map((p) => `<p>${escHtml(typeof p === 'string' ? p : p.text)}</p>`)
    .join('\n  ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Cover Letter — ${escHtml(letter.company || '')} ${escHtml(letter.job_title || '')}</title>
  <style>
@page { size: ${size}; margin: 0.75in 0.8in; }
body { font-family: Arial, Helvetica, sans-serif; font-size: 10.5pt; line-height: 1.5; color: #1a1a1a; margin: 0; padding: 0; }
.letter-header { border-bottom: 1pt solid #333333; padding-bottom: 8pt; margin-bottom: 16pt; }
h1 { font-size: 18pt; margin: 0 0 2pt 0; }
.contact { font-size: 9pt; color: #444444; margin: 0; }
.meta { margin-bottom: 14pt; font-size: 10pt; color: #222222; }
p { margin: 0 0 11pt 0; }
.signoff { margin-top: 18pt; }
  </style>
</head>
<body>
  <div class="letter-header">
    <h1>${escHtml(letter.header?.name || 'Candidate')}</h1>
    ${contactLine ? `<p class="contact">${contactLine}</p>` : ''}
  </div>
  <div class="meta">
    <div>${escHtml(letter.date || '')}</div>
    <div><strong>Re:</strong> ${escHtml(letter.job_title || '')}${letter.company ? ` — ${escHtml(letter.company)}` : ''}</div>
  </div>
  <p>${escHtml(letter.salutation || 'Dear Hiring Team,')}</p>
  ${paragraphs}
  <p class="signoff">${escHtml(letter.closing || 'Sincerely,')}<br /><strong>${escHtml(letter.header?.name || '')}</strong></p>
</body>
</html>
`;
}
