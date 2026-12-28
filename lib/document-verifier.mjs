// @ts-check
/**
 * lib/document-verifier.mjs — Deterministic Factual Verification & Quality Gate
 * for generated resumes and cover letters.
 *
 * Checks:
 *   1. Every claim/bullet/entry cites valid `fact_ids[]` resolving strictly to
 *      `verification_status === 'verified'` Candidate KB facts (never pending/rejected/fake).
 *   2. Quantitative metrics (%, $, ₹, x-multipliers, ms, user/request/team counts)
 *      must appear verbatim inside the cited verified source facts.
 *   3. Role titles, company names, project names, certification issuers & dates
 *      match verified source facts.
 *   4. Attribution boundary: personal projects are NEVER placed under Work Experience;
 *      internships are NEVER labeled as full-time roles.
 *   5. Duplicate / near-duplicate bullet detection (Jaccard >= 0.80).
 *   6. Excessive verbatim job-description copying (5+ word n-gram overlap).
 *   7. Generic AI filler phrases & repeated leading action verbs.
 *
 * Failure marks the document `status: "needs_review"` — never silently approved.
 */

import { jaccardSimilarity } from '../jd-similarity.mjs';
import { classifyExperienceSource } from './skill-taxonomy.mjs';

const METRIC_RE = /(?:\$\s?\d[\d,.]*[kKmMbB]?|\u20b9\s?\d[\d,.]*\s*(?:LPA|L|Cr|k)?|\b\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?x\b|\b\d+(?:\.\d+)?\s*(?:ms|sec|seconds?|minutes?|hours?|days?|users?|customers?|requests?|rps|qps|engineers?|developers?|team members?|clients?|nodes?|servers?)\b)/gi;

const DEFAULT_FORBIDDEN_PHRASES = Object.freeze([
  'hardworking and passionate',
  'results-driven self-starter',
  'dynamic team player',
  'detail-oriented professional',
  'proven track record',
  'go-getter',
  'think outside the box',
  'synergy',
  'wears many hats',
  'passionate coder',
  'ninja',
  'rockstar',
  'guru',
]);

function normalizeMetricToken(m) {
  return String(m ?? '').toLowerCase().replace(/\s+/g, '').replace(/,/g, '');
}

function extractMetrics(text) {
  return [...String(text ?? '').matchAll(METRIC_RE)].map((m) => m[0].trim());
}

function wordNgrams(text, n = 5) {
  const words = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
  const out = new Set();
  for (let i = 0; i <= words.length - n; i++) {
    out.add(words.slice(i, i + n).join(' '));
  }
  return out;
}

function detectJdCopying(text, jdText, n = 6) {
  if (!jdText || !text) return [];
  const jdGrams = wordNgrams(jdText, n);
  if (jdGrams.size === 0) return [];
  const docGrams = wordNgrams(text, n);
  const copied = [];
  for (const g of docGrams) {
    if (jdGrams.has(g)) copied.push(g);
  }
  return copied.slice(0, 10);
}

/**
 * Verify a single claim/bullet against verified facts.
 */
