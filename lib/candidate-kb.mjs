/**
 * lib/candidate-kb.mjs — Versioned Local-First Candidate Profile & Knowledge Base (Schema v2).
 *
 * Canonical local file storage (JSON inside gitignored `data/knowledge-base/`).
 * Supports migration from v1 `data/career-profile.yml` and `config/profile.yml`,
 * provenance-tracked facts, contradiction warnings, atomic writes, SHA-256
 * verified backup & recovery, verified-only export, and direct projection to
 * Phase 1C's `lib/job-evaluator.mjs`.
 *
 * No external database server (no PostgreSQL/Redis). Zero secrets stored.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { createOllamaClient } from './ollama-client.mjs';

export const KB_SCHEMA_VERSION = 2;
export const DEFAULT_KB_DIR = join('data', 'knowledge-base');
export const KB_FILENAME = 'profile.json';
export const BACKUPS_SUBDIR = 'backups';

export const VERIFICATION_STATUSES = Object.freeze([
  'pending_review',
  'verified',
  'rejected',
  'needs_update',
]);

export const FACT_CATEGORIES = Object.freeze([
  'personal',
  'education',
  'experience',
  'project',
  'open_source',
  'skill',
  'certification',
  'achievement',
  'preference',
  'eligibility',
]);

export const FACT_ORIGINS = Object.freeze([
  'ai_extracted',
  'deterministic_import',
  'user_manual',
  'migrated_v1',
]);

// Explicitly refused sensitive keys (government IDs, passwords, tokens, financial secrets).
const FORBIDDEN_SENSITIVE_KEYS = new Set([
  'ssn',
  'socialsecurity',
  'social_security',
  'aadhaar',
  'aadhar',
  'pan',
  'passportnumber',
  'passport_number',
  'driverlicense',
  'driver_license',
  'nationalid',
  'national_id',
  'taxid',
  'tax_id',
  'password',
  'passwd',
  'secret',
  'apikey',
  'api_key',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'bankaccount',
  'bank_account',
  'creditcard',
  'credit_card',
]);

const STATUS_SET = new Set(VERIFICATION_STATUSES);
const CATEGORY_SET = new Set(FACT_CATEGORIES);
const ORIGIN_SET = new Set(FACT_ORIGINS);

export class CandidateKbError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CandidateKbError';
    this.code = code;
  }
}

export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

export function computeFactId({ category, fieldKey = '', value, sourceDocument, sourceLocation = '' }) {
  const valueStr = typeof value === 'string' ? value : JSON.stringify(value);
  const raw = [category, normalizeText(fieldKey), normalizeText(valueStr), normalizeText(sourceDocument), normalizeText(sourceLocation)].join('\0');
  return `fact-${sha256Hex(raw).slice(0, 12)}`;
}

function nowIso() {
  return new Date().toISOString();
}

function safeChmod600(filePath) {
  try { chmodSync(filePath, 0o600); } catch { /* best-effort on Windows */ }
}

function assertNoSymlink(filePath) {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (st && st.isSymbolicLink()) {
    throw new CandidateKbError('KB_SYMLINK_REFUSED', `Refusing to read/write symlink: ${filePath}`);
  }
}

function scanForSensitiveKeys(obj, path = 'root') {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => scanForSensitiveKeys(item, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_SENSITIVE_KEYS.has(k.toLowerCase())) {
      throw new CandidateKbError(
        'KB_SENSITIVE_FIELD_FORBIDDEN',
        `Sensitive field "${path}.${k}" is forbidden in Candidate Knowledge Base (no government IDs, passwords, or tokens).`,
      );
    }
    scanForSensitiveKeys(v, `${path}.${k}`);
  }
}

export function createEmptyKnowledgeBase() {
  const ts = nowIso();
  return {
    schema_version: KB_SCHEMA_VERSION,
    created_at: ts,
    updated_at: ts,
    personal: {
      fullName: null,
      email: null,
      phone: null,
      city: null,
      country: null,
      preferredContact: null,
      links: {
        portfolio: null,
        github: null,
        linkedin: null,
        other: [],
      },
    },
    education: [],
    experience: [],
    projects: [],
    openSource: [],
    skills: [],
    certifications: [],
    achievements: [],
    preferences: {
      preferredRoles: [],
      engagementTypes: [],
      preferredLocations: [],
      workModes: [],
      expectedCompensation: null,
      preferredIndustries: [],
      workAuthorization: {
        authorizedCountries: [],
        notAuthorizedCountries: [],
        requiresSponsorship: [],
        notes: null,
      },
    },
    sources: [],
    facts: [],
    warnings: [],
  };
}

