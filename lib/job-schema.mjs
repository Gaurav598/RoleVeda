// @ts-check
/**
 * lib/job-schema.mjs — Normalized Job Schema v1, deterministic extraction,
 * posting sanitization, validation, and conservative freshness/lifecycle logic.
 *
 * Reuses existing Career Agent helpers:
 *   - posting-guard.mjs (hidden HTML / invisible Unicode / injection detection)
 *   - url-key.mjs (canonical URL normalization)
 *   - providers/_html-to-text.mjs (HTML stripping)
 *   - providers/_employment-type.mjs
 *   - providers/_workplace-type.mjs
 *   - providers/_salary-text.mjs
 *   - providers/_posted-date.mjs
 *   - providers/_country.mjs
 */

import { createHash } from 'node:crypto';
import { guardPosting } from '../posting-guard.mjs';
import { canonicalJobKey, normalizeUrl, stripTrackingParams } from '../url-key.mjs';
import { htmlToText } from '../providers/_html-to-text.mjs';
import { normalizeEmploymentType } from '../providers/_employment-type.mjs';
import { normalizeWorkplaceType } from '../providers/_workplace-type.mjs';
import {
  compensationCurrency,
  compensationPeriod,
  parseAmount,
  parseAnnualCompensation,
} from '../providers/_salary-text.mjs';
import { postedDateMs } from '../providers/_posted-date.mjs';
import { countryNameFromIso, trailingCountryCodes } from '../providers/_country.mjs';

export const JOB_SCHEMA_VERSION = 1;

export const POSTING_STATUSES = Object.freeze([
  'new',
  'active',
  'refreshed',
  'possibly_expired',
  'expired',
  'closed',
  'unreachable',
  'duplicate',
  'rejected',
]);

export const WORK_MODES = Object.freeze(['remote', 'hybrid', 'onsite']);
export const SENIORITY_LEVELS = Object.freeze([
  'intern',
  'entry',
  'junior',
  'mid',
  'senior',
  'lead',
  'staff',
  'principal',
  'manager',
  'executive',
]);

const KNOWN_SKILLS = Object.freeze([
  'node.js', 'nodejs', 'typescript', 'javascript', 'python', 'java', 'go', 'golang',
  'rust', 'c++', 'c#', 'sql', 'postgresql', 'postgres', 'mysql', 'mongodb', 'redis',
  'sqlite', 'graphql', 'rest api', 'rest', 'grpc', 'docker', 'kubernetes', 'aws',
  'gcp', 'azure', 'linux', 'git', 'react', 'next.js', 'vue', 'angular', 'express',
  'fastify', 'django', 'flask', 'fastapi', 'spring boot', 'microservices', 'ci/cd',
  'terraform', 'kafka', 'rabbitmq', 'elasticsearch', 'html', 'css', 'tailwind',
]);

const SKILL_CANONICAL = new Map([
  ['nodejs', 'Node.js'],
  ['node.js', 'Node.js'],
  ['typescript', 'TypeScript'],
  ['javascript', 'JavaScript'],
  ['python', 'Python'],
  ['java', 'Java'],
  ['go', 'Go'],
  ['golang', 'Go'],
  ['rust', 'Rust'],
  ['c++', 'C++'],
  ['c#', 'C#'],
  ['sql', 'SQL'],
  ['postgresql', 'PostgreSQL'],
  ['postgres', 'PostgreSQL'],
  ['mysql', 'MySQL'],
  ['mongodb', 'MongoDB'],
  ['redis', 'Redis'],
  ['sqlite', 'SQLite'],
  ['graphql', 'GraphQL'],
  ['rest api', 'REST API'],
  ['rest', 'REST'],
  ['grpc', 'gRPC'],
  ['docker', 'Docker'],
  ['kubernetes', 'Kubernetes'],
  ['aws', 'AWS'],
  ['gcp', 'GCP'],
  ['azure', 'Azure'],
  ['linux', 'Linux'],
  ['git', 'Git'],
  ['react', 'React'],
  ['next.js', 'Next.js'],
  ['vue', 'Vue'],
  ['angular', 'Angular'],
  ['express', 'Express'],
  ['fastify', 'Fastify'],
  ['django', 'Django'],
  ['flask', 'Flask'],
  ['fastapi', 'FastAPI'],
  ['spring boot', 'Spring Boot'],
  ['microservices', 'Microservices'],
  ['ci/cd', 'CI/CD'],
  ['terraform', 'Terraform'],
  ['kafka', 'Kafka'],
  ['rabbitmq', 'RabbitMQ'],
  ['elasticsearch', 'Elasticsearch'],
  ['html', 'HTML'],
  ['css', 'CSS'],
  ['tailwind', 'Tailwind'],
]);

