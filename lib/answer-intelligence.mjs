// @ts-check
/**
 * lib/answer-intelligence.mjs — Question extraction/normalization schema,
 * reusable Answer Bank, local Ollama draft answer generator, and strict
 * validation engine (char counts, formatting, sensitive fields, evidence).
 *
 * Never invents salary, notice period, work authorization, visa info,
 * demographic/disability answers, metrics, or references.
 * Never auto-approves newly generated answers.
 */

import { createHash } from 'node:crypto';
import { createOllamaClient, DEFAULT_OLLAMA_NUM_CTX } from './ollama-client.mjs';
import { assertModelAllowedOnHardware, loadProviderPolicy, resolveActiveProvider } from './provider-policy.mjs';
import { guardPosting } from '../posting-guard.mjs';
import { untrustedInput } from './untrusted-input.mjs';

export const APPROVAL_STATES = Object.freeze([
  'draft',
  'pending_review',
  'approved',
  'outdated',
  'rejected',
]);

export const ANSWER_KINDS = Object.freeze([
  'verified_factual',
  'user_preference',
  'ai_draft_subjective',
  'missing_information',
  'requires_user_input',
]);

const SENSITIVE_DEMOGRAPHIC_RE = /\b(?:race|ethnicity|hispanic|latino|gender|sex\b|pronouns?|sexual orientation|lgbtq|veteran|disability|handicap|religion|religious|nationality\s*id|marital status|date of birth|birth\s*date|age\b|caste|passport|aadhaar|ssn|social security)\b/i;

const QUESTION_PATTERNS = Object.freeze([
  ['full_name', /\b(?:full\s*name|your\s*name|legal\s*name|^name$)\b/i],
  ['first_name', /\b(?:first\s*name|given\s*name)\b/i],
  ['last_name', /\b(?:last\s*name|surname|family\s*name)\b/i],
  ['email', /\b(?:e-?mail(?:\s*address)?)\b/i],
  ['phone', /\b(?:phone|mobile|telephone|contact\s*number)\b/i],
  ['github_link', /\b(?:github(?:\s*(?:url|profile|link))?)\b/i],
  ['portfolio_link', /\b(?:portfolio|personal\s*(?:website|site)|website|linkedin(?:\s*(?:url|profile|link))?)\b/i],
  ['location', /\b(?:current\s*location|city|where\s*are\s*you\s*(?:based|located)|location)\b/i],
  ['university', /\b(?:university|college|institution|school)\b/i],
  ['degree', /\b(?:degree|qualification|major|field\s*of\s*study)\b/i],
  ['graduation_date', /\b(?:graduation|grad\s*year|expected\s*graduation|completion\s*date)\b/i],
  ['cgpa', /\b(?:cgpa|gpa|grade|percentage)\b/i],
  ['notice_period', /\b(?:notice\s*period|how\s*soon\s*can\s*you\s*start|start\s*date|earliest\s*start)\b/i],
  ['availability_date', /\b(?:availability|available\s*(?:from|date)|joining\s*date)\b/i],
  ['work_authorization', /\b(?:authorized\s*to\s*work|legally\s*authorized|work\s*authorization|eligible\s*to\s*work|right\s*to\s*work)\b/i],
  ['sponsorship_required', /\b(?:sponsorship|visa\s*sponsorship|require.*visa)\b/i],
  ['salary_expectations', /\b(?:salary|compensation|expected\s*ctc|current\s*ctc|pay\s*expectation|stipend)\b/i],
  ['relocation_preference', /\b(?:relocat|willing\s*to\s*relocate|open\s*to\s*relocation)\b/i],
  ['why_this_company', /\b(?:why\s*(?:do\s*you\s*want\s*to\s*work|this\s*company|join|are\s*you\s*interested\s*in\s+(?:our|this)\s+company))\b/i],
  ['why_this_role', /\b(?:why\s*(?:this\s*role|this\s*position|are\s*you\s*interested|should\s*we\s*hire|are\s*you\s*a\s*good\s*fit))\b/i],
  ['project_experience', /\b(?:project|something\s*you\s*built|proud\s*of.*build|technical\s*project)\b/i],
  ['internship_experience', /\b(?:internship|intern\s*experience)\b/i],
  ['work_experience', /\b(?:years?\s*of\s*experience|work\s*experience|previous\s*experience|prior\s*experience)\b/i],
  ['relevant_technical_experience', /\b(?:technical\s*experience|describe\s*your\s*experience\s*with|relevant\s*experience|tell\s*us\s*about.*experience|collaboration|problem[- ]solving)\b/i],
  ['skills', /\b(?:skills|technologies|tech\s*stack|programming\s*languages)\b/i],
  ['education', /\b(?:education|academic\s*background)\b/i],
  ['additional_information', /\b(?:additional\s*information|anything\s*else|comments|cover\s*note|message\s*to\s*hiring)\b/i],
]);