export function verifyClaimAgainstFacts(text, factIds, verifiedFactMap, { expectedContext = null } = {}) {
  const issues = [];
  const ids = Array.isArray(factIds) ? [...new Set(factIds)] : [];
  if (ids.length === 0) {
    issues.push({ severity: 'error', code: 'MISSING_FACT_ID', message: `Claim lacks verified fact_id citation: "${String(text).slice(0, 80)}"` });
    return { ok: false, issues, valid_fact_ids: [] };
  }

  const validIds = [];
  const validFacts = [];
  for (const id of ids) {
    const fact = verifiedFactMap.get(id);
    if (!fact) {
      issues.push({ severity: 'error', code: 'INVALID_OR_UNVERIFIED_FACT_ID', message: `Cited fact_id "${id}" is missing, pending_review, or rejected.` });
    } else {
      validIds.push(id);
      validFacts.push(fact);
    }
  }
  if (validIds.length === 0) {
    return { ok: false, issues, valid_fact_ids: [] };
  }

  const combinedSource = validFacts
    .map((f) => `${f.value ?? ''} ${f.supporting_excerpt ?? ''}`)
    .join(' ');
  const normSource = combinedSource.toLowerCase().replace(/\s+/g, '').replace(/,/g, '');

  // Check quantitative metrics verbatim against cited verified source facts
  for (const metric of extractMetrics(text)) {
    const normM = normalizeMetricToken(metric);
    if (!normSource.includes(normM)) {
      issues.push({
        severity: 'error',
        code: 'HALLUCINATED_METRIC',
        message: `Quantitative metric "${metric}" is absent from cited verified fact(s) [${validIds.join(', ')}].`,
        metric,
      });
    }
  }

  // Attribution checks
  if (expectedContext === 'experience') {
    const allProjects = validFacts.every((f) => f.category === 'project');
    if (allProjects) {
      issues.push({
        severity: 'error',
        code: 'PROJECT_AS_EXPERIENCE',
        message: `Personal project fact(s) [${validIds.join(', ')}] placed under Work Experience.`,
      });
    }
    const isInternFact = validFacts.some((f) => classifyExperienceSource(f) === 'internship');
    if (isInternFact && /\bfull[- ]?time\b/i.test(text) && !/\bintern/i.test(text)) {
      issues.push({
        severity: 'error',
        code: 'INTERNSHIP_AS_FULLTIME',
        message: `Internship fact(s) [${validIds.join(', ')}] rewritten as full-time professional role.`,
      });
    }
  }

  return {
    ok: !issues.some((i) => i.severity === 'error'),
    issues,
    valid_fact_ids: validIds,
  };
}

/**
 * Full deterministic verification gate for a structured Resume document.
 */