const MAX_DESCRIPTION_CHARS = 30_000;

/** @param {unknown} v */
function cleanString(v, maxLen = 500) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/** @param {unknown} v */
export function normalizeCompanyName(v) {
  const s = cleanString(v, 200);
  if (!s) return '';
  return s
    .replace(/\s*[|–—-]\s*(?:careers|jobs|hiring)$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** @param {unknown} v */
export function normalizeJobTitle(v) {
  return cleanString(v, 240);
}

/** @param {string} s */
export function foldForKey(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** @param {string} content */
export function sha256Hex(content) {
  return createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex');
}

/**
 * Deterministic stable job_id derived from source identity, canonical URL, or
 * fallback tuple. Never leaks PII or random nondeterminism.
 */
export function computeJobId({ sourceId, sourceJobId, canonicalUrl, company, title, location }) {
  const seed = sourceJobId
    ? `src:${sourceId}|${sourceJobId}`
    : canonicalUrl
      ? `url:${canonicalUrl}`
      : `tuple:${sourceId}|${foldForKey(company)}|${foldForKey(title)}|${foldForKey(location)}`;
  return `job_${sha256Hex(seed).slice(0, 16)}`;
}

/**
 * Stable fingerprint of the normalized listing body used for dedup/repost checks.
 */
export function computeContentHash({ company, jobTitle, location, description }) {
  const payload = [
    foldForKey(company),
    foldForKey(jobTitle),
    foldForKey(location),
    foldForKey(String(description ?? '').slice(0, 4000)),
  ].join('\n');
  return sha256Hex(payload);
}

/**
 * Strip HTML / invisible Unicode / hidden blocks and surface prompt-injection findings.
 * @param {unknown} raw
 * @param {'html'|'text'} [mode]
 */
export function sanitizePostingText(raw, mode = 'html') {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { text: '', verdict: 'clean', findingsSummary: { instructionLines: 0, hiddenBlocks: 0, tamperingChars: 0, mixedScriptWords: 0 } };
  }
  const hasMarkup = /<[a-z!/][^>]*>/i.test(raw);
  const input = hasMarkup && mode === 'html' ? raw : raw;
  let guarded;
  try {
    guarded = guardPosting(input, hasMarkup ? 'html' : 'text');
  } catch {
    // Fail-safe fallback using existing htmlToText helper.
    const fallback = hasMarkup ? htmlToText(raw) : cleanString(raw, MAX_DESCRIPTION_CHARS);
    return {
      text: fallback.slice(0, MAX_DESCRIPTION_CHARS),
      verdict: 'guard_fallback',
      findingsSummary: { instructionLines: 0, hiddenBlocks: 0, tamperingChars: 0, mixedScriptWords: 0 },
    };
  }
  const findings = guarded?.findings ?? {};
  const text = String(guarded?.clean ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_DESCRIPTION_CHARS);

  const instructionLines = Array.isArray(findings.instruction_shaped) ? findings.instruction_shaped.length : 0;
  const hiddenBlocks = Array.isArray(findings.hidden_blocks) ? findings.hidden_blocks.length : 0;
  const tamperingChars = (Array.isArray(findings.invisible?.tampering) ? findings.invisible.tampering.length : 0)
    + (Number(findings.tag_chars_removed ?? 0) || 0);
  const mixedScriptWords = Array.isArray(findings.mixed_script) ? findings.mixed_script.length : 0;
  const flagged = findings.integrity === 'flagged' || instructionLines > 0 || tamperingChars > 0 || mixedScriptWords > 0;

  return {
    text,
    verdict: flagged ? 'flagged' : 'clean',
    findingsSummary: { instructionLines, hiddenBlocks, tamperingChars, mixedScriptWords },
  };
}

/**
 * Safely normalize an absolute http(s) URL (returns null when unusable).
 * @param {unknown} raw
 */
export function safeHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  return stripTrackingParams(parsed.href) || parsed.href;
}

/** @param {unknown} rawUrl */
export function computeCanonicalUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const key = canonicalJobKey(rawUrl) || normalizeUrl(rawUrl);
  return key || null;
}