/**
 * Validate a Knowledge Base object strictly. Returns string[] of error messages.
 */
export function validateKnowledgeBase(kb) {
  const errors = [];
  if (!kb || typeof kb !== 'object' || Array.isArray(kb)) {
    return ['Knowledge base must be a JSON object.'];
  }
  try {
    scanForSensitiveKeys(kb);
  } catch (err) {
    errors.push(err.message);
  }
  if (kb.schema_version !== KB_SCHEMA_VERSION) {
    errors.push(`schema_version must be ${KB_SCHEMA_VERSION} (got ${String(kb.schema_version)}).`);
  }
  if (!kb.personal || typeof kb.personal !== 'object' || Array.isArray(kb.personal)) {
    errors.push('personal must be an object.');
  }
  if (!kb.preferences || typeof kb.preferences !== 'object' || Array.isArray(kb.preferences)) {
    errors.push('preferences must be an object.');
  }

  const listFields = ['education', 'experience', 'projects', 'openSource', 'skills', 'certifications', 'achievements', 'sources', 'facts', 'warnings'];
  for (const field of listFields) {
    if (!Array.isArray(kb[field])) errors.push(`${field} must be an array.`);
  }

  const seenFactIds = new Set();
  if (Array.isArray(kb.facts)) {
    kb.facts.forEach((f, i) => {
      const p = `facts[${i}]`;
      if (!f || typeof f !== 'object' || Array.isArray(f)) {
        errors.push(`${p} must be an object.`);
        return;
      }
      if (typeof f.fact_id !== 'string' || !f.fact_id.trim()) errors.push(`${p}.fact_id is required.`);
      else if (seenFactIds.has(f.fact_id)) errors.push(`Duplicate fact_id: ${f.fact_id}`);
      else seenFactIds.add(f.fact_id);

      if (!CATEGORY_SET.has(f.category)) errors.push(`${p}.category invalid: ${String(f.category)}`);
      if (f.value === undefined || f.value === null || (typeof f.value === 'string' && !f.value.trim())) {
        errors.push(`${p}.value is required.`);
      }
      if (typeof f.source_document !== 'string' || !f.source_document.trim()) {
        errors.push(`${p}.source_document is required.`);
      }
      if (typeof f.source_location !== 'string' || !f.source_location.trim()) {
        errors.push(`${p}.source_location is required.`);
      }
      if (typeof f.supporting_excerpt !== 'string' || !f.supporting_excerpt.trim()) {
        errors.push(`${p}.supporting_excerpt is required.`);
      }
      if (typeof f.confidence !== 'number' || !Number.isFinite(f.confidence) || f.confidence < 0 || f.confidence > 1) {
        errors.push(`${p}.confidence must be a finite number in [0, 1].`);
      }
      if (!STATUS_SET.has(f.verification_status)) {
        errors.push(`${p}.verification_status invalid: ${String(f.verification_status)}`);
      }
      if (!ORIGIN_SET.has(f.origin)) {
        errors.push(`${p}.origin invalid: ${String(f.origin)}`);
      }
      if (typeof f.created_at !== 'string' || typeof f.updated_at !== 'string') {
        errors.push(`${p} requires ISO created_at and updated_at strings.`);
      }
    });
  }

  return errors;
}

export function assertValidKnowledgeBase(kb) {
  const errors = validateKnowledgeBase(kb);
  if (errors.length > 0) {
    throw new CandidateKbError('KB_VALIDATION_FAILED', `Invalid Knowledge Base:\n- ${errors.join('\n- ')}`);
  }
  return kb;
}

// ---------------------------------------------------------------------------
// Atomic local persistence, backup & SHA-256 verified recovery
// ---------------------------------------------------------------------------
export function kbFilePath(baseDir) {
  return join(resolve(baseDir), KB_FILENAME);
}