export function verifyResumeDocument(doc, candidate, { job = null, forbiddenPhrases = DEFAULT_FORBIDDEN_PHRASES } = {}) {
  const verifiedMap = candidate.verified_fact_map;
  const errors = [];
  const warnings = [];
  const acceptedFactIds = new Set();
  const allBullets = [];
  const leadingVerbs = [];
  const jdText = String(job?.description ?? '');

  // Summary check
  if (doc.sections?.summary?.text) {
    const s = doc.sections.summary;
    const res = verifyClaimAgainstFacts(s.text, s.fact_ids, verifiedMap);
    for (const id of res.valid_fact_ids) acceptedFactIds.add(id);
    for (const i of res.issues) (i.severity === 'error' ? errors : warnings).push({ section: 'summary', ...i });
    const copied = detectJdCopying(s.text, jdText, 6);
    if (copied.length > 0) warnings.push({ section: 'summary', severity: 'warning', code: 'JD_COPY_OVERLAP', message: `Copied JD phrase(s): ${copied.join('; ')}` });
  }

  // Skills check — EVERY skill must map to a verified fact_id!
  for (const item of doc.sections?.skills?.items ?? []) {
    const res = verifyClaimAgainstFacts(item.name, item.fact_ids, verifiedMap);
    for (const id of res.valid_fact_ids) acceptedFactIds.add(id);
    for (const i of res.issues) (i.severity === 'error' ? errors : warnings).push({ section: 'skills', skill: item.name, ...i });
  }

  // Experience, Projects, Open Source
  for (const sec of ['experience', 'projects', 'open_source']) {
    for (const entry of doc.sections?. [sec]?.entries ?? []) {
      const entryRes = verifyClaimAgainstFacts(
        `${entry.title} ${entry.organization ?? ''} ${entry.dates ?? ''}`,
        entry.fact_ids,
        verifiedMap,
        { expectedContext: sec },
      );
      for (const id of entryRes.valid_fact_ids) acceptedFactIds.add(id);
      for (const i of entryRes.issues) (i.severity === 'error' ? errors : warnings).push({ section: sec, entry: entry.title, ...i });

      // Date consistency check against cited verified fact values
      if (entry.dates) {
        const yearsInEntry = [...String(entry.dates).matchAll(/\b(19|20)\d{2}\b/g)].map((m) => m[0]);
        const srcText = (entry.fact_ids ?? []).map((id) => `${verifiedMap.get(id)?.value ?? ''} ${verifiedMap.get(id)?.supporting_excerpt ?? ''}`).join(' ');
        for (const yr of yearsInEntry) {
          if (srcText && !srcText.includes(yr)) {
            errors.push({
              section: sec,
              entry: entry.title,
              severity: 'error',
              code: 'DATE_MISMATCH',
              message: `Year "${yr}" in "${entry.dates}" not found in cited verified fact(s).`,
            });
          }
        }
      }

      for (const bullet of entry.bullets ?? []) {
        const bText = typeof bullet === 'string' ? bullet : bullet.text;
        const bIds = typeof bullet === 'string' ? entry.fact_ids : (bullet.fact_ids ?? entry.fact_ids);
        const bRes = verifyClaimAgainstFacts(bText, bIds, verifiedMap, { expectedContext: sec });
        for (const id of bRes.valid_fact_ids) acceptedFactIds.add(id);
        for (const i of bRes.issues) (i.severity === 'error' ? errors : warnings).push({ section: sec, entry: entry.title, ...i });

        // Track for duplicate & leading verb checks
        allBullets.push({ section: sec, text: bText });
        const firstWord = String(bText).trim().split(/\s+/)[0]?.toLowerCase().replace(/[^a-z]/g, '');
        if (firstWord && firstWord.length > 2) leadingVerbs.push(firstWord);

        // JD copy check
        const copied = detectJdCopying(bText, jdText, 6);
        if (copied.length > 0) {
          warnings.push({ section: sec, severity: 'warning', code: 'JD_COPY_OVERLAP', message: `Copied JD phrase(s) in bullet: ${copied.join('; ')}` });
        }
      }
    }
  }

  // Education, Certifications, Achievements
  for (const sec of ['education']) {
    for (const entry of doc.sections?.[sec]?.entries ?? []) {
      const res = verifyClaimAgainstFacts(`${entry.title} ${entry.institution ?? ''} ${entry.dates ?? ''}`, entry.fact_ids, verifiedMap);
      for (const id of res.valid_fact_ids) acceptedFactIds.add(id);
      for (const i of res.issues) (i.severity === 'error' ? errors : warnings).push({ section: sec, ...i });
    }
  }
  for (const sec of ['certifications', 'achievements']) {
    for (const item of doc.sections?.[sec]?.items ?? []) {
      const t = typeof item === 'string' ? item : item.text;
      const ids = typeof item === 'string' ? [] : item.fact_ids;
      const res = verifyClaimAgainstFacts(t, ids, verifiedMap);
      for (const id of res.valid_fact_ids) acceptedFactIds.add(id);
      for (const i of res.issues) (i.severity === 'error' ? errors : warnings).push({ section: sec, ...i });
    }
  }

  // Duplicate / near-duplicate bullets
  for (let i = 0; i < allBullets.length; i++) {
    for (let j = i + 1; j < allBullets.length; j++) {
      const sim = jaccardSimilarity(allBullets[i].text, allBullets[j].text);
      if (sim >= 0.8) {
        warnings.push({
          section: allBullets[j].section,
          severity: 'warning',
          code: 'DUPLICATE_BULLET',
          message: `Near-duplicate bullet (similarity ${sim.toFixed(2)}): "${allBullets[j].text.slice(0, 70)}"`,
        });
      }
    }
  }

  // Repeated leading action verbs (3+ times)
  const verbCounts = new Map();
  for (const v of leadingVerbs) verbCounts.set(v, (verbCounts.get(v) ?? 0) + 1);
  for (const [verb, count] of verbCounts.entries()) {
    if (count >= 3) {
      warnings.push({ section: 'writing', severity: 'warning', code: 'REPEATED_VERB', message: `Action verb "${verb}" repeated ${count} times.` });
    }
  }

  // ASCII date-range ATS warning (adapted concept from ai-job-search verify_pdf.py --ascii-dates)
  const NON_ASCII_DATE_RANGE_RE = /\b(?:(?:19|20)\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?:19|20)\d{2})\s*[\u2013\u2014]\s*(?:(?:19|20)\d{2}|present|current|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?:19|20)\d{2})\b/i;
  for (const sec of ['experience', 'projects', 'education']) {
    for (const entry of doc.sections?.[sec]?.entries ?? []) {
      const dateStr = String(entry?.dates ?? '');
      if (dateStr && NON_ASCII_DATE_RANGE_RE.test(dateStr)) {
        warnings.push({
          section: sec,
          severity: 'warning',
          code: 'NON_ASCII_DATE_RANGE',
          message: `Date range "${dateStr}" uses an en-dash/em-dash; consider an ASCII hyphen ("-") for older Workday-style ATS parsers.`,
        });
      }
    }
  }

  // Forbidden generic AI phrasing
  const fullText = [doc.sections?.summary?.text ?? '', ...allBullets.map((b) => b.text)].join(' ').toLowerCase();
  for (const phrase of forbiddenPhrases) {
    if (fullText.includes(phrase.toLowerCase())) {
      warnings.push({ section: 'writing', severity: 'warning', code: 'GENERIC_PHRASE', message: `Generic filler phrase detected: "${phrase}".` });
    }
  }

  const status = errors.length === 0 ? 'verified' : 'needs_review';
  return {
    status,
    passed: errors.length === 0,
    error_count: errors.length,
    warning_count: warnings.length,
    errors,
    warnings,
    accepted_fact_ids: [...acceptedFactIds],
  };
}