/**
 * Normalize country field from explicit ISO code, location text, or country field.
 * Never guesses when ambiguous.
 */
export function normalizeCountry(rawCountry, locationText = '') {
  if (typeof rawCountry === 'string' && rawCountry.trim()) {
    const trimmed = rawCountry.trim();
    if (/^[A-Za-z]{2,3}$/.test(trimmed)) {
      const resolved = countryNameFromIso(trimmed);
      if (resolved) return resolved;
    } else {
      return cleanString(trimmed, 80);
    }
  }
  const loc = cleanString(locationText, 240);
  if (!loc) return null;
  const trailing = trailingCountryCodes(loc);
  if (trailing.length === 1) {
    const resolved = countryNameFromIso(trailing[0]);
    if (resolved) return resolved;
  }
  if (/\b(?:india|bengaluru|bangalore|hyderabad|pune|mumbai|chennai|noida|gurugram|gurgaon|delhi|kolkata|ahmedabad)\b/i.test(loc)) {
    return 'India';
  }
  if (/\b(?:united states|usa)\b/i.test(loc)) return 'United States';
  if (/\b(?:united kingdom|uk|london)\b/i.test(loc)) return 'United Kingdom';
  if (/\bgermany\b/i.test(loc)) return 'Germany';
  if (/\bcanada\b/i.test(loc)) return 'Canada';
  if (/\bsingapore\b/i.test(loc)) return 'Singapore';
  if (/\bworldwide|global|anywhere\b/i.test(loc)) return 'Worldwide';
  return null;
}

/**
 * Normalize work mode conservatively from explicit fields first, then unambiguous location tokens.
 */
export function normalizeWorkMode(rawJob, locationText = '') {
  const explicit = normalizeWorkplaceType(
    rawJob?.work_mode ?? rawJob?.workplaceType ?? rawJob?.workplace_type ?? rawJob?.workMode,
  );
  if (explicit) return explicit;
  if (rawJob?.isRemote === true || rawJob?.remote === true) return 'remote';
  const loc = String(locationText ?? '');
  if (/\bhybrid\b/i.test(loc)) return 'hybrid';
  if (/\b(?:on[- ]?site|in[- ]?office)\b/i.test(loc)) return 'onsite';
  if (/\b(?:remote|work from home|wfh|telecommute)\b/i.test(loc)) return 'remote';
  return null;
}

/**
 * Normalize seniority conservatively from explicit field or unambiguous title token.
 */
export function normalizeSeniority(explicit, title = '') {
  const raw = cleanString(explicit, 60).toLowerCase();
  if (SENIORITY_LEVELS.includes(/** @type {any} */ (raw))) return raw;
  const hay = `${raw} ${title}`.toLowerCase();
  if (/\b(?:intern|internship|trainee|apprentice)\b/.test(hay)) return 'intern';
  if (/\b(?:principal|distinguished|fellow)\b/.test(hay)) return 'principal';
  if (/\bstaff\b/.test(hay)) return 'staff';
  if (/\b(?:head of|director|vp|vice president|cto|chief)\b/.test(hay)) return 'executive';
  if (/\b(?:engineering manager|manager)\b/.test(hay)) return 'manager';
  if (/\blead\b/.test(hay)) return 'lead';
  if (/\b(?:senior|sr\.?)\b/.test(hay)) return 'senior';
  if (/\b(?:junior|jr\.?|associate)\b/.test(hay)) return 'junior';
  if (/\b(?:entry[- ]level|new grad|graduate|fresher|sde[- ]?1|sde[- ]?i)\b/.test(hay)) return 'entry';
  if (/\b(?:mid[- ]level|sde[- ]?2|sde[- ]?ii)\b/.test(hay)) return 'mid';
  return null;
}

/**
 * Extract explicit years-of-experience bounds only when stated unambiguously.
 * Never invents values when absent.
 */