export function writeFileAtomic(filePath, content) {
  assertNoSymlink(filePath);
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    safeChmod600(tmp);
    renameSync(tmp, filePath);
    safeChmod600(filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export function saveKnowledgeBase(kb, baseDir) {
  const dir = resolve(baseDir);
  mkdirSync(dir, { recursive: true });
  kb.updated_at = nowIso();
  assertValidKnowledgeBase(kb);
  const target = kbFilePath(dir);
  writeFileAtomic(target, JSON.stringify(kb, null, 2) + '\n');
  return target;
}

export function loadKnowledgeBase(baseDir) {
  const target = kbFilePath(baseDir);
  assertNoSymlink(target);
  if (!existsSync(target)) {
    throw new CandidateKbError('KB_NOT_FOUND', `Knowledge Base not found at ${target}. Run init first.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(target, 'utf8'));
  } catch (err) {
    throw new CandidateKbError('KB_CORRUPT_JSON', `Failed to parse ${target}: ${err.message}`);
  }
  // Automatic in-memory schema migration hook for v1 -> v2.
  if (parsed?.schema_version === 1) {
    return migrateV1ToV2(parsed);
  }
  return assertValidKnowledgeBase(parsed);
}

export function backupKnowledgeBase(baseDir, backupDir = join(resolve(baseDir), BACKUPS_SUBDIR)) {
  const kb = loadKnowledgeBase(baseDir);
  const targetDir = resolve(backupDir);
  mkdirSync(targetDir, { recursive: true });
  const stamp = nowIso().replace(/[:.]/g, '-');
  const backupName = `profile-backup-${stamp}.json`;
  const backupPath = join(targetDir, backupName);
  const checksumPath = `${backupPath}.sha256`;

  const serialized = JSON.stringify(kb, null, 2) + '\n';
  const digest = sha256Hex(serialized);
  writeFileAtomic(backupPath, serialized);
  writeFileAtomic(checksumPath, `${digest}  ${backupName}\n`);
  return { backupPath, checksumPath, sha256: digest };
}

export function restoreKnowledgeBaseBackup(backupPath, baseDir) {
  const src = resolve(backupPath);
  assertNoSymlink(src);
  if (!existsSync(src)) {
    throw new CandidateKbError('KB_BACKUP_NOT_FOUND', `Backup file not found: ${src}`);
  }
  const raw = readFileSync(src, 'utf8');
  const checksumPath = `${src}.sha256`;
  if (existsSync(checksumPath)) {
    assertNoSymlink(checksumPath);
    const expected = readFileSync(checksumPath, 'utf8').trim().split(/\s+/)[0].toLowerCase();
    const actual = sha256Hex(raw).toLowerCase();
    if (expected !== actual) {
      throw new CandidateKbError(
        'KB_BACKUP_CHECKSUM_MISMATCH',
        `Backup checksum mismatch: expected ${expected}, got ${actual}. Refusing restore.`,
      );
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CandidateKbError('KB_BACKUP_CORRUPT', `Backup is not valid JSON: ${err.message}`);
  }
  assertValidKnowledgeBase(parsed);
  const savedPath = saveKnowledgeBase(parsed, baseDir);
  return { restoredFrom: src, savedPath, factsCount: parsed.facts.length };
}

// ---------------------------------------------------------------------------
// Fact provenance ledger, contradiction detection & human review
// ---------------------------------------------------------------------------
export function registerSource(kb, { filename, sha256, extension, bytes, pageCount = null, chunkCount = 1 }) {
  const existing = kb.sources.find((s) => s.sha256 === sha256);
  if (existing) return { duplicate: true, source: existing };
  const record = {
    source_id: `src-${sha256.slice(0, 12)}`,
    filename: basename(filename),
    sha256,
    extension,
    bytes,
    page_count: pageCount,
    chunk_count: chunkCount,
    imported_at: nowIso(),
    original_preserved: true,
  };
  kb.sources.push(record);
  return { duplicate: false, source: record };
}

/**
 * Add a provenance-tracked fact.
 * Rules:
 *   - AI-extracted facts ALWAYS start as `pending_review` (AI confidence is never proof).
 *   - Exact duplicates (same category, field_key, normalized value, source_document) are skipped.
 *   - Conflicting values for the same `(category, field_key)` from any document emit a
 *     structured review warning and never overwrite a `verified` fact silently.
 */
export function addFact(kb, input) {
  const ts = nowIso();
  const origin = input.origin ?? 'deterministic_import';
  if (!ORIGIN_SET.has(origin)) {
    throw new CandidateKbError('KB_INVALID_ORIGIN', `Invalid fact origin: ${String(origin)}`);
  }
  if (!CATEGORY_SET.has(input.category)) {
    throw new CandidateKbError('KB_INVALID_CATEGORY', `Invalid fact category: ${String(input.category)}`);
  }
  const fieldKey = typeof input.field_key === 'string' && input.field_key.trim()
    ? input.field_key.trim()
    : input.category;

  // AI confidence MUST never auto-verify facts.
  const verificationStatus = origin === 'ai_extracted'
    ? 'pending_review'
    : (STATUS_SET.has(input.verification_status) ? input.verification_status : 'pending_review');

  const value = input.value;
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    throw new CandidateKbError('KB_INVALID_FACT', 'Fact value must be non-empty.');
  }
  scanForSensitiveKeys({ [fieldKey]: value }, 'fact');

  const factId = input.fact_id ?? computeFactId({
    category: input.category,
    fieldKey,
    value,
    sourceDocument: input.source_document,
    sourceLocation: input.source_location ?? '',
  });

  if (kb.facts.some((f) => f.fact_id === factId)) {
    return { added: false, duplicate: true, contradiction: null, fact: kb.facts.find((f) => f.fact_id === factId) };
  }

  // Exact normalized value dedup within same category+field_key+source_document.
  const valueNorm = normalizeText(typeof value === 'string' ? value : JSON.stringify(value));
  const sameDocDup = kb.facts.find(
    (f) => f.category === input.category
      && normalizeText(f.field_key) === normalizeText(fieldKey)
      && normalizeText(f.source_document) === normalizeText(input.source_document)
      && normalizeText(typeof f.value === 'string' ? f.value : JSON.stringify(f.value)) === valueNorm,
  );
  if (sameDocDup) {
    return { added: false, duplicate: true, contradiction: null, fact: sameDocDup };
  }

  // Contradiction detection: same singular category+field_key with a DIFFERENT value.
  let contradiction = null;
  const isSingularField = fieldKey !== input.category && /^(?:personal\.|education\.cgpa|education\.graduation|experience\.years|preference\.|eligibility\.)/i.test(fieldKey);
  if (isSingularField) {
    const conflicts = kb.facts.filter(
      (f) => f.verification_status !== 'rejected'
        && f.category === input.category
        && normalizeText(f.field_key) === normalizeText(fieldKey)
        && normalizeText(typeof f.value === 'string' ? f.value : JSON.stringify(f.value)) !== valueNorm,
    );
    if (conflicts.length > 0) {
      contradiction = {
        warning_id: `warn-${sha256Hex(`${fieldKey}\0${factId}\0${conflicts.map((c) => c.fact_id).join(',')}`).slice(0, 10)}`,
        kind: 'contradiction',
        field_key: fieldKey,
        existing_fact_ids: conflicts.map((c) => c.fact_id),
        new_fact_id: factId,
        message: `Conflicting values for "${fieldKey}": existing=${JSON.stringify(conflicts[0].value)} (${conflicts[0].source_document}) vs new=${JSON.stringify(value)} (${input.source_document}).`,
        created_at: ts,
        resolved: false,
      };
      kb.warnings.push(contradiction);
    }
  }

  const fact = {
    fact_id: factId,
    category: input.category,
    field_key: fieldKey,
    value,
    source_document: basename(String(input.source_document)),
    source_location: String(input.source_location || 'unspecified'),
    supporting_excerpt: String(input.supporting_excerpt || '').slice(0, 600),
    confidence: typeof input.confidence === 'number' && Number.isFinite(input.confidence)
      ? Math.min(1, Math.max(0, input.confidence))
      : (origin === 'user_manual' ? 1 : 0.5),
    verification_status: verificationStatus,
    origin,
    created_at: ts,
    updated_at: ts,
    history: [
      {
        at: ts,
        action: 'created',
        status: verificationStatus,
        note: origin === 'ai_extracted' ? 'AI-extracted fact awaiting human review.' : 'Imported/recorded.',
      },
    ],
  };

  kb.facts.push(fact);
  return { added: true, duplicate: false, contradiction, fact };
}

/**
 * Transition a fact's verification status and/or record a user-confirmed edit.
 */
export function reviewFact(kb, factId, { status, value, note = '' } = {}) {
  const fact = kb.facts.find((f) => f.fact_id === factId);
  if (!fact) {
    throw new CandidateKbError('KB_FACT_NOT_FOUND', `Fact not found: ${factId}`);
  }
  const ts = nowIso();
  const prevStatus = fact.verification_status;
  const prevValue = fact.value;

  if (value !== undefined) {
    if (value === null || (typeof value === 'string' && !value.trim())) {
      throw new CandidateKbError('KB_INVALID_FACT', 'Updated fact value must be non-empty.');
    }
    scanForSensitiveKeys({ [fact.field_key]: value }, 'fact');
    fact.value = value;
  }

  if (status !== undefined) {
    if (!STATUS_SET.has(status)) {
      throw new CandidateKbError('KB_INVALID_STATUS', `Invalid verification_status: ${String(status)}`);
    }
    fact.verification_status = status;
  }

  fact.updated_at = ts;
  fact.history.push({
    at: ts,
    action: value !== undefined ? 'edited' : 'reviewed',
    previous_status: prevStatus,
    status: fact.verification_status,
    ...(value !== undefined ? { previous_value: prevValue } : {}),
    note: note || (value !== undefined ? 'User-confirmed correction.' : `Status updated to ${fact.verification_status}.`),
  });

  // Sync resolved warnings if this fact was part of a contradiction and is now resolved.
  if (fact.verification_status === 'verified' || fact.verification_status === 'rejected') {
    for (const w of kb.warnings) {
      if (w.new_fact_id === factId || w.existing_fact_ids?.includes(factId)) {
        if (fact.verification_status === 'rejected') w.resolved = true;
      }
    }
  }

  // Materialize verified personal/skill/preference facts into top-level summary entities.
  if (fact.verification_status === 'verified') {
    applyVerifiedFactToEntities(kb, fact);
  }
  if (fact.verification_status === 'rejected') {
    removeFactFromEntities(kb, fact.fact_id);
  }
  kb.updated_at = ts;
  return fact;
}

function applyVerifiedFactToEntities(kb, fact) {
  const fk = fact.field_key;
  if (fact.category === 'personal') {
    if (fk === 'personal.fullName') kb.personal.fullName = String(fact.value);
    else if (fk === 'personal.email') kb.personal.email = String(fact.value);
    else if (fk === 'personal.phone') kb.personal.phone = String(fact.value);
    else if (fk === 'personal.city') kb.personal.city = String(fact.value);
    else if (fk === 'personal.country') kb.personal.country = String(fact.value);
    else if (fk === 'personal.preferredContact') kb.personal.preferredContact = String(fact.value);
    else if (fk === 'personal.links.github') kb.personal.links.github = String(fact.value);
    else if (fk === 'personal.links.linkedin') kb.personal.links.linkedin = String(fact.value);
    else if (fk === 'personal.links.portfolio') kb.personal.links.portfolio = String(fact.value);
  } else if (fact.category === 'skill') {
    const skillName = typeof fact.value === 'string' ? fact.value : String(fact.value?.name ?? '');
    if (!skillName) return;
    const existing = kb.skills.find((s) => normalizeText(s.name) === normalizeText(skillName));
    if (existing) {
      if (!existing.evidenceIds.includes(fact.fact_id)) existing.evidenceIds.push(fact.fact_id);
      existing.lastVerifiedAt = fact.updated_at;
    } else {
      kb.skills.push({
        id: `skill-${sha256Hex(normalizeText(skillName)).slice(0, 8)}`,
        name: skillName,
        category: typeof fact.value === 'object' && fact.value?.category ? String(fact.value.category) : 'technical',
        proficiency: typeof fact.value === 'object' && fact.value?.proficiency ? String(fact.value.proficiency) : 'verified',
        evidenceIds: [fact.fact_id],
        lastVerifiedAt: fact.updated_at,
      });
    }
  } else if (fact.category === 'education') {
    if (!kb.education.some((e) => e.factIds?.includes(fact.fact_id))) {
      kb.education.push({
        id: `edu-${fact.fact_id.slice(5)}`,
        institution: typeof fact.value === 'object' ? (fact.value.institution ?? null) : String(fact.value),
        degree: typeof fact.value === 'object' ? (fact.value.degree ?? null) : null,
        fieldOfStudy: typeof fact.value === 'object' ? (fact.value.fieldOfStudy ?? null) : null,
        startDate: typeof fact.value === 'object' ? (fact.value.startDate ?? null) : null,
        expectedGraduation: typeof fact.value === 'object' ? (fact.value.expectedGraduation ?? null) : null,
        cgpa: typeof fact.value === 'object' ? (fact.value.cgpa ?? null) : null,
        coursework: typeof fact.value === 'object' && Array.isArray(fact.value.coursework) ? fact.value.coursework : [],
        factIds: [fact.fact_id],
      });
    }
  } else if (fact.category === 'experience') {
    if (!kb.experience.some((e) => e.factIds?.includes(fact.fact_id))) {
      kb.experience.push({
        id: `exp-${fact.fact_id.slice(5)}`,
        company: typeof fact.value === 'object' ? (fact.value.company ?? null) : null,
        role: typeof fact.value === 'object' ? (fact.value.role ?? null) : String(fact.value),
        employmentType: typeof fact.value === 'object' ? (fact.value.employmentType ?? null) : null,
        dates: typeof fact.value === 'object' ? (fact.value.dates ?? null) : null,
        responsibilities: typeof fact.value === 'object' && Array.isArray(fact.value.responsibilities) ? fact.value.responsibilities : [String(typeof fact.value === 'string' ? fact.value : (fact.value.summary ?? ''))].filter(Boolean),
        achievements: typeof fact.value === 'object' && Array.isArray(fact.value.achievements) ? fact.value.achievements : [],
        technologies: typeof fact.value === 'object' && Array.isArray(fact.value.technologies) ? fact.value.technologies : [],
        verifiedMetrics: typeof fact.value === 'object' && Array.isArray(fact.value.verifiedMetrics) ? fact.value.verifiedMetrics : [],
        factIds: [fact.fact_id],
      });
    }
  } else if (fact.category === 'project') {
    if (!kb.projects.some((p) => p.factIds?.includes(fact.fact_id))) {
      kb.projects.push({
        id: `proj-${fact.fact_id.slice(5)}`,
        name: typeof fact.value === 'object' ? (fact.value.name ?? String(fact.value.description ?? 'project')) : String(fact.value),
        description: typeof fact.value === 'object' ? (fact.value.description ?? null) : String(fact.value),
        problemSolved: typeof fact.value === 'object' ? (fact.value.problemSolved ?? null) : null,
        architecture: typeof fact.value === 'object' ? (fact.value.architecture ?? null) : null,
        techStack: typeof fact.value === 'object' && Array.isArray(fact.value.techStack) ? fact.value.techStack : [],
        features: typeof fact.value === 'object' && Array.isArray(fact.value.features) ? fact.value.features : [],
        repoUrl: typeof fact.value === 'object' ? (fact.value.repoUrl ?? null) : null,
        deployUrl: typeof fact.value === 'object' ? (fact.value.deployUrl ?? null) : null,
        measurableResults: typeof fact.value === 'object' && Array.isArray(fact.value.measurableResults) ? fact.value.measurableResults : [],
        factIds: [fact.fact_id],
      });
    }
  } else if (fact.category === 'certification') {
    if (!kb.certifications.some((c) => c.factIds?.includes(fact.fact_id))) {
      kb.certifications.push({
        id: `cert-${fact.fact_id.slice(5)}`,
        name: typeof fact.value === 'object' ? (fact.value.name ?? '') : String(fact.value),
        issuer: typeof fact.value === 'object' ? (fact.value.issuer ?? null) : null,
        date: typeof fact.value === 'object' ? (fact.value.date ?? null) : null,
        credentialUrl: typeof fact.value === 'object' ? (fact.value.credentialUrl ?? null) : null,
        verificationStatus: 'verified',
        factIds: [fact.fact_id],
      });
    }
  } else if (fact.category === 'open_source') {
    if (!kb.openSource.some((o) => o.factIds?.includes(fact.fact_id))) {
      kb.openSource.push({
        id: `oss-${fact.fact_id.slice(5)}`,
        repository: typeof fact.value === 'object' ? (fact.value.repository ?? '') : String(fact.value),
        role: typeof fact.value === 'object' ? (fact.value.role ?? null) : null,
        description: typeof fact.value === 'object' ? (fact.value.description ?? null) : String(fact.value),
        url: typeof fact.value === 'object' ? (fact.value.url ?? null) : null,
        contributions: typeof fact.value === 'object' && Array.isArray(fact.value.contributions) ? fact.value.contributions : [],
        factIds: [fact.fact_id],
      });
    }
  } else if (fact.category === 'achievement') {
    if (!kb.achievements.some((a) => a.factIds?.includes(fact.fact_id))) {
      kb.achievements.push({
        id: `ach-${fact.fact_id.slice(5)}`,
        title: typeof fact.value === 'object' ? (fact.value.title ?? String(fact.value.description ?? '')) : String(fact.value),
        description: typeof fact.value === 'object' ? (fact.value.description ?? null) : String(fact.value),
        date: typeof fact.value === 'object' ? (fact.value.date ?? null) : null,
        metric: typeof fact.value === 'object' ? (fact.value.metric ?? null) : null,
        factIds: [fact.fact_id],
      });
    }
  }
}

function removeFactFromEntities(kb, factId) {
  kb.skills = kb.skills
    .map((s) => ({ ...s, evidenceIds: s.evidenceIds.filter((id) => id !== factId) }))
    .filter((s) => s.evidenceIds.length > 0);
  for (const key of ['education', 'experience', 'projects', 'openSource', 'certifications', 'achievements']) {
    kb[key] = kb[key].filter((entry) => !(entry.factIds?.length === 1 && entry.factIds[0] === factId));
  }
}

// ---------------------------------------------------------------------------
// Migration from v1 `data/career-profile.yml`
// ---------------------------------------------------------------------------
export function migrateV1ToV2(v1) {
  const kb = createEmptyKnowledgeBase();
  const mapStatus = (s) => (s === 'verified' ? 'verified' : 'pending_review');

  const cand = v1?.candidate ?? {};
  if (cand.name) addFact(kb, { category: 'personal', field_key: 'personal.fullName', value: cand.name, source_document: 'career-profile.yml', source_location: 'candidate.name', supporting_excerpt: String(cand.name), verification_status: 'pending_review', origin: 'migrated_v1' });
  if (cand.email) addFact(kb, { category: 'personal', field_key: 'personal.email', value: cand.email, source_document: 'career-profile.yml', source_location: 'candidate.email', supporting_excerpt: String(cand.email), verification_status: 'pending_review', origin: 'migrated_v1' });

  const migrateList = (arr, category) => {
    for (const item of (Array.isArray(arr) ? arr : [])) {
      const ev = item.evidence ?? {};
      const res = addFact(kb, {
        category,
        field_key: `${category}.${item.id}`,
        value: item.text ?? item.label,
        source_document: ev.source || 'career-profile.yml',
        source_location: ev.line ? `line ${ev.line}` : 'v1',
        supporting_excerpt: ev.quote || String(item.text ?? item.label ?? ''),
        confidence: item.review_status === 'verified' ? 1 : 0.7,
        verification_status: mapStatus(item.review_status),
        origin: 'migrated_v1',
      });
      if (res.fact.verification_status === 'verified') applyVerifiedFactToEntities(kb, res.fact);
    }
  };

  migrateList(v1?.skills, 'skill');
  migrateList(v1?.certifications, 'certification');
  for (const [k, cat] of [['experiences', 'experience'], ['projects', 'project'], ['education', 'education']]) {
    for (const entry of (Array.isArray(v1?.[k]) ? v1[k] : [])) {
      migrateList(entry.facts ?? [], cat);
    }
  }
  return kb;
}

// ---------------------------------------------------------------------------
// Completeness, verified-only export & Phase 1C evaluator projection
// ---------------------------------------------------------------------------
export function checkCompleteness(kb) {
  const counts = {
    total_facts: kb.facts.length,
    pending_review: 0,
    verified: 0,
    rejected: 0,
    needs_update: 0,
  };
  for (const f of kb.facts) counts[f.verification_status] = (counts[f.verification_status] ?? 0) + 1;

  const missingSections = [];
  if (!kb.personal.fullName) missingSections.push('personal.fullName');
  if (!kb.personal.email) missingSections.push('personal.email');
  if (!kb.personal.city && !kb.personal.country) missingSections.push('personal.location');
  if (kb.education.length === 0) missingSections.push('education');
  if (kb.experience.length === 0) missingSections.push('experience');
  if (kb.projects.length === 0) missingSections.push('projects');
  if (kb.skills.length === 0) missingSections.push('skills');
  if (kb.preferences.preferredRoles.length === 0) missingSections.push('preferences.preferredRoles');

  return {
    schema_version: kb.schema_version,
    counts,
    sources_count: kb.sources.length,
    open_warnings: kb.warnings.filter((w) => !w.resolved).length,
    missing_sections: missingSections,
    ready_for_tailoring: counts.verified > 0 && missingSections.length <= 2,
  };
}

/**
 * Export clean profile for CVs, cover letters, and application answers.
 * Rejected facts are ALWAYS excluded. Pending facts are excluded by default.
 */
export function exportProfile(kb, { includePending = false } = {}) {
  const allowedStatuses = includePending ? new Set(['verified', 'pending_review']) : new Set(['verified']);
  const facts = kb.facts
    .filter((f) => allowedStatuses.has(f.verification_status))
    .map((f) => ({
      fact_id: f.fact_id,
      category: f.category,
      field_key: f.field_key,
      value: f.value,
      source_document: f.source_document,
      source_location: f.source_location,
      supporting_excerpt: f.supporting_excerpt,
      verification_status: f.verification_status,
    }));

  return {
    schema_version: kb.schema_version,
    exported_at: nowIso(),
    include_pending: includePending,
    personal: kb.personal,
    education: kb.education,
    experience: kb.experience,
    projects: kb.projects,
    openSource: kb.openSource,
    skills: kb.skills,
    certifications: kb.certifications,
    achievements: kb.achievements,
    preferences: kb.preferences,
    facts,
  };
}

/**
 * Project verified KB facts into Phase 1C `lib/job-evaluator.mjs` input shape.
 */
export function toEvaluatorProfile(kb, { yearsExperience = 0, excludedSkills = [] } = {}) {
  const verifiedSkills = kb.facts
    .filter((f) => f.category === 'skill' && f.verification_status === 'verified')
    .map((f) => ({
      id: f.fact_id,
      name: typeof f.value === 'string' ? f.value : String(f.value?.name ?? ''),
      level: typeof f.value === 'object' && f.value?.proficiency === 'partial' ? 'partial' : 'direct',
      evidence: f.supporting_excerpt || String(f.value),
    }))
    .filter((s) => s.name);

  const location = [kb.personal.city, kb.personal.country].filter(Boolean).join(', ') || 'unknown';
  const edu = kb.education[0]
    ? [kb.education[0].degree, kb.education[0].institution].filter(Boolean).join(', ')
    : null;

  return {
    id: kb.personal.fullName ? kb.personal.fullName.toLowerCase().replace(/[^a-z0-9]+/g, '-') : 'candidate',
    label: kb.personal.fullName || 'Candidate',
    location,
    yearsExperience,
    education: edu,
    workAuthorization: {
      authorizedCountries: kb.preferences.workAuthorization.authorizedCountries,
      notAuthorizedCountries: kb.preferences.workAuthorization.notAuthorizedCountries,
      requiresSponsorship: kb.preferences.workAuthorization.requiresSponsorship,
    },
    skills: verifiedSkills,
    excludedSkills,
  };
}

// ---------------------------------------------------------------------------
// Optional local semantic retrieval via `nomic-embed-text:latest`
// ---------------------------------------------------------------------------
function cosineSimilarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export async function semanticSearchFacts(kb, query, {
  client,
  model = 'nomic-embed-text:latest',
  topK = 5,
  includePending = false,
  maxChunkChars = 4500, // comfortably under nomic-embed-text's 2,048-tok native ctx
} = {}) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new CandidateKbError('KB_INVALID_QUERY', 'Semantic search query must be non-empty.');
  }
  const allowed = includePending ? new Set(['verified', 'pending_review']) : new Set(['verified']);
  const candidates = kb.facts.filter((f) => allowed.has(f.verification_status));
  if (candidates.length === 0) return [];

  const ollama = client ?? createOllamaClient({ model });
  const texts = [
    query.trim().slice(0, maxChunkChars),
    ...candidates.map((f) => {
      const val = typeof f.value === 'string' ? f.value : JSON.stringify(f.value);
      return `${f.category}: ${val} | ${f.supporting_excerpt}`.slice(0, maxChunkChars);
    }),
  ];

  // Batch safely in small sequential groups to stay well under memory limits.
  const queryEmbed = await ollama.embed({ model, input: texts[0] });
  const queryVec = queryEmbed.embeddings[0];
  const scored = [];
  const batchSize = 8;
  for (let i = 1; i < texts.length; i += batchSize) {
    const slice = texts.slice(i, i + batchSize);
    const res = await ollama.embed({ model, input: slice });
    for (let j = 0; j < res.embeddings.length; j++) {
      const fact = candidates[i - 1 + j];
      scored.push({
        fact_id: fact.fact_id,
        category: fact.category,
        value: fact.value,
        verification_status: fact.verification_status,
        source_document: fact.source_document,
        source_location: fact.source_location,
        score: Math.round(cosineSimilarity(queryVec, res.embeddings[j]) * 1e6) / 1e6,
      });
    }
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, topK);
}

export function isAbsolutePath(p) {
  return isAbsolute(p);
}