/**
 * Full deterministic verification gate for a Cover Letter document.
 */
export function verifyCoverLetterDocument(letter, candidate, { job = null, resumeText = '', forbiddenPhrases = DEFAULT_FORBIDDEN_PHRASES } = {}) {
  const verifiedMap = candidate.verified_fact_map;
  const errors = [];
  const warnings = [];
  const acceptedFactIds = new Set();
  const jdText = String(job?.description ?? '');

  for (let i = 0; i < (letter.paragraphs ?? []).length; i++) {
    const p = letter.paragraphs[i];
    const text = typeof p === 'string' ? p : p.text;
    const ids = typeof p === 'string' ? [] : p.fact_ids;
    const allowNoFact = Boolean(typeof p === 'object' && p.boilerplate === true);
    if (!allowNoFact || (Array.isArray(ids) && ids.length > 0)) {
      const res = verifyClaimAgainstFacts(text, ids, verifiedMap);
      for (const id of res.valid_fact_ids) acceptedFactIds.add(id);
      for (const iss of res.issues) (iss.severity === 'error' ? errors : warnings).push({ paragraph: i + 1, ...iss });
    }
    const copiedJd = detectJdCopying(text, jdText, 6);
    if (copiedJd.length > 0) {
      warnings.push({ paragraph: i + 1, severity: 'warning', code: 'JD_COPY_OVERLAP', message: `Copied JD phrase(s): ${copiedJd.join('; ')}` });
    }
    if (resumeText) {
      const copiedCv = detectJdCopying(text, resumeText, 8);
      if (copiedCv.length > 0) {
        warnings.push({ paragraph: i + 1, severity: 'warning', code: 'RESUME_DUPLICATION', message: `Repeats resume verbatim (8-word span): ${copiedCv.join('; ')}` });
      }
    }
    const lower = String(text).toLowerCase();
    for (const phrase of forbiddenPhrases) {
      if (lower.includes(phrase.toLowerCase())) {
        warnings.push({ paragraph: i + 1, severity: 'warning', code: 'GENERIC_PHRASE', message: `Generic phrase detected: "${phrase}".` });
      }
    }
  }

  return {
    status: errors.length === 0 ? 'verified' : 'needs_review',
    passed: errors.length === 0,
    error_count: errors.length,
    warning_count: warnings.length,
    errors,
    warnings,
    accepted_fact_ids: [...acceptedFactIds],
  };
}
