// @ts-check
/**
 * lib/match-scoring.mjs — Skill matching, configurable weighted scoring (sum=100),
 * evidence coverage, confidence calculation, and ranking recommendation categories.
 *
 * Guarantees:
 *   - Weights load from `config/matching.json` and MUST sum to exactly 100.
 *   - Related skills are NEVER presented as direct matches.
 *   - Project/coursework evidence is distinguished from professional/internship experience.
 *   - Zero double-counting of evidence in evidence_strength.
 *   - Unknown dimensions are excluded from denominator (never inflated or treated as 0).
 *   - LLM outputs never choose the final numeric score or override eligibility vetoes.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { classifyExperienceSource, compareSkills, normalizeSkill } from './skill-taxonomy.mjs';

export const DEFAULT_MATCHING_CONFIG_PATH = 'config/matching.json';

export const SKILL_MATCH_CLASSES = Object.freeze([
  'direct_match',
  'related_match',
  'partial_match',
  'no_evidence',
  'not_applicable',
  'unverified',
]);

export const RECOMMENDATION_CATEGORIES = Object.freeze([
  'excellent_match',
  'strong_match',
  'moderate_match',
  'weak_match',
  'needs_review',
  'not_eligible',
  'insufficient_profile_data',
]);

const REQUIRED_WEIGHT_KEYS = Object.freeze([
  'required_skills',
  'preferred_skills',
  'relevant_experience',
  'evidence_strength',
  'role_seniority_alignment',
  'preference_alignment',
]);

function round2(n) {
  return Math.round(n * 100) / 100;
}

export function loadMatchingConfig(configPath = DEFAULT_MATCHING_CONFIG_PATH) {
  const abs = resolve(configPath);
  if (!existsSync(abs)) {
    throw new Error(`Matching configuration not found: ${abs}`);
  }
  const config = JSON.parse(readFileSync(abs, 'utf8'));
  validateMatchingConfig(config);
  return config;
}

export function validateMatchingConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('Matching config must be an object');
  if (typeof config.scoring_version !== 'string' || !config.scoring_version.trim()) {
    throw new Error('Matching config requires non-empty scoring_version');
  }
  if (!config.weights || typeof config.weights !== 'object') {
    throw new Error('Matching config requires weights object');
  }
  let sum = 0;
  for (const key of REQUIRED_WEIGHT_KEYS) {
    const val = config.weights[key];
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      throw new Error(`Invalid weight for "${key}": must be a non-negative number`);
    }
    sum += val;
  }
  if (Math.abs(sum - 100) > 1e-6) {
    throw new Error(`Matching weights must sum to 100 (got ${sum})`);
  }
  const t = config.thresholds ?? {};
  if (!(t.excellent_match > t.strong_match && t.strong_match > t.moderate_match && t.moderate_match >= t.weak_match && t.weak_match >= 0)) {
    throw new Error('Invalid thresholds ordering (expected excellent > strong > moderate >= weak >= 0)');
  }
  return true;
}

function matchOneSkill(reqSkillRaw, candidate, multipliers) {
  const normReq = normalizeSkill(reqSkillRaw);
  const directHits = [];
  const relatedHits = [];
  const proseHits = [];

  // 1. Check explicit verified skill facts
  for (const s of candidate.skills) {
    const rel = compareSkills(reqSkillRaw, s.raw);
    if (rel === 'direct') directHits.push(s);
    else if (rel === 'related') relatedHits.push(s);
  }

  // 2. Check verified experience/project/open_source/certification/education facts for explicit mention
  const escaped = normReq.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const termRe = normReq.key ? new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'i') : null;
  if (termRe) {
    for (const f of candidate.substantive_facts) {
      const hay = `${f.value ?? ''} ${f.supporting_excerpt ?? ''}`;
      if (termRe.test(hay)) {
        proseHits.push({
          fact_id: f.fact_id,
          evidence_context: f.evidence_context,
          source_document: f.source_document,
          source_location: f.source_location ?? '',
          excerpt: String(f.supporting_excerpt || f.value || '').slice(0, 140),
        });
      }
    }
  }

  if (directHits.length > 0 || proseHits.length > 0) {
    const allEvidence = [...directHits, ...proseHits];
    const uniqueIds = [...new Set(allEvidence.map((h) => h.fact_id))];
    const contexts = [...new Set(allEvidence.map((h) => h.evidence_context || 'unspecified'))];
    const hasPro = contexts.includes('professional');
    const hasIntern = contexts.includes('internship');
    const bestMult = Math.max(...contexts.map((c) => multipliers[c] ?? multipliers.unspecified ?? 0.5));
    // Direct skill with professional/internship/named-skill fact -> direct_match.
    // Mentioned ONLY inside coursework/certification -> partial_match!
    const isWeakContextOnly = directHits.length === 0 && !hasPro && !hasIntern && !contexts.includes('project') && !contexts.includes('open_source');
    const classification = isWeakContextOnly ? 'partial_match' : 'direct_match';
    return {
      skill: normReq.display || reqSkillRaw,
      skill_key: normReq.key,
      classification,
      evidence_ids: uniqueIds,
      evidence_contexts: contexts,
      is_professional_experience: hasPro,
      strength: round2(bestMult),
      evidence_details: allEvidence.slice(0, 3).map((e) => ({
        fact_id: e.fact_id,
        context: e.evidence_context || 'unspecified',
        source_document: e.source_document,
        source_location: e.source_location ?? '',
      })),
      explanation: isWeakContextOnly
        ? `Mentioned only in ${contexts.join('/')} verified facts (not hands-on work/project evidence).`
        : hasPro
          ? `Direct verified match supported by professional experience (${uniqueIds.join(', ')}).`
          : `Direct verified match supported by ${contexts.join('/')} evidence (not professional production experience).`,
    };
  }

  if (relatedHits.length > 0) {
    const uniqueIds = [...new Set(relatedHits.map((h) => h.fact_id))];
    const contexts = [...new Set(relatedHits.map((h) => h.evidence_context || 'unspecified'))];
    return {
      skill: normReq.display || reqSkillRaw,
      skill_key: normReq.key,
      classification: 'related_match',
      evidence_ids: uniqueIds,
      evidence_contexts: contexts,
      is_professional_experience: contexts.includes('professional'),
      strength: 0.5,
      evidence_details: relatedHits.slice(0, 3).map((e) => ({
        fact_id: e.fact_id,
        context: e.evidence_context || 'unspecified',
        source_document: e.source_document,
        source_location: e.source_location ?? '',
        related_skill: e.display,
      })),
      explanation: `No direct evidence for ${normReq.display}; related verified skill(s) found: ${[...new Set(relatedHits.map((r) => r.display))].join(', ')}.`,
    };
  }

  return {
    skill: normReq.display || reqSkillRaw,
    skill_key: normReq.key,
    classification: candidate.ready ? 'no_evidence' : 'unverified',
    evidence_ids: [],
    evidence_contexts: [],
    is_professional_experience: false,
    strength: 0,
    evidence_details: [],
    explanation: `No verified evidence found for ${normReq.display} in Knowledge Base (absence is not proof of non-possession).`,
  };
}

export function matchJobSkills(job, candidate, config) {
  const multipliers = config.evidence_strength_multipliers ?? {
    professional: 1.0,
    internship: 0.8,
    open_source: 0.7,
    project: 0.65,
    certification: 0.55,
    coursework: 0.45,
    unspecified: 0.5,
  };
  const required = (Array.isArray(job.required_skills) ? job.required_skills : [])
    .map((s) => matchOneSkill(s, candidate, multipliers));
  const preferred = (Array.isArray(job.preferred_skills) ? job.preferred_skills : [])
    .map((s) => matchOneSkill(s, candidate, multipliers));
  return { required, preferred };
}

function scoreSkillList(entries) {
  if (!entries.length) return null;
  let total = 0;
  for (const e of entries) {
    if (e.classification === 'direct_match') total += 1.0;
    else if (e.classification === 'related_match') total += 0.5;
    else if (e.classification === 'partial_match') total += 0.6;
  }
  return round2((total / entries.length) * 100);
}

function scoreSeniorityAlignment(job, candidate) {
  const titleLower = String(job.job_title ?? '').toLowerCase();
  const preferredRoles = candidate.preferred_roles ?? [];
  const hasRoleInfo = preferredRoles.length > 0 || Boolean(job.seniority);
  if (!hasRoleInfo) return { evaluable: false, score: null, evidence_ids: [], reasoning: 'No seniority or preferred role data available.' };

  let score = 50;
  const reasons = [];
  const evIds = candidate.preference_facts
    .filter((f) => /role|title/.test(String(f.field_key ?? '').toLowerCase()))
    .map((f) => f.fact_id);

  if (preferredRoles.length > 0) {
    const exactHit = preferredRoles.some((r) => titleLower.includes(r.toLowerCase()));
    const partialHit = preferredRoles.some((r) => r.toLowerCase().split(/\s+/).filter((t) => t.length > 3).some((t) => titleLower.includes(t)));
    if (exactHit) { score = 90; reasons.push('Job title matches preferred role.'); }
    else if (partialHit) { score = 70; reasons.push('Job title partially aligns with preferred role tokens.'); }
    else { score = 40; reasons.push('Job title differs from preferred roles.'); }
  }

  if (job.seniority && candidate.years_experience !== null) {
    const s = job.seniority;
    const y = candidate.years_experience;
    if ((['intern', 'entry', 'junior'].includes(s) && y <= 2) || (s === 'mid' && y >= 1 && y <= 5) || (s === 'senior' && y >= 4)) {
      score = Math.min(100, score + 10);
      reasons.push(`Seniority "${s}" aligns with ${y}y verified experience.`);
    } else if ((['senior', 'staff', 'principal'].includes(s) && y < 3) || (s === 'intern' && y > 3)) {
      score = Math.max(10, score - 25);
      reasons.push(`Seniority "${s}" diverges from ${y}y verified experience.`);
    }
  }

  return {
    evaluable: true,
    score: round2(score),
    evidence_ids: [...new Set(evIds)],
    reasoning: reasons.join(' ') || 'Assessed against job seniority.',
  };
}

function scorePreferenceAlignment(job, candidate) {
  let checks = 0;
  let hits = 0;
  const reasons = [];
  const evIds = candidate.preference_facts.map((f) => f.fact_id);

  if (job.work_mode && candidate.work_modes.length > 0) {
    checks++;
    if (candidate.work_modes.includes(job.work_mode)) { hits += 1; reasons.push(`Work mode "${job.work_mode}" matches.`); }
    else reasons.push(`Work mode "${job.work_mode}" differs.`);
  }
  if (job.employment_type && candidate.employment_types.length > 0) {
    checks++;
    if (candidate.employment_types.includes(job.employment_type)) { hits += 1; reasons.push(`Employment type "${job.employment_type}" matches.`); }
    else reasons.push(`Employment type "${job.employment_type}" differs.`);
  }
  if (job.location && candidate.locations.length > 0) {
    checks++;
    const jLoc = `${job.location} ${job.country ?? ''}`.toLowerCase();
    if (job.work_mode === 'remote' || candidate.locations.some((l) => jLoc.includes(l.toLowerCase()))) {
      hits += 1;
      reasons.push('Location matches verified preference.');
    } else {
      reasons.push('Location outside preferred cities/countries.');
    }
  }
  if (checks === 0) {
    return { evaluable: false, score: null, evidence_ids: [], reasoning: 'No overlapping preference dimensions to evaluate.' };
  }
  return {
    evaluable: true,
    score: round2((hits / checks) * 100),
    evidence_ids: [...new Set(evIds)],
    reasoning: reasons.join(' '),
  };
}

/**
 * Deterministic explainable match scoring across all 6 configured dimensions.
 */