export function extractExperienceRange(rawJob, descriptionText = '') {
  if (rawJob?.experience_min !== undefined || rawJob?.experience_max !== undefined) {
    const min = Number(rawJob.experience_min);
    const max = Number(rawJob.experience_max);
    const lo = Number.isFinite(min) && min >= 0 && min <= 40 ? min : null;
    const hi = Number.isFinite(max) && max >= 0 && max <= 40 ? max : null;
    if (lo !== null && hi !== null) return { min: Math.min(lo, hi), max: Math.max(lo, hi) };
    return { min: lo, max: hi };
  }
  const src = String(descriptionText ?? '');
  if (!src) return { min: null, max: null };
  // Range: "2-4 years of experience", "0 to 2 yrs experience"
  const rangeMatch = src.match(/\b(\d{1,2})\s*(?:-|–|—|to)\s*(\d{1,2})\s*\+?\s*(?:years?|yrs?)(?:\s+of)?(?:\s+\w+){0,3}\s+experience\b/i);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (a >= 0 && b <= 40) return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  // Minimum: "3+ years of experience", "at least 2 years experience"
  const minMatch = src.match(/\b(?:at least\s+)?(\d{1,2})\s*\+?\s*(?:years?|yrs?)(?:\s+of)?(?:\s+\w+){0,3}\s+experience\b/i);
  if (minMatch) {
    const n = Number(minMatch[1]);
    if (n >= 0 && n <= 40) return { min: n, max: null };
  }
  return { min: null, max: null };
}

/**
 * Normalize salary from structured object or explicit free-text compensation.
 * Leaves all fields null if not explicitly provided.
 */
export function normalizeSalary(rawJob) {
  const empty = { salary_min: null, salary_max: null, salary_currency: null };
  if (rawJob?.salary_min !== undefined || rawJob?.salary_max !== undefined) {
    const lo = rawJob.salary_min === null || rawJob.salary_min === '' ? null : Number(rawJob.salary_min);
    const hi = rawJob.salary_max === null || rawJob.salary_max === '' ? null : Number(rawJob.salary_max);
    const min = lo !== null && Number.isFinite(lo) && lo > 0 ? lo : null;
    const max = hi !== null && Number.isFinite(hi) && hi > 0 ? hi : null;
    const cur = typeof rawJob.salary_currency === 'string' && /^[A-Za-z]{3}$/.test(rawJob.salary_currency.trim())
      ? rawJob.salary_currency.trim().toUpperCase()
      : null;
    if (min === null && max === null) return empty;
    return {
      salary_min: min !== null && max !== null ? Math.min(min, max) : min,
      salary_max: min !== null && max !== null ? Math.max(min, max) : max,
      salary_currency: cur,
    };
  }
  const s = rawJob?.salary;
  if (s && typeof s === 'object') {
    const lo = typeof s.min === 'number' && Number.isFinite(s.min) && s.min > 0 ? s.min : null;
    const hi = typeof s.max === 'number' && Number.isFinite(s.max) && s.max > 0 ? s.max : null;
    const cur = typeof s.currency === 'string' && /^[A-Za-z]{3}$/.test(s.currency.trim())
      ? s.currency.trim().toUpperCase()
      : null;
    if (lo === null && hi === null) return empty;
    return {
      salary_min: lo !== null && hi !== null ? Math.min(lo, hi) : lo,
      salary_max: lo !== null && hi !== null ? Math.max(lo, hi) : hi,
      salary_currency: cur,
    };
  }
  if (typeof s === 'string' && s.trim()) {
    const text = s.trim();
    // Handle Indian LPA shorthand explicitly ("₹6 - 12 LPA" / "8 LPA")
    const lpaRange = text.match(/(?:₹|INR|Rs\.?)?\s*(\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?)\s*LPA\b/i);
    if (lpaRange) {
      const a = Number(lpaRange[1]) * 100_000;
      const b = Number(lpaRange[2]) * 100_000;
      return { salary_min: Math.min(a, b), salary_max: Math.max(a, b), salary_currency: 'INR' };
    }
    const annual = parseAnnualCompensation(text);
    const cur = compensationCurrency(text);
    if (annual && (annual.min || annual.max)) {
      return {
        salary_min: annual.min ?? null,
        salary_max: annual.max ?? null,
        salary_currency: cur || null,
      };
    }
    const parsed = parseAmount(text);
    const period = compensationPeriod(text);
    if (parsed && Number.isFinite(parsed) && parsed > 0) {
      const mult = period === 'month' ? 12 : period === 'hour' ? 2080 : 1;
      const val = parsed * mult;
      return { salary_min: val, salary_max: val, salary_currency: cur || null };
    }
  }
  return empty;
}

/**
 * Normalize ISO timestamp from number (epoch ms), Date, or date string.
 * Returns null if missing or unparseable.
 */
