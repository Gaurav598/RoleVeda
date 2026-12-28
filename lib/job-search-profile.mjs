// @ts-check
/**
 * lib/job-search-profile.mjs — Configurable job search profile merged strictly
 * with USER-VERIFIED preference facts from Phase 2's Knowledge Base.
 *
 * Security invariants:
 *   - NEVER reads pending_review, rejected, or needs_update candidate facts.
 *   - NEVER copies candidate name, email, phone, or CV text into search queries.
 *   - Manual overrides in data/jobs/state/search-profile.yml win over KB values.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadYaml } from './yaml-document.mjs';
import { loadKnowledgeBase, DEFAULT_KB_DIR, kbFilePath } from './candidate-kb.mjs';
import { foldForKey, WORK_MODES } from './job-schema.mjs';
import { EMPLOYMENT_TYPES } from '../providers/_employment-type.mjs';

export const DEFAULT_SEARCH_PROFILE_EXAMPLE = 'config/job-search-profile.example.yml';
export const LOCAL_SEARCH_PROFILE_FILE = 'search-profile.yml';

/**
 * Extract ONLY verified preference facts from a Phase 2 Knowledge Base object.
 * Pending, rejected, and needs_update facts are strictly ignored.
 */
export function verifiedPreferencesFromKb(kb) {
  const out = {
    preferred_titles: [],
    preferred_cities: [],
    preferred_countries: [],
    work_modes: [],
    employment_types: [],
    preferred_tech_stack: [],
    salary_min: null,
    salary_currency: null,
  };
  if (!kb || !Array.isArray(kb.facts)) return out;

  for (const fact of kb.facts) {
    if (!fact || fact.verification_status !== 'verified') continue;
    const val = String(fact.value ?? '').trim();
    if (!val) continue;
    const fieldKey = String(fact.field_key ?? '').toLowerCase();

    if (fact.category === 'preference') {
      if (/role|title/.test(fieldKey)) out.preferred_titles.push(val);
      else if (/location|city/.test(fieldKey)) out.preferred_cities.push(val);
      else if (/country/.test(fieldKey)) out.preferred_countries.push(val);
      else if (/mode|remote|hybrid|onsite/.test(fieldKey)) {
        const norm = val.toLowerCase();
        if (WORK_MODES.includes(/** @type {any} */ (norm))) out.work_modes.push(norm);
      } else if (/employment|type|internship|full/.test(fieldKey)) {
        const norm = val.toLowerCase().replace(/[\s-]+/g, '_');
        if (EMPLOYMENT_TYPES.includes(/** @type {any} */ (norm))) out.employment_types.push(norm);
      }
    } else if (fact.category === 'skill') {
      out.preferred_tech_stack.push(val);
    }
  }
  return out;
}

function asStringArray(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((x) => String(x ?? '').trim()).filter(Boolean))];
}

function normalizeProfileObject(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    schema_version: Number(r.schema_version ?? 1),
    preferred_titles: asStringArray(r.preferred_titles),
    search_keywords: asStringArray(r.search_keywords),
    preferred_countries: asStringArray(r.preferred_countries),
    preferred_cities: asStringArray(r.preferred_cities),
    work_modes: asStringArray(r.work_modes).map((w) => w.toLowerCase()),
    internship_or_full_time: asStringArray(r.internship_or_full_time).map((w) => w.toLowerCase()),
    employment_types: asStringArray(r.employment_types).map((w) => w.toLowerCase()),
    experience_min_years: r.experience_min_years === null || r.experience_min_years === undefined
      ? null : Number(r.experience_min_years),
    experience_max_years: r.experience_max_years === null || r.experience_max_years === undefined
      ? null : Number(r.experience_max_years),
    preferred_tech_stack: asStringArray(r.preferred_tech_stack),
    excluded_keywords: asStringArray(r.excluded_keywords),
    excluded_companies: asStringArray(r.excluded_companies),
    salary_min: r.salary_min === null || r.salary_min === undefined || r.salary_min === ''
      ? null : Number(r.salary_min),
    salary_max: r.salary_max === null || r.salary_max === undefined || r.salary_max === ''
      ? null : Number(r.salary_max),
    salary_currency: typeof r.salary_currency === 'string' && r.salary_currency.trim()
      ? r.salary_currency.trim().toUpperCase() : null,
    max_posting_age_days: r.max_posting_age_days === null || r.max_posting_age_days === undefined
      ? 30 : Number(r.max_posting_age_days),
  };
}

/**
 * Load effective search profile: example base -> verified KB preferences -> local manual override.
 */
