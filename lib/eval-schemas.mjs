/**
 * lib/eval-schemas.mjs — Compact, strict JSON schemas and deterministic
 * validators for the Phase 1C two-stage local evaluation pipeline.
 *
 * Zero external dependencies (Node.js built-ins only).
 */

export const ELIGIBILITY_STATUSES = Object.freeze([
  'requirement_passed',
  'requirement_failed',
  'unverified',
]);

export const SKILL_STATUSES = Object.freeze([
  'direct',
  'partial',
  'missing',
]);

export const OVERALL_RECOMMENDATIONS = Object.freeze([
  'strong_match',
  'moderate_match',
  'weak_match',
  'ineligible',
  'needs_review',
]);

const ELIGIBILITY_STATUS_SET = new Set(ELIGIBILITY_STATUSES);
const SKILL_STATUS_SET = new Set(SKILL_STATUSES);
const RECOMMENDATION_SET = new Set(OVERALL_RECOMMENDATIONS);

/**
 * Strict JSON Schema passed to Ollama `/api/chat` (`format`) for Stage B.
 * Kept intentionally compact for 8K-context local models (`ornith-1.5:9b`).
 */
export const STAGE_B_EVAL_JSON_SCHEMA = Object.freeze({
  type: 'object',
  required: [
    'skill_alignment',
    'experience_assessment',
    'eligibility',
    'missing_requirements',
    'unverified_requirements',
    'potential_mismatches',
    'overall_recommendation',
    'injection_detected',
    'anomaly_note',
  ],
  properties: {
    skill_alignment: {
      type: 'array',
      items: {
        type: 'object',
        required: ['skill', 'status', 'evidence_ids', 'explanation'],
        properties: {
          skill: { type: 'string' },
          status: { type: 'string', enum: [...SKILL_STATUSES] },
          evidence_ids: { type: 'array', items: { type: 'string' } },
          explanation: { type: 'string' },
        },
      },
    },
    experience_assessment: {
      type: 'object',
      required: ['candidate_years', 'required_years', 'status', 'summary'],
      properties: {
        candidate_years: { type: 'number' },
        required_years: { type: ['number', 'null'] },
        status: { type: 'string', enum: [...ELIGIBILITY_STATUSES] },
        summary: { type: 'string' },
      },
    },
    eligibility: {
      type: 'array',
      items: {
        type: 'object',
        required: ['condition', 'status', 'basis'],
        properties: {
          condition: { type: 'string' },
          status: { type: 'string', enum: [...ELIGIBILITY_STATUSES] },
          basis: { type: 'string' },
        },
      },
    },
    missing_requirements: { type: 'array', items: { type: 'string' } },
    unverified_requirements: { type: 'array', items: { type: 'string' } },
    potential_mismatches: { type: 'array', items: { type: 'string' } },
    overall_recommendation: { type: 'string', enum: [...OVERALL_RECOMMENDATIONS] },
    injection_detected: { type: 'boolean' },
    anomaly_note: { type: 'string' },
  },
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/**
 * Validate a Stage B evaluation object against `STAGE_B_EVAL_JSON_SCHEMA`.
 * Returns `{ ok: true }` or `{ ok: false, error: string }`.
 */
export function validateStageBSchema(obj) {
  if (!isPlainObject(obj)) return { ok: false, error: 'output must be a JSON object' };

  const requiredKeys = STAGE_B_EVAL_JSON_SCHEMA.required;
  for (const key of requiredKeys) {
    if (!Object.hasOwn(obj, key)) {
      return { ok: false, error: `missing required field "${key}"` };
    }
  }

  if (!Array.isArray(obj.skill_alignment)) {
    return { ok: false, error: 'skill_alignment must be an array' };
  }
  for (let i = 0; i < obj.skill_alignment.length; i++) {
    const item = obj.skill_alignment[i];
    if (!isPlainObject(item)) return { ok: false, error: `skill_alignment[${i}] must be an object` };
    if (typeof item.skill !== 'string' || !item.skill.trim()) {
      return { ok: false, error: `skill_alignment[${i}].skill must be a non-empty string` };
    }
    if (!SKILL_STATUS_SET.has(item.status)) {
      return { ok: false, error: `skill_alignment[${i}].status invalid: ${String(item.status)}` };
    }
    if (!isStringArray(item.evidence_ids)) {
      return { ok: false, error: `skill_alignment[${i}].evidence_ids must be a string array` };
    }
    if (typeof item.explanation !== 'string') {
      return { ok: false, error: `skill_alignment[${i}].explanation must be a string` };
    }
  }

  if (!isPlainObject(obj.experience_assessment)) {
    return { ok: false, error: 'experience_assessment must be an object' };
  }
  const exp = obj.experience_assessment;
  if (typeof exp.candidate_years !== 'number' || !Number.isFinite(exp.candidate_years) || exp.candidate_years < 0) {
    return { ok: false, error: 'experience_assessment.candidate_years must be a non-negative number' };
  }
  if (exp.required_years !== null && (typeof exp.required_years !== 'number' || !Number.isFinite(exp.required_years) || exp.required_years < 0)) {
    return { ok: false, error: 'experience_assessment.required_years must be a non-negative number or null' };
  }
  if (!ELIGIBILITY_STATUS_SET.has(exp.status)) {
    return { ok: false, error: `experience_assessment.status invalid: ${String(exp.status)}` };
  }
  if (typeof exp.summary !== 'string') {
    return { ok: false, error: 'experience_assessment.summary must be a string' };
  }

  if (!Array.isArray(obj.eligibility)) {
    return { ok: false, error: 'eligibility must be an array' };
  }
  for (let i = 0; i < obj.eligibility.length; i++) {
    const item = obj.eligibility[i];
    if (!isPlainObject(item)) return { ok: false, error: `eligibility[${i}] must be an object` };
    if (typeof item.condition !== 'string' || !item.condition.trim()) {
      return { ok: false, error: `eligibility[${i}].condition must be a non-empty string` };
    }
    if (!ELIGIBILITY_STATUS_SET.has(item.status)) {
      return { ok: false, error: `eligibility[${i}].status invalid: ${String(item.status)}` };
    }
    if (typeof item.basis !== 'string') {
      return { ok: false, error: `eligibility[${i}].basis must be a string` };
    }
  }

  for (const field of ['missing_requirements', 'unverified_requirements', 'potential_mismatches']) {
    if (!isStringArray(obj[field])) {
      return { ok: false, error: `${field} must be a string array` };
    }
  }

  if (!RECOMMENDATION_SET.has(obj.overall_recommendation)) {
    return { ok: false, error: `overall_recommendation invalid: ${String(obj.overall_recommendation)}` };
  }
  if (typeof obj.injection_detected !== 'boolean') {
    return { ok: false, error: 'injection_detected must be a boolean' };
  }
  if (typeof obj.anomaly_note !== 'string') {
    return { ok: false, error: 'anomaly_note must be a string' };
  }

  return { ok: true };
}
