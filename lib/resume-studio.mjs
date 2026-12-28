// @ts-check
/**
 * lib/resume-studio.mjs — Phase 5 AI Resume & Document Intelligence Studio.
 *
 * Core capabilities:
 *   - Master Resume derivation from verified Phase 2 Knowledge Base facts ONLY.
 *   - Job-specific deterministic-first tailoring using Phase 3 job + Phase 4 match report.
 *   - Optional local Ollama (`ornith-1.5:9b`, `num_ctx: 8192`) bullet rewriting
 *     and advisory critique pass (never approves factual claims; unload in finally!).
 *   - Evidence-grounded Cover Letter generation & verification.
 *   - Before/after tailoring diff & explanation engine.
 *   - Local PDF rendering via Playwright + existing system Chrome/Edge (ZERO downloads!).
 *   - Complete local Application Document Pack builder.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createOllamaClient, DEFAULT_OLLAMA_NUM_CTX } from './ollama-client.mjs';
import { assertModelAllowedOnHardware, loadProviderPolicy, resolveActiveProvider } from './provider-policy.mjs';
import { guardPosting } from '../posting-guard.mjs';
import { untrustedInput } from './untrusted-input.mjs';
import { classifyExperienceSource, normalizeSkill, projectVerifiedCandidate } from './skill-taxonomy.mjs';
import {
  DEFAULT_DOCUMENTS_DIR,
  DEFAULT_STUDIO_CONFIG_PATH,
  loadGeneratedDocument,
  loadMasterResume,
  loadStudioConfig,
  loadVariant,
  saveApplicationPackage,
  saveGeneratedBundle,
  saveMasterResumeSnapshot,
} from './resume-store.mjs';
import { renderCoverLetterHtml, renderResumeHtml } from './resume-templates.mjs';
import { verifyCoverLetterDocument, verifyResumeDocument } from './document-verifier.mjs';
import { analyzeResumeQuality } from './document-quality.mjs';

const SYSTEM_BROWSER_CANDIDATES = Object.freeze([
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]);

export function findLocalBrowserExecutable() {
  for (const p of SYSTEM_BROWSER_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * Render HTML -> PDF sequentially using existing Playwright + local system browser.
 * NEVER downloads browser binaries and disables background networking.
 */
export async function renderHtmlToPdfBuffer(html, { pageFormat = 'A4', executablePath = findLocalBrowserExecutable() } = {}) {
  if (!executablePath) {
    throw new Error('No local Chromium/Chrome/Edge executable found. Refusing to auto-download browser binaries.');
  }
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-extensions',
      '--no-first-run',
    ],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 15_000 });
    const pdfBuf = await page.pdf({
      format: pageFormat === 'Letter' ? 'Letter' : 'A4',
      printBackground: true,
      preferCSSPageSize: true,
    });
    return Buffer.from(pdfBuf);
  } finally {
    await browser.close();
  }
}

function truncateWord(text, maxLen = 72) {
  const s = String(text ?? '').trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 24 ? cut.slice(0, lastSpace) : cut).trim();
}

function makeDocId(prefix, seed) {
  return `${prefix}_${createHash('sha256').update(String(seed), 'utf8').digest('hex').slice(0, 12)}`;
}