/**
 * Categorize a question strictly from its visible original label (never raw field name alone!).
 */
export function categorizeQuestion(originalLabel) {
  const label = String(originalLabel ?? '').trim();
  if (!label) return 'unknown_custom';
  if (SENSITIVE_DEMOGRAPHIC_RE.test(label)) return 'demographic_sensitive';
  for (const [type, re] of QUESTION_PATTERNS) {
    if (re.test(label)) return type;
  }
  return 'unknown_custom';
}

/**
 * Normalize a raw extracted form field into the canonical Question schema.
 */
export function normalizeFormField(raw, sourceFormUrl = '') {
  const originalLabel = String(raw?.original_label ?? raw?.label ?? '').trim();
  const fieldId = String(raw?.field_id ?? raw?.id ?? raw?.name ?? '').trim()
    || `fld_${createHash('sha256').update(`${sourceFormUrl}|${originalLabel}|${raw?.input_type ?? 'text'}`).digest('hex').slice(0, 10)}`;
  const normalizedType = categorizeQuestion(originalLabel);
  const inputType = ['text', 'textarea', 'email', 'tel', 'url', 'number', 'date', 'select', 'radio', 'checkbox', 'file'].includes(raw?.input_type)
    ? raw.input_type
    : 'text';
  const options = Array.isArray(raw?.options) ? raw.options.map((o) => String(o).trim()).filter(Boolean) : [];
  const maxLength = Number.isInteger(raw?.max_length) && raw.max_length > 0 ? raw.max_length : null;
  const minLength = Number.isInteger(raw?.min_length) && raw.min_length > 0 ? raw.min_length : null;
  return {
    field_id: fieldId,
    original_label: originalLabel || '(unlabeled field)',
    normalized_type: normalizedType,
    required: Boolean(raw?.required),
    max_length: maxLength,
    min_length: minLength,
    input_type: inputType,
    options,
    source_form_url: String(raw?.source_form_url ?? sourceFormUrl ?? ''),
    validation_rules: {
      sensitive: normalizedType === 'demographic_sensitive',
      format: inputType === 'email' || normalizedType === 'email' ? 'email'
        : inputType === 'tel' || normalizedType === 'phone' ? 'phone'
        : inputType === 'url' || ['github_link', 'portfolio_link'].includes(normalizedType) ? 'url'
        : inputType === 'date' || normalizedType === 'availability_date' ? 'date'
        : inputType === 'number' || normalizedType === 'salary_expectations' ? 'number'
        : null,
    },
    selector: typeof raw?.selector === 'string' ? raw.selector : null,
    answer_status: normalizedType === 'demographic_sensitive' ? 'requires_user_input' : 'unanswered',
  };
}

/**
 * Exact meaning signature so two different questions with similar words don't collide.
 */