export function normalizeTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 0 && value < 1e11 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const ms = postedDateMs(value);
    if (ms !== undefined && Number.isFinite(ms)) return new Date(ms).toISOString();
    const parsed = Date.parse(value.trim());
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

/** @param {string} skill */
function canonicalSkill(skill) {
  const clean = cleanString(skill, 60);
  if (!clean) return '';
  return SKILL_CANONICAL.get(clean.toLowerCase()) ?? clean;
}

/** @param {string[]} list */
function uniqueStrings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = cleanString(item, 120);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * Extract explicitly mentioned technical skills from description text.
 * Splits into required vs preferred only when headings clearly distinguish them.
 */
export function extractSkills(rawJob, descriptionText = '') {
  if (Array.isArray(rawJob?.required_skills) || Array.isArray(rawJob?.preferred_skills)) {
    return {
      required: uniqueStrings((rawJob.required_skills ?? []).map(canonicalSkill)),
      preferred: uniqueStrings((rawJob.preferred_skills ?? []).map(canonicalSkill)),
    };
  }
  const text = String(descriptionText ?? '');
  if (!text) return { required: [], preferred: [] };
  const prefSplit = text.search(/\b(?:nice to have|preferred qualifications|bonus points|good to have|plus(?:es)?)\b/i);
  const reqSection = prefSplit === -1 ? text : text.slice(0, prefSplit);
  const prefSection = prefSplit === -1 ? '' : text.slice(prefSplit);

  const matchIn = (section) => {
    const found = [];
    for (const token of KNOWN_SKILLS) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'i');
      if (re.test(section)) found.push(SKILL_CANONICAL.get(token) ?? token);
    }
    return uniqueStrings(found);
  };

  const required = matchIn(reqSection);
  const reqSet = new Set(required.map((s) => s.toLowerCase()));
  const preferred = matchIn(prefSection).filter((s) => !reqSet.has(s.toLowerCase()));
  return { required, preferred };
}

/**
 * Extract explicit education requirements sentence fragment, or null.
 */
export function extractEducation(rawJob, descriptionText = '') {
  if (typeof rawJob?.education_requirements === 'string' && rawJob.education_requirements.trim()) {
    return cleanString(rawJob.education_requirements, 300);
  }
  const match = String(descriptionText ?? '').match(
    /\b(?:b\.?tech|b\.?e\.?|b\.?s\.?|bachelor'?s?|m\.?tech|m\.?s\.?|master'?s?|ph\.?d\.?|computer science degree)\b[^.\n]{0,120}/i,
  );
  return match ? cleanString(match[0], 240) : null;
}

/**
 * Extract explicit work authorization / sponsorship statement, or null.
 */
export function extractWorkAuthorization(rawJob, descriptionText = '') {
  if (typeof rawJob?.work_authorization === 'string' && rawJob.work_authorization.trim()) {
    return cleanString(rawJob.work_authorization, 240);
  }
  const match = String(descriptionText ?? '').match(
    /\b(?:no visa sponsorship|unable to sponsor|without sponsorship|visa sponsorship (?:is )?available|must be authorized to work|legally authorized to work|eligible to work in [A-Za-z ]{2,30})\b[^.\n]{0,100}/i,
  );
  return match ? cleanString(match[0], 240) : null;
}

/**
 * Convert a provider/import/manual raw posting into a validated normalized Job record.
 */