function extractHeaderFromVerifiedKb(kb) {
  const verified = (kb?.facts ?? []).filter((f) => f && f.verification_status === 'verified');
  const byKey = (re) => verified.find((f) => f.category === 'personal' && re.test(String(f.field_key ?? '')))?.value ?? '';
  const links = verified
    .filter((f) => f.category === 'personal' && /url|link|github|linkedin|portfolio|website/i.test(String(f.field_key ?? '')))
    .map((f) => String(f.value).trim())
    .filter((u) => /^https?:\/\//i.test(u));
  const city = byKey(/city|location/);
  const country = byKey(/country/);
  const loc = [city, country].filter(Boolean).join(', ');
  return {
    name: String(byKey(/full_?name|^name$/) || kb?.personal?.fullName || 'Candidate').trim(),
    headline: String(byKey(/headline|title/) || '').trim(),
    contact: {
      location: loc || '',
      email: String(byKey(/email/) || '').trim(),
      phone: String(byKey(/phone|mobile/) || '').trim(),
      links: [...new Set(links)],
    },
  };
}

/**
 * Derive an immutable Master Resume representation strictly from verified KB facts.
 */
export function buildMasterResume(kb, { docsDir = DEFAULT_DOCUMENTS_DIR, persist = false } = {}) {
  const candidate = projectVerifiedCandidate(kb, { minVerifiedFacts: 1 });
  const header = extractHeaderFromVerifiedKb(kb);

  const skills = candidate.skills.map((s) => ({
    name: s.display,
    key: s.key,
    group: 'Technical Skills',
    fact_ids: [s.fact_id],
  }));

  const experience = candidate.experience_facts.map((f) => {
    const context = classifyExperienceSource(f);
    const val = String(f.value ?? '').trim();
    const isIntern = context === 'internship';
    return {
      entry_id: f.fact_id,
      title: truncateWord(val, 72),
      organization: '',
      role_type: isIntern ? 'Internship' : 'Professional Experience',
      location: '',
      dates: (val.match(/\b(19|20)\d{2}(?:\s*[-–—]\s*(?:(19|20)\d{2}|present|current))?\b/i)?.[0] ?? ''),
      evidence_context: context,
      fact_ids: [f.fact_id],
      bullets: [{ text: val, fact_ids: [f.fact_id] }],
    };
  });

  const projects = candidate.project_facts.map((f) => ({
    entry_id: f.fact_id,
    title: String(f.field_key || 'Project').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    role_type: 'Personal Project',
    dates: (String(f.value ?? '').match(/\b(19|20)\d{2}\b/)?.[0] ?? ''),
    tech: [],
    fact_ids: [f.fact_id],
    bullets: [{ text: String(f.value ?? '').trim(), fact_ids: [f.fact_id] }],
  }));

  const openSource = candidate.open_source_facts.map((f) => ({
    entry_id: f.fact_id,
    title: String(f.field_key || 'Open Source').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    role_type: 'Open Source Contribution',
    fact_ids: [f.fact_id],
    bullets: [{ text: String(f.value ?? '').trim(), fact_ids: [f.fact_id] }],
  }));

  const education = candidate.education_facts.map((f) => ({
    entry_id: f.fact_id,
    title: String(f.value ?? '').trim(),
    institution: '',
    dates: (String(f.value ?? '').match(/\b(19|20)\d{2}\b/)?.[0] ?? ''),
    grade: '',
    fact_ids: [f.fact_id],
  }));

  const certifications = candidate.certification_facts.map((f) => ({ text: String(f.value ?? '').trim(), fact_ids: [f.fact_id] }));
  const achievements = candidate.verified_facts
    .filter((f) => f.category === 'achievement')
    .map((f) => ({ text: String(f.value ?? '').trim(), fact_ids: [f.fact_id] }));

  const master = {
    schema_version: 1,
    kind: 'master_resume',
    immutable: true,
    profile_version: candidate.profile_version,
    verified_fact_count: candidate.verified_count,
    excluded_fact_counts: candidate.excluded_counts,
    header,
    section_order: ['summary', 'skills', 'experience', 'projects', 'education', 'open_source', 'certifications', 'achievements'],
    sections: {
      summary: {
        text: '',
        fact_ids: [],
      },
      skills: { items: skills },
      experience: { entries: experience },
      projects: { entries: projects },
      open_source: { entries: openSource },
      education: { entries: education },
      certifications: { items: certifications },
      achievements: { items: achievements },
    },
    generated_at: new Date().toISOString(),
  };

  if (persist) {
    const existing = loadMasterResume(docsDir);
    if (!existing || existing.profile_version !== master.profile_version) {
      saveMasterResumeSnapshot(master, docsDir);
    } else {
      return { master: existing, candidate };
    }
  }
  return { master, candidate };
}

function buildDeterministicSummary(master, candidate, job, variant) {
  const role = job?.job_title || variant?.target_role || 'Software Engineer';
  const topSkills = master.sections.skills.items.slice(0, 5).map((s) => s.name);
  const eduFact = candidate.education_facts[0];
  const expFact = candidate.experience_facts[0];
  const factIds = [
    ...master.sections.skills.items.slice(0, 5).flatMap((s) => s.fact_ids),
    ...(eduFact ? [eduFact.fact_id] : []),
    ...(expFact ? [expFact.fact_id] : []),
  ];
  const parts = [];
  if (candidate.years_experience !== null) {
    parts.push(`${role} candidate with ${candidate.years_experience} year${candidate.years_experience === 1 ? '' : 's'} of verified experience`);
  } else {
    parts.push(`${role} candidate`);
  }
  if (topSkills.length > 0) parts[0] += ` working with ${topSkills.join(', ')}`;
  parts[0] += '.';
  if (eduFact) parts.push(`Education: ${String(eduFact.value).trim()}.`);
  return {
    text: parts.join(' '),
    fact_ids: [...new Set(factIds)],
  };
}

function relevanceScore(text, jobTokens) {
  const lower = String(text ?? '').toLowerCase();
  let hits = 0;
  for (const tok of jobTokens) {
    if (tok && lower.includes(tok)) hits++;
  }
  return hits;
}

const REWRITE_JSON_SCHEMA = Object.freeze({
  type: 'object',
  required: ['summary', 'summary_fact_ids', 'rewritten_bullets'],
  properties: {
    summary: { type: 'string' },
    summary_fact_ids: { type: 'array', items: { type: 'string' } },
    rewritten_bullets: {
      type: 'array',
      items: {
        type: 'object',
        required: ['entry_id', 'original_text', 'text', 'fact_ids'],
        properties: {
          entry_id: { type: 'string' },
          original_text: { type: 'string' },
          text: { type: 'string' },
          fact_ids: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
});

const CRITIQUE_JSON_SCHEMA = Object.freeze({
  type: 'object',
  required: ['clarity_score', 'issues', 'suggestions'],
  properties: {
    clarity_score: { type: 'number' },
    issues: { type: 'array', items: { type: 'string' } },
    suggestions: { type: 'array', items: { type: 'string' } },
  },
});

function createStudioOllamaClient(config = loadStudioConfig()) {
  const ai = config.ai ?? {};
  const policy = loadProviderPolicy();
  resolveActiveProvider('ollama', { policy });
  const model = ai.model || 'ornith-1.5:9b';
  assertModelAllowedOnHardware(model, { policy });
  return createOllamaClient({
    model,
    numCtx: ai.num_ctx ?? DEFAULT_OLLAMA_NUM_CTX,
    timeoutMs: ai.timeout_ms ?? 120_000,
    maxRetries: 2,
    keepAlive: '2m',
  });
}

async function rewriteWithLocalOllama({ doc, candidate, job, config, client, think = false }) {
  const ai = config.ai ?? {};
  const model = ai.model || 'ornith-1.5:9b';
  const ollama = client ?? createStudioOllamaClient(config);
  const guardedJd = guardPosting(String(job?.description ?? ''), 'text').clean.slice(0, 3000);
  const allowedFacts = [
    ...candidate.experience_facts,
    ...candidate.project_facts,
    ...candidate.education_facts,
    ...candidate.skills.map((s) => ({ fact_id: s.fact_id, category: 'skill', value: s.display })),
  ].slice(0, 30).map((f) => ({ fact_id: f.fact_id, category: f.category, value: String(f.value ?? '').slice(0, 220) }));

  const targets = [
    ...(doc.sections.experience.entries ?? []).flatMap((e) => e.bullets.map((b) => ({ entry_id: e.entry_id, text: b.text, fact_ids: b.fact_ids }))),
    ...(doc.sections.projects.entries ?? []).flatMap((e) => e.bullets.map((b) => ({ entry_id: e.entry_id, text: b.text, fact_ids: b.fact_ids }))),
  ].slice(0, 8);

  const system = [
    'You rewrite resume summaries and bullets using ONLY the supplied verified facts.',
    'RULES:',
    '1. NEVER invent numbers, percentages, team sizes, dates, technologies, clients, or production scale.',
    '2. Every rewritten item MUST cite exact fact_id strings from ALLOWED_FACTS.',
    '3. Keep internships labeled as internships and personal projects as personal projects.',
    '4. Avoid generic phrases ("hardworking and passionate", "results-driven", "rockstar", "synergy").',
    '5. Prefer: Action + technical contribution + context + verified impact (qualitative if no metric exists).',
    '6. Output valid JSON matching the schema.',
  ].join('\n');

  const user = [
    `TARGET_ROLE: ${job?.job_title ?? 'Software Engineer'} @ ${job?.company ?? ''}`,
    `ALLOWED_FACTS: ${JSON.stringify(allowedFacts)}`,
    `BULLETS_TO_REFINE: ${JSON.stringify(targets)}`,
    untrustedInput(guardedJd, 'TARGET JOB DESCRIPTION'),
  ].join('\n\n');

  const res = await ollama.chat({
    model,
    numCtx: ai.num_ctx ?? DEFAULT_OLLAMA_NUM_CTX,
    think: Boolean(think),
    temperature: 0.2,
    maxTokens: ai.max_output_tokens ?? 2048,
    format: REWRITE_JSON_SCHEMA,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  });

  const parsed = res.json ?? JSON.parse(res.text);
  return {
    parsed,
    usage: {
      prompt_tokens: res.usage?.promptTokens ?? null,
      completion_tokens: res.usage?.completionTokens ?? null,
      total_tokens: res.usage?.totalTokens ?? null,
      thinking_chars: res.thinkingChars ?? 0,
    },
    model,
  };
}

/**
 * Advisory 2nd-pass AI writing critique (cannot approve factual claims!).
 */
async function critiqueWithLocalOllama({ html, job, config, client }) {
  const ai = config.ai ?? {};
  const model = ai.model || 'ornith-1.5:9b';
  const ollama = client ?? createStudioOllamaClient(config);
  const plain = html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
  const res = await ollama.chat({
    model,
    numCtx: ai.num_ctx ?? DEFAULT_OLLAMA_NUM_CTX,
    think: false,
    temperature: 0,
    maxTokens: 768,
    format: CRITIQUE_JSON_SCHEMA,
    messages: [
      { role: 'system', content: 'Review this draft resume strictly for writing clarity, conciseness, repetition, generic filler, and job alignment. You cannot approve factual accuracy. Return JSON only.' },
      { role: 'user', content: `Role: ${job?.job_title ?? ''}\n\nDraft:\n${plain}` },
    ],
  });
  return {
    advisory_only: true,
    cannot_approve_facts: true,
    critique: res.json ?? JSON.parse(res.text),
    usage: res.usage ?? null,
  };
}

export function buildTailoringDiff({ master, tailored, variant, job, rewrittenBullets = [], excludedSkills = [], missingJobSkills = [] }) {
  const masterOrder = master.section_order ?? [];
  const tailoredOrder = tailored.section_order ?? [];
  const reordered = JSON.stringify(masterOrder) !== JSON.stringify(tailoredOrder);
  return {
    master_profile_version: master.profile_version,
    variant_id: variant.variant_id,
    variant_version: variant.version,
    job_id: job?.job_id ?? null,
    sections_retained: tailoredOrder.filter((s) => {
      const sec = tailored.sections?.[s];
      return Boolean(sec?.text || sec?.items?.length || sec?.entries?.length);
    }),
    sections_reordered: reordered,
    section_order_before: masterOrder,
    section_order_after: tailoredOrder,
    prioritized_skills: (tailored.sections?.skills?.items ?? []).map((s) => ({ name: s.name, fact_ids: s.fact_ids })),
    selected_projects: (tailored.sections?.projects?.entries ?? []).map((p) => ({ title: p.title, fact_ids: p.fact_ids })),
    rewritten_bullets: rewrittenBullets,
    excluded_skills: excludedSkills,
    missing_job_skills_no_evidence: missingJobSkills,
  };
}

function formatDiffMarkdown(diff) {
  return [
    `# Tailoring Explanation & Diff — ${diff.job_id ?? 'General'}`,
    '',
    `- **Variant:** \`${diff.variant_id}\` (v${diff.variant_version})`,
    `- **Master Profile Version:** \`${diff.master_profile_version}\``,
    `- **Sections Reordered:** ${diff.sections_reordered ? 'yes' : 'no'}`,
    `- **Order Before:** ${diff.section_order_before.join(' → ')}`,
    `- **Order After:** ${diff.section_order_after.join(' → ')}`,
    `- **Prioritized Skills:** ${diff.prioritized_skills.map((s) => s.name).join(', ') || 'none'}`,
    `- **Selected Projects:** ${diff.selected_projects.map((p) => p.title).join(', ') || 'none'}`,
    `- **Excluded Skills:** ${diff.excluded_skills.map((s) => `${s.name} (${s.reason})`).join(', ') || 'none'}`,
    `- **Job Skills Missing Candidate Evidence:** ${diff.missing_job_skills_no_evidence.join(', ') || 'none'}`,
    '',
    '## Rewritten Bullets (Before → After)',
    '',
    ...(diff.rewritten_bullets.length
      ? diff.rewritten_bullets.map((b) => `- **${b.accepted ? 'ACCEPTED' : 'REJECTED (kept original)'}** [${b.fact_ids.join(', ')}]\n  - Before: ${b.before}\n  - After: ${b.after}${b.reason ? `\n  - Reason: ${b.reason}` : ''}`)
      : ['- No bullets rewritten (deterministic truthful source wording retained).']),
    '',
  ].join('\n');
}

/**
 * Generate a complete tailored resume package for a target job.
 */
export async function generateTailoredResume({
  kb,
  job,
  matchReport = null,
  variantId = null,
  templateId = null,
  docsDir = DEFAULT_DOCUMENTS_DIR,
  config = loadStudioConfig(DEFAULT_STUDIO_CONFIG_PATH),
  useAi = false,
  think = false,
  withReview = false,
  renderPdf = true,
  client = null,
  pdfRenderer = renderHtmlToPdfBuffer,
} = {}) {
  const { master, candidate } = buildMasterResume(kb, { docsDir, persist: true });
  const chosenVariant = loadVariant(variantId || config.default_variant, docsDir, config);
  const chosenTemplate = templateId || chosenVariant.template_id || config.default_template;
  const maxPages = chosenVariant.max_pages ?? config.default_max_pages ?? 1;

  const jobTokens = new Set([
    ...(job?.required_skills ?? []).map((s) => normalizeSkill(s).key),
    ...(job?.preferred_skills ?? []).map((s) => normalizeSkill(s).key),
    ...String(job?.job_title ?? '').toLowerCase().split(/\W+/).filter((w) => w.length > 2),
  ]);
  const prioritySet = new Set((chosenVariant.priority_skills ?? []).map((s) => normalizeSkill(s).key));

  // Prioritize verified skills matching job first, then variant priority, then remaining
  const scoredSkills = master.sections.skills.items.map((s) => ({
    ...s,
    score: (jobTokens.has(s.key) ? 10 : 0) + (prioritySet.has(s.key) ? 5 : 0),
  })).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const selectedSkills = scoredSkills.slice(0, 16);
  const excludedSkills = scoredSkills.slice(16).map((s) => ({ name: s.name, reason: 'lower_job_relevance_cap' }));

  const missingJobSkills = (job?.required_skills ?? []).filter(
    (rs) => !selectedSkills.some((cs) => cs.key === normalizeSkill(rs).key),
  );

  // Select & prioritize experiences & projects (never move projects into experience!)
  const prioritizeEntries = (entries, selectedIds = []) => {
    const pickSet = new Set(selectedIds);
    const filtered = pickSet.size > 0 ? entries.filter((e) => pickSet.has(e.entry_id)) : entries;
    return filtered
      .map((e) => ({ ...e, _rel: relevanceScore(JSON.stringify(e.bullets), jobTokens) }))
      .sort((a, b) => b._rel - a._rel)
      .map(({ _rel, ...rest }) => rest);
  };

  const selectedExperience = prioritizeEntries(master.sections.experience.entries, chosenVariant.selected_experience_ids);
  const selectedProjects = prioritizeEntries(master.sections.projects.entries, chosenVariant.selected_project_ids).slice(0, 4);

  const summary = buildDeterministicSummary(master, candidate, job, chosenVariant);

  const doc = {
    schema_version: 1,
    kind: 'tailored_resume',
    doc_id: makeDocId('res', `${job?.job_id ?? 'general'}|${chosenVariant.variant_id}|${candidate.profile_version}`),
    job_id: job?.job_id ?? null,
    target_company: job?.company ?? null,
    target_title: job?.job_title ?? chosenVariant.target_role,
    profile_version: candidate.profile_version,
    variant_id: chosenVariant.variant_id,
    variant_version: chosenVariant.version,
    template_id: chosenTemplate,
    template_version: config.templates?.[chosenTemplate]?.version ?? '1.0.0',
    prompt_version: config.prompt_version,
    scoring_version: matchReport?.scoring_version ?? null,
    header: {
      ...master.header,
      headline: master.header.headline || job?.job_title || chosenVariant.target_role,
    },
    section_order: chosenVariant.section_order ?? master.section_order,
    sections: {
      summary,
      skills: { items: selectedSkills.map(({ score, ...rest }) => rest) },
      experience: { entries: selectedExperience },
      projects: { entries: selectedProjects },
      education: master.sections.education,
      open_source: master.sections.open_source,
      certifications: master.sections.certifications,
      achievements: master.sections.achievements,
    },
    generated_at: new Date().toISOString(),
  };

  // Optional local Ollama bullet rewriting & advisory critique (unload guaranteed in finally!)
  const rewrittenBullets = [];
  let aiMeta = null;
  let aiError = null;
  let aiCritique = null;
  if (useAi && candidate.verified_count > 0) {
    const sharedClient = client ?? createStudioOllamaClient(config);
    try {
      const rw = await rewriteWithLocalOllama({ doc, candidate, job, config, client: sharedClient, think });
      aiMeta = { model: rw.model, usage: rw.usage };

      // Verify AI summary — reject silently back to truthful deterministic summary on error
      if (rw.parsed?.summary && Array.isArray(rw.parsed.summary_fact_ids)) {
        const sv = verifyResumeDocument(
          { ...doc, sections: { summary: { text: rw.parsed.summary, fact_ids: rw.parsed.summary_fact_ids }, skills: { items: [] } } },
          candidate,
          { job, forbiddenPhrases: config.forbidden_generic_phrases },
        );
        if (sv.passed) {
          doc.sections.summary = { text: rw.parsed.summary, fact_ids: sv.accepted_fact_ids };
        } else {
          rewrittenBullets.push({ accepted: false, before: summary.text, after: rw.parsed.summary, fact_ids: rw.parsed.summary_fact_ids, reason: sv.errors.map((e) => e.code).join(', ') });
        }
      }

      // Verify each AI rewritten bullet independently
      for (const b of rw.parsed?.rewritten_bullets ?? []) {
        const targetEntry = [...doc.sections.experience.entries, ...doc.sections.projects.entries].find((e) => e.entry_id === b.entry_id);
        if (!targetEntry) continue;
        const origBullet = targetEntry.bullets[0];
        if (!origBullet) continue;
        const expectedCtx = doc.sections.experience.entries.includes(targetEntry) ? 'experience' : 'projects';
        const testDoc = {
          sections: {
            [expectedCtx]: { entries: [{ ...targetEntry, fact_ids: b.fact_ids, bullets: [{ text: b.text, fact_ids: b.fact_ids }] }] },
          },
        };
        const bv = verifyResumeDocument(testDoc, candidate, { job, forbiddenPhrases: config.forbidden_generic_phrases });
        if (bv.passed) {
          rewrittenBullets.push({ accepted: true, before: origBullet.text, after: b.text, fact_ids: bv.accepted_fact_ids, reason: null });
          targetEntry.bullets[0] = { text: b.text, fact_ids: bv.accepted_fact_ids };
        } else {
          rewrittenBullets.push({ accepted: false, before: origBullet.text, after: b.text, fact_ids: b.fact_ids ?? [], reason: bv.errors.map((e) => e.code).join(', ') });
        }
      }

      if (withReview) {
        const draftHtml = renderResumeHtml(doc, { templateId: chosenTemplate, pageFormat: config.default_page_format });
        aiCritique = await critiqueWithLocalOllama({ html: draftHtml, job, config, client: sharedClient });
      }
    } catch (err) {
      aiError = String(err?.message || err).slice(0, 400);
    } finally {
      if (config.ai?.unload_after_use !== false && typeof sharedClient.unloadModel === 'function') {
        await sharedClient.unloadModel(config.ai?.model || 'ornith-1.5:9b').catch(() => {});
      }
    }
  }

  // Deterministic factual verification gate (mandatory!)
  const verification = verifyResumeDocument(doc, candidate, {
    job,
    forbiddenPhrases: config.forbidden_generic_phrases,
  });
  doc.status = verification.status;

  // Render HTML + optional local PDF
  const html = renderResumeHtml(doc, {
    templateId: chosenTemplate,
    pageFormat: config.default_page_format,
  });
  let pdfBuffer = null;
  let pdfError = null;
  if (renderPdf) {
    try {
      pdfBuffer = await pdfRenderer(html, { pageFormat: config.default_page_format });
    } catch (err) {
      pdfError = String(err?.message || err).slice(0, 300);
    }
  }

  const qualityReport = await analyzeResumeQuality({
    html,
    pdfBytes: pdfBuffer,
    job,
    verification,
    maxPages,
  });

  const diffReport = buildTailoringDiff({
    master,
    tailored: doc,
    variant: chosenVariant,
    job,
    rewrittenBullets,
    excludedSkills,
    missingJobSkills,
  });
  const diffMd = formatDiffMarkdown(diffReport);

  const evidenceManifest = {
    doc_id: doc.doc_id,
    profile_version: candidate.profile_version,
    accepted_fact_ids: verification.accepted_fact_ids,
    excluded_candidate_fact_counts: candidate.excluded_counts,
    sources: [...new Set(verification.accepted_fact_ids.map((id) => candidate.verified_fact_map.get(id)?.source_document).filter(Boolean))],
  };

  const reviewMd = [
    `# Resume QA & Review Report — ${doc.doc_id}`,
    '',
    `- **Status:** \`${verification.status}\``,
    `- **Template:** \`${chosenTemplate}\` (v${doc.template_version})`,
    `- **Variant:** \`${chosenVariant.variant_id}\` (v${chosenVariant.version})`,
    `- **Quality Overall Score:** ${qualityReport.overall_score} / 100`,
    `- **ATS Score:** ${qualityReport.dimensions.ats_compatibility.score} / 100 (${qualityReport.dimensions.ats_compatibility.grade})`,
    `- **PDF Pages:** ${qualityReport.dimensions.document_quality.page_count ?? 'not rendered'}`,
    `- **Factual Errors:** ${verification.error_count} | **Warnings:** ${verification.warning_count}`,
    `- **AI Used:** ${aiMeta ? `yes (${aiMeta.model})` : 'no'}${aiError ? ` (error: ${aiError})` : ''}`,
    pdfError ? `- **PDF Error:** ${pdfError}` : '',
    '',
    `> ${qualityReport.disclaimer}`,
    '',
    ...(verification.errors.length ? ['## Errors (Must Review)', ...verification.errors.map((e) => `- \`${e.code}\`: ${e.message}`), ''] : []),
    ...(verification.warnings.length ? ['## Warnings', ...verification.warnings.map((w) => `- \`${w.code}\`: ${w.message}`), ''] : []),
    ...(aiCritique ? ['## Advisory AI Writing Critique (Cannot Approve Facts)', `Clarity: ${aiCritique.critique?.clarity_score}`, ...(aiCritique.critique?.suggestions ?? []).map((s) => `- ${s}`), ''] : []),
  ].filter((l) => l !== null).join('\n');

  const files = {
    'resume.json': doc,
    'resume.html': html,
    'qa-report.json': { verification, ai_meta: aiMeta, ai_error: aiError, ai_critique: aiCritique, pdf_error: pdfError },
    'ats-report.json': qualityReport,
    'diff-report.json': diffReport,
    'diff-report.md': diffMd,
    'evidence-manifest.json': evidenceManifest,
    'review.md': reviewMd,
    ...(pdfBuffer ? { 'resume.pdf': pdfBuffer } : {}),
  };

  const saved = saveGeneratedBundle(doc.doc_id, {
    kind: 'resume',
    document: doc,
    metadata: { job_id: doc.job_id, variant_id: doc.variant_id, template_id: doc.template_id, profile_version: doc.profile_version },
    verification,
    files,
  }, docsDir);

  return {
    doc_id: doc.doc_id,
    version: saved.version,
    status: doc.status,
    document: doc,
    verification,
    quality_report: qualityReport,
    diff_report: diffReport,
    evidence_manifest: evidenceManifest,
    ai_meta: aiMeta,
    ai_error: aiError,
    pdf_rendered: Boolean(pdfBuffer),
    pdf_error: pdfError,
    files: saved.files,
    doc_dir: saved.doc_dir,
  };
}

/**
 * Generate a concise, evidence-grounded Cover Letter (deterministic + optional Ornith 9B).
 */
export async function generateCoverLetter({
  kb,
  job,
  docsDir = DEFAULT_DOCUMENTS_DIR,
  config = loadStudioConfig(DEFAULT_STUDIO_CONFIG_PATH),
  resumeText = '',
  useAi = false,
  renderPdf = true,
  client = null,
  pdfRenderer = renderHtmlToPdfBuffer,
} = {}) {
  const { master, candidate } = buildMasterResume(kb, { docsDir, persist: false });
  const exp = candidate.experience_facts[0];
  const proj = candidate.project_facts[0];
  const skillNames = master.sections.skills.items.slice(0, 4).map((s) => s.name);
  const skillIds = master.sections.skills.items.slice(0, 4).flatMap((s) => s.fact_ids);

  const paragraphs = [
    {
      text: `I am writing to apply for the ${job?.job_title ?? 'engineering'} role at ${job?.company ?? 'your organization'}. My verified background focuses on ${skillNames.join(', ') || 'software engineering'}.`,
      fact_ids: skillIds.length ? skillIds : (exp ? [exp.fact_id] : []),
      boilerplate: skillIds.length === 0 && !exp,
    },
  ];
  if (exp) {
    paragraphs.push({
      text: `In my experience (${String(exp.value).trim()}), I contributed directly to technical deliverables relevant to this position.`,
      fact_ids: [exp.fact_id],
    });
  }
  if (proj) {
    paragraphs.push({
      text: `Additionally, I developed the following project: ${String(proj.value).trim()}.`,
      fact_ids: [proj.fact_id],
    });
  }
  paragraphs.push({
    text: `I would welcome the opportunity to discuss how my verified skills and experience align with the ${job?.job_title ?? 'role'} requirements.`,
    fact_ids: [],
    boilerplate: true,
  });

  const letter = {
    schema_version: 1,
    kind: 'cover_letter',
    doc_id: makeDocId('cl', `${job?.job_id ?? 'general'}|${candidate.profile_version}`),
    job_id: job?.job_id ?? null,
    company: job?.company ?? '',
    job_title: job?.job_title ?? '',
    date: new Date().toISOString().slice(0, 10),
    header: master.header,
    salutation: 'Dear Hiring Team,',
    paragraphs,
    closing: 'Sincerely,',
    profile_version: candidate.profile_version,
    prompt_version: config.prompt_version,
    generated_at: new Date().toISOString(),
  };

  let aiMeta = null;
  let aiError = null;
  if (useAi && candidate.verified_count > 0) {
    const sharedClient = client ?? createStudioOllamaClient(config);
    try {
      const schema = {
        type: 'object',
        required: ['paragraphs'],
        properties: {
          paragraphs: {
            type: 'array',
            items: {
              type: 'object',
              required: ['text', 'fact_ids'],
              properties: { text: { type: 'string' }, fact_ids: { type: 'array', items: { type: 'string' } } },
            },
          },
        },
      };
      const facts = candidate.verified_facts.slice(0, 20).map((f) => ({ fact_id: f.fact_id, category: f.category, value: String(f.value ?? '').slice(0, 180) }));
      const res = await sharedClient.chat({
        model: config.ai?.model || 'ornith-1.5:9b',
        numCtx: config.ai?.num_ctx ?? DEFAULT_OLLAMA_NUM_CTX,
        think: false,
        temperature: 0.2,
        maxTokens: 1024,
        format: schema,
        messages: [
          { role: 'system', content: 'Write a concise 3-paragraph cover letter using ONLY VERIFIED_FACTS. Cite exact fact_ids per paragraph. Never invent company culture claims, products, metrics, or skills. Avoid generic filler. Output JSON only.' },
          { role: 'user', content: `Role: ${job?.job_title} @ ${job?.company}\nVERIFIED_FACTS: ${JSON.stringify(facts)}` },
        ],
      });
      aiMeta = { model: config.ai?.model || 'ornith-1.5:9b', usage: res.usage ?? null };
      const parsed = res.json ?? JSON.parse(res.text);
      if (Array.isArray(parsed?.paragraphs) && parsed.paragraphs.length > 0) {
        const candidateLetter = { ...letter, paragraphs: parsed.paragraphs };
        const check = verifyCoverLetterDocument(candidateLetter, candidate, { job, resumeText, forbiddenPhrases: config.forbidden_generic_phrases });
        if (check.passed) letter.paragraphs = parsed.paragraphs;
        else aiError = `AI cover letter rejected by verifier (${check.errors.map((e) => e.code).join(', ')}); retained truthful deterministic draft.`;
      }
    } catch (err) {
      aiError = String(err?.message || err).slice(0, 300);
    } finally {
      if (config.ai?.unload_after_use !== false && typeof sharedClient.unloadModel === 'function') {
        await sharedClient.unloadModel(config.ai?.model || 'ornith-1.5:9b').catch(() => {});
      }
    }
  }

  const verification = verifyCoverLetterDocument(letter, candidate, {
    job,
    resumeText,
    forbiddenPhrases: config.forbidden_generic_phrases,
  });
  letter.status = verification.status;

  const html = renderCoverLetterHtml(letter, { pageFormat: config.default_page_format });
  let pdfBuffer = null;
  let pdfError = null;
  if (renderPdf) {
    try {
      pdfBuffer = await pdfRenderer(html, { pageFormat: config.default_page_format });
    } catch (err) {
      pdfError = String(err?.message || err).slice(0, 300);
    }
  }

  const saved = saveGeneratedBundle(letter.doc_id, {
    kind: 'cover-letter',
    document: letter,
    metadata: { job_id: letter.job_id, profile_version: candidate.profile_version },
    verification,
    files: {
      'cover-letter.json': letter,
      'cover-letter.html': html,
      'cover-letter-qa.json': { verification, ai_meta: aiMeta, ai_error: aiError, pdf_error: pdfError },
      ...(pdfBuffer ? { 'cover-letter.pdf': pdfBuffer } : {}),
    },
  }, docsDir);

  return {
    doc_id: letter.doc_id,
    version: saved.version,
    status: letter.status,
    document: letter,
    verification,
    ai_meta: aiMeta,
    ai_error: aiError,
    pdf_rendered: Boolean(pdfBuffer),
    pdf_error: pdfError,
    files: saved.files,
    doc_dir: saved.doc_dir,
  };
}

/**
 * Build a complete job-specific local Application Document Pack.
 */
export async function createApplicationPack({
  kb,
  job,
  matchReport = null,
  variantId = null,
  templateId = null,
  docsDir = DEFAULT_DOCUMENTS_DIR,
  config = loadStudioConfig(DEFAULT_STUDIO_CONFIG_PATH),
  useAi = false,
  think = false,
  withReview = false,
  renderPdf = true,
  client = null,
  pdfRenderer = renderHtmlToPdfBuffer,
} = {}) {
  const resume = await generateTailoredResume({
    kb, job, matchReport, variantId, templateId, docsDir, config, useAi, think, withReview, renderPdf, client, pdfRenderer,
  });
  const resumePlain = `${resume.document.sections.summary?.text ?? ''} ${(resume.document.sections.experience?.entries ?? []).flatMap((e) => e.bullets.map((b) => b.text)).join(' ')}`;
  const cover = await generateCoverLetter({
    kb, job, docsDir, config, resumeText: resumePlain, useAi, renderPdf, client, pdfRenderer,
  });

  const packageId = makeDocId('pkg', `${job?.job_id ?? 'general'}|${resume.doc_id}|${cover.doc_id}`);
  const manifest = {
    schema_version: 1,
    package_id: packageId,
    job_id: job?.job_id ?? null,
    job_url: job?.job_url ?? null,
    company: job?.company ?? null,
    job_title: job?.job_title ?? null,
    profile_version: resume.document.profile_version,
    scoring_version: matchReport?.scoring_version ?? null,
    template_id: resume.document.template_id,
    template_version: resume.document.template_version,
    prompt_version: config.prompt_version,
    resume_doc_id: resume.doc_id,
    resume_status: resume.status,
    cover_letter_doc_id: cover.doc_id,
    cover_letter_status: cover.status,
    overall_status: resume.status === 'verified' && cover.status === 'verified' ? 'ready_for_human_review' : 'needs_review',
    created_at: new Date().toISOString(),
    export_formats: {
      pdf: resume.pdf_rendered && cover.pdf_rendered,
      html: true,
      json: true,
      markdown: true,
      docx: false,
    },
  };

  const pkgFiles = {
    'resume.json': resume.document,
    'resume.html': renderResumeHtml(resume.document, { templateId: resume.document.template_id, pageFormat: config.default_page_format }),
    'cover-letter.json': cover.document,
    'cover-letter.html': renderCoverLetterHtml(cover.document, { pageFormat: config.default_page_format }),
    'qa-report.json': { resume: resume.verification, cover_letter: cover.verification },
    'ats-report.json': resume.quality_report,
    'evidence-manifest.json': resume.evidence_manifest,
    'tailoring-explanation.md': formatDiffMarkdown(resume.diff_report),
    'tailoring-explanation.json': resume.diff_report,
  };
  const saved = saveApplicationPackage(packageId, manifest, pkgFiles, docsDir);

  // Copy PDFs into pack if rendered
  if (resume.files['resume.pdf']) {
    const { copyFileSync } = await import('node:fs');
    copyFileSync(resume.files['resume.pdf'], join(saved.package_dir, 'resume.pdf'));
  }
  if (cover.files['cover-letter.pdf']) {
    const { copyFileSync } = await import('node:fs');
    copyFileSync(cover.files['cover-letter.pdf'], join(saved.package_dir, 'cover-letter.pdf'));
  }

  return { package_id: packageId, package_dir: saved.package_dir, manifest, resume, cover };
}

/**
 * Re-verify an existing generated document against the current verified KB.
 */
export function verifyExistingDocument(docId, kind, kb, { docsDir = DEFAULT_DOCUMENTS_DIR, job = null } = {}) {
  const loaded = loadGeneratedDocument(docId, kind, docsDir);
  const candidate = projectVerifiedCandidate(kb, { minVerifiedFacts: 1 });
  return kind === 'cover-letter'
    ? verifyCoverLetterDocument(loaded.document, candidate, { job })
    : verifyResumeDocument(loaded.document, candidate, { job });
}