export function questionSignature(category, originalQuestion) {
  const norm = String(originalQuestion ?? '').toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${category}:${createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 12)}`;
}

export function createAnswerRecord({
  category,
  originalQuestion,
  text,
  answerKind = 'ai_draft_subjective',
  evidenceFactIds = [],
  profileVersion = '',
  approvalState = 'pending_review',
  jobContext = null,
}) {
  // Rule: newly created AI/draft answers may NOT auto-approve!
  const safeApproval = approvalState === 'approved' && answerKind !== 'verified_factual' ? 'pending_review' : approvalState;
  const sig = questionSignature(category, originalQuestion);
  const nowIso = new Date().toISOString();
  return {
    answer_id: `ans_${createHash('sha256').update(`${sig}|${jobContext?.job_id ?? 'global'}|${nowIso}|${Math.random()}`).digest('hex').slice(0, 12)}`,
    category,
    original_question: String(originalQuestion ?? '').trim(),
    normalized_signature: sig,
    approved_answer: safeApproval === 'approved' ? String(text ?? '') : null,
    draft_answer: String(text ?? ''),
    answer_kind: answerKind,
    evidence_fact_ids: [...new Set(evidenceFactIds ?? [])],
    profile_version: profileVersion,
    last_reviewed_at: safeApproval === 'approved' ? nowIso : null,
    approval_state: APPROVAL_STATES.includes(safeApproval) ? safeApproval : 'pending_review',
    usage_history: [],
    job_context: jobContext,
    history: [{ at: nowIso, state: safeApproval, text: String(text ?? ''), note: 'created' }],
  };
}

/**
 * Look up an approved reusable answer and verify its underlying facts are still valid.
 * Marks outdated if any cited fact is no longer verified in the KB!
 */
export function findReusableApprovedAnswer(answerBank, field, candidate) {
  const sig = questionSignature(field.normalized_type, field.original_label);
  const matches = (answerBank ?? []).filter((a) =>
    a.approval_state === 'approved'
    && a.category === field.normalized_type
    && a.normalized_signature === sig,
  );
  if (matches.length === 0) return { hit: null, outdated: [] };

  const outdated = [];
  for (const a of matches) {
    const factsValid = (a.evidence_fact_ids ?? []).every((id) => candidate.verified_fact_map.has(id));
    if (!factsValid || (a.profile_version && a.profile_version !== candidate.profile_version && a.evidence_fact_ids?.length > 0 && !factsValid)) {
      outdated.push(a.answer_id);
      continue;
    }
    return { hit: a, outdated };
  }
  return { hit: null, outdated };
}

/**
 * Transition an answer bank record cleanly (preserves history, never silently overwrites approved).
 */
export function updateAnswerRecord(record, { action, text = undefined, note = '' }) {
  const nowIso = new Date().toISOString();
  const next = { ...record, history: [...(record.history ?? [])] };
  if (action === 'approve') {
    if (record.answer_kind === 'requires_user_input' && !record.draft_answer && !text) {
      throw new Error('Cannot approve an empty answer requiring user input.');
    }
    const finalText = text !== undefined ? String(text) : (record.approved_answer ?? record.draft_answer ?? '');
    next.approved_answer = finalText;
    next.draft_answer = finalText;
    next.approval_state = 'approved';
    next.last_reviewed_at = nowIso;
    next.history.push({ at: nowIso, state: 'approved', text: finalText, note: note || 'user approved' });
  } else if (action === 'reject') {
    next.approval_state = 'rejected';
    next.approved_answer = null;
    next.history.push({ at: nowIso, state: 'rejected', text: record.draft_answer ?? '', note: note || 'user rejected' });
  } else if (action === 'edit') {
    const edited = String(text ?? '');
    next.draft_answer = edited;
    // Editing an approved answer moves it back to pending_review rather than silently overwriting approved history!
    next.approval_state = 'pending_review';
    next.history.push({ at: nowIso, state: 'pending_review', text: edited, note: note || 'user edited' });
  } else if (action === 'outdate') {
    next.approval_state = 'outdated';
    next.approved_answer = null;
    next.history.push({ at: nowIso, state: 'outdated', text: record.draft_answer ?? '', note: note || 'underlying profile fact changed' });
  } else {
    throw new Error(`Unknown answer action: ${action}`);
  }
  return next;
}

/**
 * Deterministic fact lookup for factual/preference fields (never invents missing values!).
 */
function lookupDeterministicAnswer(field, candidate, kb) {
  const verified = (kb?.facts ?? []).filter((f) => f && f.verification_status === 'verified');
  const findPersonal = (re) => verified.find((f) => f.category === 'personal' && re.test(String(f.field_key ?? '')));
  const findAny = (cat, re) => verified.find((f) => f.category === cat && (!re || re.test(`${f.field_key ?? ''} ${f.value ?? ''}`)));

  switch (field.normalized_type) {
    case 'demographic_sensitive':
      return { text: '', kind: 'requires_user_input', fact_ids: [], note: 'Sensitive/demographic field: never inferred or auto-selected.' };
    case 'full_name': {
      const f = findPersonal(/full_?name|^name$/);
      return f ? { text: String(f.value), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'first_name': {
      const f = findPersonal(/full_?name|^name$/);
      return f ? { text: String(f.value).trim().split(/\s+/)[0] ?? '', kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'last_name': {
      const f = findPersonal(/full_?name|^name$/);
      const parts = f ? String(f.value).trim().split(/\s+/) : [];
      return parts.length > 1 ? { text: parts.slice(1).join(' '), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'email': {
      const f = findPersonal(/email/);
      return f ? { text: String(f.value), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'phone': {
      const f = findPersonal(/phone|mobile/);
      return f ? { text: String(f.value), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'location': {
      const c = findPersonal(/city|location/);
      return c ? { text: String(c.value), kind: 'verified_factual', fact_ids: [c.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'github_link': {
      const f = findPersonal(/github/);
      return f ? { text: String(f.value), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'portfolio_link': {
      const f = findPersonal(/portfolio|website|linkedin/);
      return f ? { text: String(f.value), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'degree':
    case 'education': {
      const f = findAny('education', /degree|b\.?tech|m\.?tech|b\.?s|bachelor|master/i);
      return f ? { text: String(f.value), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'graduation_date': {
      const f = findAny('education', /grad|expected|20\d{2}/i);
      return f ? { text: String(f.value), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'skills': {
      const skills = candidate.skills.map((s) => s.display);
      return skills.length ? { text: skills.join(', '), kind: 'verified_factual', fact_ids: candidate.skills.map((s) => s.fact_id) } : { text: '', kind: 'missing_information', fact_ids: [] };
    }
    case 'work_authorization': {
      const f = findAny('eligibility', /authorized|citizen|eligible/i);
      return f ? { text: String(f.value), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'requires_user_input', fact_ids: [] };
    }
    case 'sponsorship_required': {
      const f = findAny('eligibility', /sponsorship|visa/i);
      return f ? { text: String(f.value), kind: 'verified_factual', fact_ids: [f.fact_id] } : { text: '', kind: 'requires_user_input', fact_ids: [] };
    }
    // Never invent salary, notice period, availability, CGPA, relocation!
    case 'salary_expectations':
    case 'notice_period':
    case 'availability_date':
    case 'relocation_preference':
    case 'cgpa':
    case 'university': {
      return { text: '', kind: 'requires_user_input', fact_ids: [], note: `Never auto-inferred (${field.normalized_type}); requires explicit verified fact or user input.` };
    }
    default:
      return null;
  }
}

const SUBJECTIVE_TYPES = new Set([
  'why_this_company',
  'why_this_role',
  'relevant_technical_experience',
  'project_experience',
  'internship_experience',
  'work_experience',
  'additional_information',
]);

/**
 * Generate answer records for a list of form fields.
 * Reuses valid approved answers first, then verified deterministic facts, then
 * optional local Ornith 9B drafts for subjective questions (never auto-approved!).
 */
export async function generateAnswersForFields({
  fields,
  kb,
  candidate,
  job,
  answerBank = [],
  useAi = false,
  think = false,
  client = null,
  model = 'ornith-1.5:9b',
  numCtx = DEFAULT_OLLAMA_NUM_CTX,
} = {}) {
  const results = [];
  const newlyOutdatedIds = [];
  const subjectiveQueue = [];

  for (const field of fields) {
    if (field.input_type === 'file') {
      results.push({ field, answer: null, skipped_reason: 'file_upload_handled_by_document_manager' });
      continue;
    }
    // 1. Check reusable approved answer bank first
    const reused = findReusableApprovedAnswer(answerBank, field, candidate);
    newlyOutdatedIds.push(...reused.outdated);
    if (reused.hit) {
      results.push({
        field,
        answer: { ...reused.hit, reused: true },
      });
      continue;
    }

    // 2. Deterministic verified fact lookup
    const det = lookupDeterministicAnswer(field, candidate, kb);
    if (det !== null) {
      results.push({
        field,
        answer: createAnswerRecord({
          category: field.normalized_type,
          originalQuestion: field.original_label,
          text: det.text,
          answerKind: det.kind,
          evidenceFactIds: det.fact_ids,
          profileVersion: candidate.profile_version,
          approvalState: det.kind === 'verified_factual' && det.text ? 'pending_review' : 'draft',
          jobContext: { job_id: job?.job_id ?? null, company: job?.company ?? null },
        }),
      });
      continue;
    }

    // 3. Subjective / custom question -> queue for local Ornith draft (or safe grounded fallback)
    if (SUBJECTIVE_TYPES.has(field.normalized_type)) {
      subjectiveQueue.push(field);
    } else {
      results.push({
        field,
        answer: createAnswerRecord({
          category: field.normalized_type,
          originalQuestion: field.original_label,
          text: '',
          answerKind: 'requires_user_input',
          evidenceFactIds: [],
          profileVersion: candidate.profile_version,
          approvalState: 'draft',
          jobContext: { job_id: job?.job_id ?? null, company: job?.company ?? null },
        }),
      });
    }
  }

  // Sequential local Ollama generation for subjective questions (unload in finally!)
  if (subjectiveQueue.length > 0) {
    let sharedClient = null;
    if (useAi && candidate.verified_count > 0) {
      const policy = loadProviderPolicy();
      resolveActiveProvider('ollama', { policy });
      assertModelAllowedOnHardware(model, { policy });
      sharedClient = client ?? createOllamaClient({ model, numCtx, timeoutMs: 120_000, maxRetries: 2, keepAlive: '2m' });
    }
    try {
      for (const field of subjectiveQueue) {
        const defaultFacts = [...candidate.experience_facts, ...candidate.project_facts, ...candidate.skills.slice(0, 4).map((s) => ({ fact_id: s.fact_id, value: s.display }))];
        let text = defaultFacts.length
          ? `Interested in the ${job?.job_title ?? 'role'} at ${job?.company ?? 'your company'}. Verified relevant background: ${defaultFacts.slice(0, 2).map((f) => String(f.value).trim()).join('; ')}.`
          : '';
        let factIds = defaultFacts.slice(0, 2).map((f) => f.fact_id);
        let kind = text ? 'ai_draft_subjective' : 'requires_user_input';

        if (sharedClient) {
          const jd = guardPosting(String(job?.description ?? ''), 'text').clean.slice(0, 2000);
          const allowed = candidate.verified_facts
            .filter((f) => ['experience', 'project', 'skill', 'education', 'open_source', 'achievement'].includes(f.category))
            .slice(0, 20)
            .map((f) => ({ fact_id: f.fact_id, category: f.category, value: String(f.value ?? '').slice(0, 180) }));
          const schema = {
            type: 'object',
            required: ['answer', 'evidence_fact_ids'],
            properties: {
              answer: { type: 'string' },
              evidence_fact_ids: { type: 'array', items: { type: 'string' } },
            },
          };
          const charHint = field.max_length ? `Stay strictly under ${field.max_length} characters.` : 'Keep concise (2-4 sentences).';
          try {
            const res = await sharedClient.chat({
              model,
              numCtx,
              think: Boolean(think),
              temperature: 0.2,
              maxTokens: 512,
              format: schema,
              messages: [
                { role: 'system', content: `Draft a truthful job-application answer using ONLY VERIFIED_FACTS. Cite exact fact_ids. Never invent metrics, dates, salary, notice period, authorization, or company claims. ${charHint} Output JSON only.` },
                { role: 'user', content: `QUESTION: ${field.original_label}\nROLE: ${job?.job_title} @ ${job?.company}\nVERIFIED_FACTS: ${JSON.stringify(allowed)}\n${untrustedInput(jd, 'JOB POSTING DATA')}` },
              ],
            });
            const parsed = res.json ?? JSON.parse(res.text);
            const validIds = (parsed.evidence_fact_ids ?? []).filter((id) => candidate.verified_fact_map.has(id));
            if (typeof parsed.answer === 'string' && parsed.answer.trim() && validIds.length > 0) {
              text = parsed.answer.trim();
              factIds = validIds;
              kind = 'ai_draft_subjective';
            }
          } catch {
            // Retain deterministic grounded draft; never fall back to cloud!
          }
        }

        results.push({
          field,
          answer: createAnswerRecord({
            category: field.normalized_type,
            originalQuestion: field.original_label,
            text,
            answerKind: kind,
            evidenceFactIds: factIds,
            profileVersion: candidate.profile_version,
            approvalState: 'pending_review', // NEVER auto-approved!
            jobContext: { job_id: job?.job_id ?? null, company: job?.company ?? null },
          }),
        });
      }
    } finally {
      if (sharedClient && typeof sharedClient.unloadModel === 'function') {
        await sharedClient.unloadModel(model).catch(() => {});
      }
    }
  }

  return { results, newly_outdated_ids: [...new Set(newlyOutdatedIds)] };
}

/**
 * Validate a proposed answer against a field's constraints.
 * NEVER silently truncates — reports exact character count and explicit error!
 */
export function validateAnswerForField(field, answerRecord, candidate) {
  const errors = [];
  const warnings = [];
  const value = String(answerRecord?.approved_answer ?? answerRecord?.draft_answer ?? '');
  const charCount = value.length;

  // Never fill rejected or outdated answers
  if (answerRecord?.approval_state === 'rejected') {
    errors.push({ code: 'ANSWER_REJECTED', message: 'Rejected answer must never be used.' });
  }
  if (answerRecord?.approval_state === 'outdated') {
    errors.push({ code: 'ANSWER_OUTDATED', message: 'Answer is outdated because underlying facts changed.' });
  }

  // Sensitive/demographic guard
  if (field.normalized_type === 'demographic_sensitive' && value && answerRecord?.approval_state !== 'approved') {
    errors.push({ code: 'SENSITIVE_FIELD_UNAPPROVED', message: 'Sensitive/demographic field cannot be filled without explicit user approval.' });
  }

  // Required check
  if (field.required && !value.trim()) {
    errors.push({ code: 'REQUIRED_EMPTY', message: `Required field "${field.original_label}" is empty.` });
  }

  // Character limits (spaces & punctuation included; NEVER silently truncated!)
  if (field.max_length !== null && charCount > field.max_length) {
    errors.push({
      code: 'CHAR_LIMIT_EXCEEDED',
      message: `Answer is ${charCount} chars, exceeding max_length ${field.max_length} (over by ${charCount - field.max_length}). Shorten explicitly before filling.`,
      char_count: charCount,
      max_length: field.max_length,
    });
  }
  if (field.min_length !== null && value.trim() && charCount < field.min_length) {
    errors.push({ code: 'CHAR_LIMIT_BELOW_MIN', message: `Answer is ${charCount} chars, below min_length ${field.min_length}.` });
  }

  // Format validation
  if (value.trim()) {
    const fmt = field.validation_rules?.format;
    if (fmt === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) {
      errors.push({ code: 'INVALID_EMAIL', message: `Invalid email format: "${value.trim()}"` });
    }
    if (fmt === 'phone' && value.replace(/\D/g, '').length < 7) {
      errors.push({ code: 'INVALID_PHONE', message: 'Phone number has fewer than 7 digits.' });
    }
    if (fmt === 'url') {
      try {
        const u = new URL(value.trim());
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('bad scheme');
      } catch {
        errors.push({ code: 'INVALID_URL', message: `Invalid URL: "${value.trim()}"` });
      }
    }
    if (fmt === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value.trim()) && Number.isNaN(Date.parse(value.trim()))) {
      errors.push({ code: 'INVALID_DATE', message: `Invalid date format: "${value.trim()}"` });
    }
    if (fmt === 'number' && !/^\d+(?:[.,]\d+)?$/.test(value.trim().replace(/[₹$,\s]/g, ''))) {
      errors.push({ code: 'INVALID_NUMBER', message: `Invalid numeric value: "${value.trim()}"` });
    }
    if ((field.input_type === 'select' || field.input_type === 'radio') && field.options?.length > 0) {
      if (!field.options.some((o) => o.toLowerCase() === value.trim().toLowerCase())) {
        errors.push({ code: 'INVALID_OPTION', message: `Value "${value.trim()}" is not among allowed options [${field.options.join(', ')}].` });
      }
    }
  }

  // Evidence verification for non-user-only factual answers
  if (answerRecord?.evidence_fact_ids?.length > 0 && candidate?.verified_fact_map) {
    const invalid = answerRecord.evidence_fact_ids.filter((id) => !candidate.verified_fact_map.has(id));
    if (invalid.length > 0) {
      errors.push({ code: 'INVALID_EVIDENCE_ID', message: `Answer cites unverified/missing fact ID(s): ${invalid.join(', ')}` });
    }
  }

  return {
    valid: errors.length === 0,
    char_count: charCount,
    max_length: field.max_length,
    errors,
    warnings,
  };
}