export function normalizeJobRecord(raw, {
  sourceId,
  sourceType = 'unknown',
  retrievedAt = new Date().toISOString(),
  rawRef = null,
  rawSha256 = null,
  existingRecord = null,
} = {}) {
  const warnings = [];
  const srcId = cleanString(sourceId || raw?.source_id || 'manual-entry', 80) || 'manual-entry';
  const sourceJobId = raw?.source_job_id ?? raw?.externalId ?? raw?.id ?? raw?.listingIdentity?.posting_id ?? null;
  const cleanSourceJobId = sourceJobId !== null && sourceJobId !== undefined && String(sourceJobId).trim()
    ? cleanString(String(sourceJobId), 160)
    : null;

  const jobTitle = normalizeJobTitle(raw?.job_title ?? raw?.title ?? '');
  if (!jobTitle) warnings.push('missing_job_title');

  const company = normalizeCompanyName(raw?.company ?? raw?.company_name ?? raw?.hiringOrganization?.name ?? '');
  if (!company) warnings.push('missing_company');

  const jobUrl = safeHttpUrl(raw?.job_url ?? raw?.url ?? raw?.absolute_url ?? null);
  if (!jobUrl) warnings.push('missing_or_invalid_job_url');

  const canonicalUrl = computeCanonicalUrl(raw?.canonical_url ?? jobUrl);
  const applicationUrl = safeHttpUrl(raw?.application_url ?? raw?.applyUrl ?? jobUrl);

  const rawLocation = Array.isArray(raw?.locations) && raw.locations.length
    ? raw.locations.join('; ')
    : (raw?.location ?? '');
  const location = cleanString(rawLocation, 240) || null;
  if (!location) warnings.push('missing_location');

  const country = normalizeCountry(raw?.country, location || '');
  const workMode = normalizeWorkMode(raw, location || '');

  const employmentType = normalizeEmploymentType(
    raw?.employment_type ?? raw?.employmentType ?? raw?.job_type ?? '',
  ) ?? null;

  const rawDesc = raw?.description ?? raw?.descriptionPlain ?? raw?.description_html ?? '';
  const sanitized = sanitizePostingText(rawDesc, 'html');
  const description = sanitized.text || null;
  if (!description) warnings.push('missing_description');
  if (sanitized.verdict === 'flagged') warnings.push('posting_guard_flagged');

  const seniority = normalizeSeniority(raw?.seniority, jobTitle);
  const exp = extractExperienceRange(raw, description || '');
  const salary = normalizeSalary(raw);
  const skills = extractSkills(raw, description || '');
  const educationRequirements = extractEducation(raw, description || '');
  const workAuthorization = extractWorkAuthorization(raw, description || '');
  const postedAt = normalizeTimestamp(raw?.posted_at ?? raw?.postedAt ?? raw?.datePosted ?? raw?.created_at);

  const jobId = computeJobId({
    sourceId: srcId,
    sourceJobId: cleanSourceJobId,
    canonicalUrl,
    company,
    title: jobTitle,
    location: location || '',
  });
  const contentHash = computeContentHash({
    company,
    jobTitle,
    location: location || '',
    description: description || '',
  });

  const provenanceEntry = {
    source_id: srcId,
    source_type: cleanString(sourceType, 60) || 'unknown',
    source_job_id: cleanSourceJobId,
    source_url: jobUrl,
    retrieved_at: retrievedAt,
    raw_ref: rawRef,
    raw_sha256: rawSha256,
  };

  /** @type {any} */
  const record = {
    schema_version: JOB_SCHEMA_VERSION,
    job_id: existingRecord?.job_id ?? jobId,
    source_id: srcId,
    source_job_id: cleanSourceJobId,
    company: company || 'Unknown',
    job_title: jobTitle || 'Untitled Role',
    job_url: jobUrl,
    canonical_url: canonicalUrl,
    location,
    country,
    work_mode: workMode,
    employment_type: employmentType,
    seniority,
    experience_min: exp.min,
    experience_max: exp.max,
    salary_min: salary.salary_min,
    salary_max: salary.salary_max,
    salary_currency: salary.salary_currency,
    posted_at: postedAt,
    first_seen_at: existingRecord?.first_seen_at ?? retrievedAt,
    last_seen_at: retrievedAt,
    last_checked_at: retrievedAt,
    description,
    required_skills: skills.required,
    preferred_skills: skills.preferred,
    education_requirements: educationRequirements,
    work_authorization: workAuthorization,
    application_url: applicationUrl,
    posting_status: existingRecord?.posting_status ?? 'new',
    content_hash: contentHash,
    source_provenance: Array.isArray(existingRecord?.source_provenance)
      ? existingRecord.source_provenance
      : [provenanceEntry],
    merged_sources: Array.isArray(existingRecord?.merged_sources) ? existingRecord.merged_sources : [srcId],
    duplicate_of: existingRecord?.duplicate_of ?? null,
    repost_of: existingRecord?.repost_of ?? null,
    consecutive_failures: existingRecord?.consecutive_failures ?? 0,
    guard_verdict: sanitized.verdict,
    guard_findings_summary: sanitized.findingsSummary,
    raw_ref: rawRef,
    raw_sha256: rawSha256,
    validation_warnings: uniqueStrings(warnings),
  };

  return record;
}

/**
 * Validate a normalized job record against Schema v1 invariants.
 */