export function loadSearchProfile({
  examplePath = DEFAULT_SEARCH_PROFILE_EXAMPLE,
  dataDir = join('data', 'jobs'),
  kbDir = DEFAULT_KB_DIR,
  useKb = true,
  overrideObject = null,
} = {}) {
  const baseRaw = existsSync(resolve(examplePath))
    ? loadYaml(readFileSync(resolve(examplePath), 'utf8'))
    : {};
  const base = normalizeProfileObject(baseRaw);

  let kbUsed = false;
  let kbPrefs = verifiedPreferencesFromKb(null);
  if (useKb && existsSync(kbFilePath(kbDir))) {
    try {
      const kb = loadKnowledgeBase(kbDir);
      kbPrefs = verifiedPreferencesFromKb(kb);
      kbUsed = true;
    } catch {
      kbUsed = false;
    }
  }

  const localPath = join(resolve(dataDir), 'state', LOCAL_SEARCH_PROFILE_FILE);
  const localRaw = existsSync(localPath) ? loadYaml(readFileSync(localPath, 'utf8')) : null;
  const manual = overrideObject ?? localRaw ?? null;

  const merged = {
    ...base,
    preferred_titles: manual?.preferred_titles
      ? asStringArray(manual.preferred_titles)
      : [...new Set([...kbPrefs.preferred_titles, ...base.preferred_titles])],
    preferred_cities: manual?.preferred_cities
      ? asStringArray(manual.preferred_cities)
      : [...new Set([...kbPrefs.preferred_cities, ...base.preferred_cities])],
    preferred_countries: manual?.preferred_countries
      ? asStringArray(manual.preferred_countries)
      : [...new Set([...kbPrefs.preferred_countries, ...base.preferred_countries])],
    work_modes: manual?.work_modes
      ? asStringArray(manual.work_modes).map((w) => w.toLowerCase())
      : (kbPrefs.work_modes.length ? kbPrefs.work_modes : base.work_modes),
    employment_types: manual?.employment_types
      ? asStringArray(manual.employment_types).map((w) => w.toLowerCase())
      : (kbPrefs.employment_types.length ? kbPrefs.employment_types : base.employment_types),
    preferred_tech_stack: manual?.preferred_tech_stack
      ? asStringArray(manual.preferred_tech_stack)
      : [...new Set([...kbPrefs.preferred_tech_stack, ...base.preferred_tech_stack])],
  };

  if (manual && typeof manual === 'object') {
    for (const k of [
      'search_keywords', 'internship_or_full_time', 'experience_min_years',
      'experience_max_years', 'excluded_keywords', 'excluded_companies',
      'salary_min', 'salary_max', 'salary_currency', 'max_posting_age_days',
    ]) {
      if (Object.hasOwn(manual, k) && manual[k] !== undefined) {
        merged[k] = normalizeProfileObject({ [k]: manual[k] })[k];
      }
    }
  }

  return {
    profile: merged,
    sources: {
      base: existsSync(resolve(examplePath)) ? resolve(examplePath) : null,
      kb_verified_only: kbUsed,
      local_override: existsSync(localPath) ? localPath : null,
    },
  };
}