export function calculateMatchScore({ job, candidate, eligibility, skillMatch, config }) {
  const weights = config.weights;
  const thresholds = config.thresholds;
  const multipliers = config.evidence_strength_multipliers ?? {};

  if (!candidate.ready) {
    return {
      scoring_version: config.scoring_version,
      prompt_schema_version: config.prompt_schema_version,
      recommendation: 'insufficient_profile_data',
      match_score: null,
      evidence_coverage: 0,
      match_confidence: 'insufficient',
      dimensions: {},
      unknown_dimensions: REQUIRED_WEIGHT_KEYS.slice(),
      unique_evidence_ids: [],
    };
  }

  // 1. Required skills (35)
  const reqScore = scoreSkillList(skillMatch.required);
  const reqEv = [...new Set(skillMatch.required.flatMap((s) => s.evidence_ids))];

  // 2. Preferred skills (10)
  const prefScore = scoreSkillList(skillMatch.preferred);
  const prefEv = [...new Set(skillMatch.preferred.flatMap((s) => s.evidence_ids))];

  // 3. Relevant experience (20)
  let expDim;
  if (job.experience_min === null && job.experience_max === null) {
    expDim = { evaluable: false, score: null, evidence_ids: [], reasoning: 'Job does not specify explicit years of experience.' };
  } else if (candidate.years_experience === null) {
    expDim = { evaluable: false, score: null, evidence_ids: [], reasoning: 'Candidate profile has no verified total years of experience.' };
  } else {
    const y = candidate.years_experience;
    let s = 100;
    let reason = `Verified ${y}y fits stated range.`;
    if (job.experience_min !== null && y < job.experience_min) {
      const gap = job.experience_min - y;
      s = Math.max(0, round2(100 - gap * 35));
      reason = `Verified ${y}y is ${gap}y below required minimum (${job.experience_min}y).`;
    } else if (job.experience_max !== null && y > job.experience_max) {
      const over = y - job.experience_max;
      s = Math.max(20, round2(100 - over * 20));
      reason = `Verified ${y}y exceeds stated ceiling (${job.experience_max}y).`;
    }
    const evIds = [...new Set([...candidate.experience_facts, ...candidate.eligibility_facts].map((f) => f.fact_id))];
    expDim = { evaluable: true, score: s, evidence_ids: evIds, reasoning: reason };
  }

  // 4. Evidence strength (15) — NO double-counting: evaluate UNIQUE matched verified facts once!
  const matchedUniqueIds = [...new Set([...reqEv, ...prefEv])];
  let strengthDim;
  if (matchedUniqueIds.length === 0) {
    strengthDim = {
      evaluable: skillMatch.required.length > 0 || skillMatch.preferred.length > 0,
      score: skillMatch.required.length > 0 || skillMatch.preferred.length > 0 ? 0 : null,
      evidence_ids: [],
      reasoning: 'No unique verified evidence facts mapped to job skills yet.',
    };
  } else {
    let multSum = 0;
    for (const id of matchedUniqueIds) {
      const fact = candidate.verified_fact_map.get(id);
      const ctx = fact ? classifyExperienceSource(fact) : 'unspecified';
      multSum += multipliers[ctx] ?? 0.5;
    }
    strengthDim = {
      evaluable: true,
      score: round2((multSum / matchedUniqueIds.length) * 100),
      evidence_ids: matchedUniqueIds,
      reasoning: `Mean provenance strength across ${matchedUniqueIds.length} unique verified fact(s) (no double-counting).`,
    };
  }

  // 5. Role / seniority alignment (10)
  const roleDim = scoreSeniorityAlignment(job, candidate);

  // 6. Career preference alignment (10)
  const prefAlignDim = scorePreferenceAlignment(job, candidate);

  const rawDims = {
    required_skills: {
      evaluable: reqScore !== null,
      score: reqScore,
      weight: weights.required_skills,
      evidence_ids: reqEv,
      reasoning: reqScore === null
        ? 'No explicit required skills listed in job record.'
        : `${skillMatch.required.filter((s) => s.classification === 'direct_match').length} direct, ${skillMatch.required.filter((s) => s.classification === 'related_match').length} related, ${skillMatch.required.filter((s) => s.classification === 'partial_match').length} partial of ${skillMatch.required.length} required skills.`,
    },
    preferred_skills: {
      evaluable: prefScore !== null,
      score: prefScore,
      weight: weights.preferred_skills,
      evidence_ids: prefEv,
      reasoning: prefScore === null
        ? 'No explicit preferred skills listed in job record.'
        : `${skillMatch.preferred.filter((s) => s.classification === 'direct_match').length} direct of ${skillMatch.preferred.length} preferred skills.`,
    },
    relevant_experience: { ...expDim, weight: weights.relevant_experience },
    evidence_strength: { ...strengthDim, weight: weights.evidence_strength },
    role_seniority_alignment: { ...roleDim, weight: weights.role_seniority_alignment },
    preference_alignment: { ...prefAlignDim, weight: weights.preference_alignment },
  };

  let evalWeight = 0;
  let weightedSum = 0;
  const unknownDimensions = [];
  const allUniqueEv = new Set();

  const dimensions = {};
  for (const [k, d] of Object.entries(rawDims)) {
    for (const id of d.evidence_ids) allUniqueEv.add(id);
    if (d.evaluable && d.score !== null) {
      evalWeight += d.weight;
      const rawContribution = (d.score / 100) * d.weight;
      weightedSum += rawContribution;
      dimensions[k] = {
        evaluable: true,
        score: round2(d.score),
        weight: d.weight,
        contribution: round2(rawContribution),
        evidence_ids: d.evidence_ids,
        reasoning: d.reasoning,
      };
    } else {
      unknownDimensions.push(k);
      dimensions[k] = {
        evaluable: false,
        score: null,
        weight: d.weight,
        contribution: 0,
        evidence_ids: [],
        reasoning: d.reasoning,
      };
    }
  }

  const matchScore = evalWeight > 0 ? round2((weightedSum / evalWeight) * 100) : null;
  const evidenceCoverage = round2(evalWeight);

  // Confidence indicator from coverage + unique verified citations + unverified hard checks
  const conf = config.confidence_thresholds ?? { high_coverage_min: 80, medium_coverage_min: 55, high_min_verified_citations: 3 };
  let confidence = 'low';
  if (evidenceCoverage >= conf.high_coverage_min && allUniqueEv.size >= conf.high_min_verified_citations && eligibility.unverified_checks.length === 0) {
    confidence = 'high';
  } else if (evidenceCoverage >= conf.medium_coverage_min && allUniqueEv.size >= 1) {
    confidence = 'medium';
  }

  // Recommendation category (eligibility ALWAYS takes priority over score!)
  let recommendation;
  if (eligibility.status === 'insufficient_profile_data') recommendation = 'insufficient_profile_data';
  else if (eligibility.status === 'not_eligible') recommendation = 'not_eligible';
  else if (eligibility.status === 'needs_review') recommendation = 'needs_review';
  else if (matchScore === null) recommendation = 'needs_review';
  else if (matchScore >= thresholds.excellent_match) recommendation = 'excellent_match';
  else if (matchScore >= thresholds.strong_match) recommendation = 'strong_match';
  else if (matchScore >= thresholds.moderate_match) recommendation = 'moderate_match';
  else recommendation = 'weak_match';

  return {
    scoring_version: config.scoring_version,
    prompt_schema_version: config.prompt_schema_version,
    recommendation,
    match_score: matchScore,
    evidence_coverage: evidenceCoverage,
    match_confidence: confidence,
    evaluable_weight: evalWeight,
    dimensions,
    unknown_dimensions: unknownDimensions,
    unique_evidence_ids: [...allUniqueEv],
  };
}