export function validateJobRecord(job) {
  const errors = [];
  if (!job || typeof job !== 'object') {
    return { valid: false, errors: ['job record must be an object'] };
  }
  if (typeof job.job_id !== 'string' || !job.job_id.startsWith('job_')) {
    errors.push('invalid job_id');
  }
  if (typeof job.source_id !== 'string' || !job.source_id.trim()) {
    errors.push('missing source_id');
  }
  if (typeof job.job_title !== 'string' || !job.job_title.trim()) {
    errors.push('missing job_title');
  }
  if (job.job_url !== null && safeHttpUrl(job.job_url) === null) {
    errors.push('invalid job_url');
  }
  if (job.application_url !== null && safeHttpUrl(job.application_url) === null) {
    errors.push('invalid application_url');
  }
  if (!POSTING_STATUSES.includes(job.posting_status)) {
    errors.push(`invalid posting_status: ${job.posting_status}`);
  }
  if (job.work_mode !== null && !WORK_MODES.includes(job.work_mode)) {
    errors.push(`invalid work_mode: ${job.work_mode}`);
  }
  if (job.experience_min !== null && job.experience_max !== null && job.experience_min > job.experience_max) {
    errors.push('experience_min exceeds experience_max');
  }
  if (job.salary_min !== null && job.salary_max !== null && job.salary_min > job.salary_max) {
    errors.push('salary_min exceeds salary_max');
  }
  if (!Array.isArray(job.required_skills) || !Array.isArray(job.preferred_skills)) {
    errors.push('required_skills and preferred_skills must be arrays');
  }
  if (!Array.isArray(job.source_provenance) || job.source_provenance.length === 0) {
    errors.push('source_provenance must be a non-empty array');
  }
  if (!Array.isArray(job.validation_warnings)) {
    errors.push('validation_warnings must be an array');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Conservative lifecycle transition helper.
 * Never marks a job permanently expired on a single transient failure.
 */
export function evaluateRefreshOutcome(job, outcome, {
  nowIso = new Date().toISOString(),
  maxConsecutiveFailures = 2,
  staleAfterDays = 14,
  expireAfterDays = 30,
} = {}) {
  const next = { ...job, last_checked_at: nowIso };
  if (outcome.kind === 'active') {
    next.consecutive_failures = 0;
    next.last_seen_at = nowIso;
    if (['possibly_expired', 'unreachable', 'new'].includes(job.posting_status)) {
      next.posting_status = job.posting_status === 'new' ? 'active' : 'refreshed';
    } else if (job.posting_status !== 'rejected' && job.posting_status !== 'duplicate') {
      next.posting_status = 'active';
    }
    return next;
  }
  if (outcome.kind === 'closed') {
    next.posting_status = 'closed';
    next.validation_warnings = uniqueStrings([...(job.validation_warnings ?? []), `closed:${outcome.reason || 'source_signal'}`]);
    return next;
  }
  if (outcome.kind === 'not_found') {
    const fails = (job.consecutive_failures ?? 0) + 1;
    next.consecutive_failures = fails;
    if (fails >= 2 || outcome.confirmedGone) {
      next.posting_status = 'expired';
    } else {
      next.posting_status = 'possibly_expired';
    }
    return next;
  }
  if (outcome.kind === 'transient_error') {
    const fails = (job.consecutive_failures ?? 0) + 1;
    next.consecutive_failures = fails;
    if (fails >= maxConsecutiveFailures) {
      next.posting_status = 'unreachable';
    }
    next.validation_warnings = uniqueStrings([...(job.validation_warnings ?? []), `fetch_error:${outcome.reason || 'transient'}`]);
    return next;
  }
  // Age-based conservative sweep when not refreshed in a complete scan
  const lastSeenMs = Date.parse(job.last_seen_at || job.first_seen_at || '');
  const nowMs = Date.parse(nowIso);
  if (Number.isFinite(lastSeenMs) && Number.isFinite(nowMs)) {
    const ageDays = (nowMs - lastSeenMs) / (24 * 60 * 60 * 1000);
    if (ageDays >= expireAfterDays && job.posting_status === 'possibly_expired') {
      next.posting_status = 'expired';
    } else if (ageDays >= staleAfterDays && ['new', 'active', 'refreshed'].includes(job.posting_status)) {
      next.posting_status = 'possibly_expired';
    }
  }
  return next;
}