export function validateSearchProfile(profile) {
  const errors = [];
  if (!profile || typeof profile !== 'object') {
    return { valid: false, errors: ['search profile must be an object'] };
  }
  for (const w of profile.work_modes ?? []) {
    if (!WORK_MODES.includes(w)) errors.push(`invalid work_mode: ${w}`);
  }
  for (const t of profile.employment_types ?? []) {
    if (!EMPLOYMENT_TYPES.includes(t)) errors.push(`invalid employment_type: ${t}`);
  }
  if (profile.experience_min_years !== null && (!Number.isFinite(profile.experience_min_years) || profile.experience_min_years < 0)) {
    errors.push('experience_min_years must be a non-negative number');
  }
  if (profile.experience_max_years !== null && (!Number.isFinite(profile.experience_max_years) || profile.experience_max_years < 0)) {
    errors.push('experience_max_years must be a non-negative number');
  }
  if (
    profile.experience_min_years !== null
    && profile.experience_max_years !== null
    && profile.experience_min_years > profile.experience_max_years
  ) {
    errors.push('experience_min_years exceeds experience_max_years');
  }
  if (profile.salary_min !== null && profile.salary_max !== null && profile.salary_min > profile.salary_max) {
    errors.push('salary_min exceeds salary_max');
  }
  if (profile.salary_currency !== null && !/^[A-Z]{3}$/.test(profile.salary_currency)) {
    errors.push('salary_currency must be a 3-letter ISO-4217 code');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Deterministic relevance filter — zero LLM calls, zero PII sent outbound.
 */
export function matchesSearchProfile(job, profile, { queryOverride = '', locationOverride = '' } = {}) {
  const reasons = [];
  const titleFold = foldForKey(job.job_title);
  const companyFold = foldForKey(job.company);
  const locFold = foldForKey(job.location ?? '');
  const countryFold = foldForKey(job.country ?? '');
  const descFold = foldForKey(job.description ?? '');
  const fullFold = `${titleFold} ${descFold}`;

  // Excluded companies
  for (const comp of profile.excluded_companies ?? []) {
    if (companyFold && foldForKey(comp) && companyFold.includes(foldForKey(comp))) {
      return { matched: false, score: 0, reasons: [`excluded_company:${comp}`] };
    }
  }
  // Excluded keywords
  for (const kw of profile.excluded_keywords ?? []) {
    const k = foldForKey(kw);
    if (k && (titleFold.includes(k) || descFold.includes(k))) {
      return { matched: false, score: 0, reasons: [`excluded_keyword:${kw}`] };
    }
  }
  // CLI query override
  if (queryOverride && queryOverride.trim()) {
    const qTokens = foldForKey(queryOverride).split(' ').filter(Boolean);
    if (!qTokens.every((t) => titleFold.includes(t) || descFold.includes(t))) {
      return { matched: false, score: 0, reasons: [`query_mismatch:${queryOverride}`] };
    }
    reasons.push(`query_match:${queryOverride}`);
  }
  // CLI location override
  if (locationOverride && locationOverride.trim()) {
    const l = foldForKey(locationOverride);
    if (!(locFold.includes(l) || countryFold.includes(l) || (l === 'remote' && job.work_mode === 'remote'))) {
      return { matched: false, score: 0, reasons: [`location_mismatch:${locationOverride}`] };
    }
    reasons.push(`location_match:${locationOverride}`);
  }
  // Age filter (only when posted_at is known!)
  if (profile.max_posting_age_days && job.posted_at) {
    const ageDays = (Date.now() - Date.parse(job.posted_at)) / (24 * 60 * 60 * 1000);
    if (Number.isFinite(ageDays) && ageDays > profile.max_posting_age_days) {
      return { matched: false, score: 0, reasons: [`stale_posting:${Math.floor(ageDays)}d`] };
    }
  }
  // Experience ceiling (only when job explicitly states experience_min)
  if (profile.experience_max_years !== null && job.experience_min !== null && job.experience_min > profile.experience_max_years + 1) {
    return { matched: false, score: 0, reasons: [`experience_above_range:${job.experience_min}y`] };
  }
  // Salary floor (only when both currencies match and job states salary_max)
  if (
    profile.salary_min !== null
    && job.salary_max !== null
    && profile.salary_currency
    && job.salary_currency === profile.salary_currency
    && job.salary_max < profile.salary_min
  ) {
    return { matched: false, score: 0, reasons: ['salary_below_min'] };
  }

  let score = 0;
  // Title match
  const titleMatched = (profile.preferred_titles ?? []).some((t) => titleFold.includes(foldForKey(t)));
  if (titleMatched) {
    score += 40;
    reasons.push('preferred_title');
  }
  // Keyword/stack hits
  const kwHits = (profile.search_keywords ?? []).filter((k) => fullFold.includes(foldForKey(k))).length;
  const techHits = (profile.preferred_tech_stack ?? []).filter((k) => fullFold.includes(foldForKey(k))).length;
  if (kwHits > 0) {
    score += Math.min(25, kwHits * 5);
    reasons.push(`keywords:${kwHits}`);
  }
  if (techHits > 0) {
    score += Math.min(20, techHits * 4);
    reasons.push(`tech:${techHits}`);
  }
  // Location / work mode bonus
  const locMatched = (profile.preferred_cities ?? []).some((c) => locFold.includes(foldForKey(c)))
    || (profile.preferred_countries ?? []).some((c) => locFold.includes(foldForKey(c)) || countryFold.includes(foldForKey(c)));
  if (locMatched) {
    score += 10;
    reasons.push('preferred_location');
  }
  if (job.work_mode && (profile.work_modes ?? []).includes(job.work_mode)) {
    score += 5;
    reasons.push(`work_mode:${job.work_mode}`);
  }

  const hasFilters = (profile.preferred_titles?.length ?? 0) > 0 || (profile.search_keywords?.length ?? 0) > 0;
  const matched = queryOverride || locationOverride
    ? true
    : (!hasFilters || titleMatched || kwHits > 0 || techHits >= 2);
  return { matched, score, reasons };
}
