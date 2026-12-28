// @ts-check
/**
 * lib/eligibility-engine.mjs — Deterministic hard eligibility engine.
 *
 * Runs strictly BEFORE any AI evaluation.
 * Check states: `passed` | `failed` | `unverified`.
 * Overall outcomes: `eligible` | `not_eligible` | `needs_review` | `insufficient_profile_data`.
 *
 * Core invariants:
 *   - Missing candidate info is NEVER treated as failure (marked `unverified`).
 *   - Absence of a skill from the profile is NOT proof the candidate lacks it.
 *   - An AI model can NEVER override an explicit deterministic `failed` check.
 */

const DEGREE_RANK = Object.freeze({
  diploma: 1,
  associate: 1,
  bachelor: 2,
  master: 3,
  phd: 4,
});

function detectDegreeLevel(text) {
  const s = String(text ?? '').toLowerCase();
  if (!s) return null;
  if (/\b(?:ph\.?d\.?|doctorate)\b/.test(s)) return 'phd';
  if (/\b(?:m\.?tech|m\.?s\.?|m\.?sc\.?|m\.?e\.?|master'?s?|mca|mba)\b/.test(s)) return 'master';
  if (/\b(?:b\.?tech|b\.?e\.?|b\.?s\.?|b\.?sc\.?|bachelor'?s?|bca|undergraduate)\b/.test(s)) return 'bachelor';
  if (/\b(?:associate|diploma)\b/.test(s)) return 'associate';
  return null;
}

function detectGraduationWindow(text) {
  const s = String(text ?? '');
  // Match e.g. "2026 graduates", "batch of 2025/2026", "graduating in 2026 or 2027"
  const range = s.match(/\b(?:batch(?:es)? of|graduat(?:es?|ing)(?: in)?|class of)\s*(20\d{2})\s*(?:[-–/]|or|and|to)\s*(20\d{2})\b/i);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    return { min: Math.min(a, b), max: Math.max(a, b), raw: range[0] };
  }
  const single = s.match(/\b(?:batch of|graduating in|class of)\s*(20\d{2})\b/i);
  if (single) {
    const y = Number(single[1]);
    return { min: y, max: y, raw: single[0] };
  }
  return null;
}

function detectAuthRegion(text) {
  const s = String(text ?? '').toLowerCase();
  if (!s) return null;
  const noSponsorship = /\b(?:no(?: visa)? sponsorship|unable to sponsor|without sponsorship|not able to sponsor)\b/.test(s);
  if (/\b(?:india|indian)\b/.test(s)) return { region: 'India', noSponsorship };
  if (/\b(?:united states|\bus\b|u\.s\.)\b/.test(s)) return { region: 'United States', noSponsorship };
  if (/\b(?:eu|european union|eea)\b/.test(s)) return { region: 'EU', noSponsorship };
  if (/\b(?:united kingdom|\buk\b)\b/.test(s)) return { region: 'United Kingdom', noSponsorship };
  return { region: null, noSponsorship };
}

function mkCheck({
  requirement,
  requirement_type,
  required_value,
  candidate_evidence = null,
  evidence_ids = [],
  result_state,
  explanation,
  source_reference = null,
}) {
  return {
    requirement,
    requirement_type,
    required_value: required_value ?? null,
    candidate_evidence,
    evidence_ids,
    result_state,
    explanation,
    source_reference,
  };
}

/**
 * Evaluate all applicable deterministic hard eligibility checks.
 */
export function evaluateEligibility(job, candidate, config = {}) {
  const rules = config.eligibility_rules ?? {};
  if (!candidate?.ready) {
    return {
      status: 'insufficient_profile_data',
      vetoed: false,
      reason: candidate?.readiness_reason || 'Insufficient verified candidate facts.',
      checks: [],
      failed_checks: [],
      unverified_checks: [],
      passed_checks: [],
    };
  }

  const checks = [];
  const jobSourceRef = job.canonical_url || job.job_url || `${job.source_id}:${job.job_id}`;
  const fullDesc = String(job.description ?? '');

  // 1. Required education
  if (rules.enforce_education !== false && job.education_requirements) {
    const reqLevel = detectDegreeLevel(job.education_requirements);
    if (reqLevel) {
      const eduHits = candidate.education_facts
        .map((f) => ({ f, level: detectDegreeLevel(f.value) }))
        .filter((x) => x.level !== null);
      if (eduHits.length === 0) {
        checks.push(mkCheck({
          requirement: 'Required education degree level',
          requirement_type: 'education',
          required_value: job.education_requirements,
          result_state: 'unverified',
          explanation: 'No verified degree level found in candidate profile.',
          source_reference: jobSourceRef,
        }));
      } else {
        const best = eduHits.sort((a, b) => DEGREE_RANK[b.level] - DEGREE_RANK[a.level])[0];
        const ok = DEGREE_RANK[best.level] >= DEGREE_RANK[reqLevel];
        checks.push(mkCheck({
          requirement: 'Required education degree level',
          requirement_type: 'education',
          required_value: job.education_requirements,
          candidate_evidence: String(best.f.value),
          evidence_ids: [best.f.fact_id],
          result_state: ok ? 'passed' : 'failed',
          explanation: ok
            ? `Verified degree (${best.level}) satisfies required level (${reqLevel}).`
            : `Verified degree (${best.level}) is below required level (${reqLevel}).`,
          source_reference: jobSourceRef,
        }));
      }
    }
  }

  // 2. Graduation year / window
  if (rules.enforce_graduation_window !== false) {
    const window = detectGraduationWindow(fullDesc);
    if (window) {
      if (candidate.graduation_year === null) {
        checks.push(mkCheck({
          requirement: 'Graduation year window',
          requirement_type: 'graduation_year',
          required_value: window.raw,
          result_state: 'unverified',
          explanation: 'No verified graduation year recorded in candidate profile.',
          source_reference: jobSourceRef,
        }));
      } else {
        const ok = candidate.graduation_year >= window.min && candidate.graduation_year <= window.max;
        const gradFacts = candidate.education_facts.filter((f) => String(f.value).includes(String(candidate.graduation_year)));
        checks.push(mkCheck({
          requirement: 'Graduation year window',
          requirement_type: 'graduation_year',
          required_value: `${window.min}-${window.max}`,
          candidate_evidence: String(candidate.graduation_year),
          evidence_ids: gradFacts.map((f) => f.fact_id),
          result_state: ok ? 'passed' : 'failed',
          explanation: ok
            ? `Verified graduation year ${candidate.graduation_year} falls inside ${window.min}-${window.max}.`
            : `Verified graduation year ${candidate.graduation_year} is outside ${window.min}-${window.max}.`,
          source_reference: jobSourceRef,
        }));
      }
    }
  }

  // 3. Minimum experience
  if (job.experience_min !== null && job.experience_min !== undefined) {
    if (candidate.years_experience === null) {
      checks.push(mkCheck({
        requirement: 'Minimum experience',
        requirement_type: 'experience_min',
        required_value: `${job.experience_min} years`,
        result_state: 'unverified',
        explanation: 'Job states minimum years, but no verified total years of experience is recorded.',
        source_reference: jobSourceRef,
      }));
    } else {
      const ok = candidate.years_experience >= job.experience_min;
      const expFacts = candidate.experience_facts.concat(candidate.eligibility_facts).map((f) => f.fact_id);
      checks.push(mkCheck({
        requirement: 'Minimum experience',
        requirement_type: 'experience_min',
        required_value: `${job.experience_min} years`,
        candidate_evidence: `${candidate.years_experience} years (verified)`,
        evidence_ids: [...new Set(expFacts)].slice(0, 3),
        result_state: ok ? 'passed' : 'failed',
        explanation: ok
          ? `Verified experience (${candidate.years_experience}y) meets minimum (${job.experience_min}y).`
          : `Verified experience (${candidate.years_experience}y) is below required minimum (${job.experience_min}y).`,
        source_reference: jobSourceRef,
      }));
    }
  }

  // 4. Maximum experience ceiling
  if (rules.enforce_experience_max !== false && job.experience_max !== null && job.experience_max !== undefined) {
    if (candidate.years_experience === null) {
      checks.push(mkCheck({
        requirement: 'Maximum experience',
        requirement_type: 'experience_max',
        required_value: `${job.experience_max} years`,
        result_state: 'unverified',
        explanation: 'Job states an experience cap, but verified years of experience is unknown.',
        source_reference: jobSourceRef,
      }));
    } else {
      const ok = candidate.years_experience <= job.experience_max;
      checks.push(mkCheck({
        requirement: 'Maximum experience',
        requirement_type: 'experience_max',
        required_value: `${job.experience_max} years`,
        candidate_evidence: `${candidate.years_experience} years (verified)`,
        result_state: ok ? 'passed' : 'failed',
        explanation: ok
          ? `Verified experience (${candidate.years_experience}y) is within cap (${job.experience_max}y).`
          : `Verified experience (${candidate.years_experience}y) exceeds stated cap (${job.experience_max}y).`,
        source_reference: jobSourceRef,
      }));
    }
  }

  // 5. Employment type / internship-full-time eligibility
  if (rules.enforce_employment_type !== false && job.employment_type) {
    if (!candidate.employment_types || candidate.employment_types.length === 0) {
      checks.push(mkCheck({
        requirement: 'Employment type',
        requirement_type: 'employment_type',
        required_value: job.employment_type,
        result_state: 'unverified',
        explanation: 'Candidate has no verified employment-type preference recorded.',
        source_reference: jobSourceRef,
      }));
    } else {
      const ok = candidate.employment_types.includes(job.employment_type);
      const prefIds = candidate.preference_facts
        .filter((f) => /employment|type|intern|full/.test(String(f.field_key ?? '').toLowerCase()))
        .map((f) => f.fact_id);
      checks.push(mkCheck({
        requirement: 'Employment type',
        requirement_type: 'employment_type',
        required_value: job.employment_type,
        candidate_evidence: candidate.employment_types.join(', '),
        evidence_ids: prefIds,
        result_state: ok ? 'passed' : 'failed',
        explanation: ok
          ? `Job employment type "${job.employment_type}" matches verified preference.`
          : `Job employment type "${job.employment_type}" is not in verified preferences (${candidate.employment_types.join(', ')}).`,
        source_reference: jobSourceRef,
      }));
    }
  }

  // 6. Work mode constraints (remote/hybrid/onsite)
  if (rules.enforce_location_constraints !== false && job.work_mode) {
    if (!candidate.work_modes || candidate.work_modes.length === 0) {
      checks.push(mkCheck({
        requirement: 'Work mode',
        requirement_type: 'work_mode',
        required_value: job.work_mode,
        result_state: 'unverified',
        explanation: 'No verified remote/hybrid/onsite preference recorded.',
        source_reference: jobSourceRef,
      }));
    } else {
      const ok = candidate.work_modes.includes(job.work_mode);
      checks.push(mkCheck({
        requirement: 'Work mode',
        requirement_type: 'work_mode',
        required_value: job.work_mode,
        candidate_evidence: candidate.work_modes.join(', '),
        result_state: ok ? 'passed' : 'failed',
        explanation: ok
          ? `Work mode "${job.work_mode}" matches verified preference.`
          : `Work mode "${job.work_mode}" conflicts with verified preferences (${candidate.work_modes.join(', ')}).`,
        source_reference: jobSourceRef,
      }));
    }
  }

  // 7. Location constraint (onsite/hybrid require city/country compatibility; remote checks country if restricted)
  if (rules.enforce_location_constraints !== false && job.location && job.work_mode !== 'remote') {
    if (!candidate.locations || candidate.locations.length === 0) {
      checks.push(mkCheck({
        requirement: 'Location compatibility',
        requirement_type: 'location',
        required_value: job.location,
        result_state: 'unverified',
        explanation: 'No verified candidate location or preferred city/country recorded.',
        source_reference: jobSourceRef,
      }));
    } else {
      const jobLoc = `${job.location ?? ''} ${job.country ?? ''}`.toLowerCase();
      const matchedLoc = candidate.locations.find((l) => jobLoc.includes(l.toLowerCase()));
      checks.push(mkCheck({
        requirement: 'Location compatibility',
        requirement_type: 'location',
        required_value: job.location,
        candidate_evidence: candidate.locations.join(', '),
        result_state: matchedLoc ? 'passed' : 'unverified',
        explanation: matchedLoc
          ? `Job location matches verified location/preference "${matchedLoc}".`
          : `Job location "${job.location}" does not directly match verified locations (${candidate.locations.join(', ')}); confirm relocation willingness.`,
        source_reference: jobSourceRef,
      }));
    }
  }

  // 8. Work authorization (only when stated in JD)
  if (rules.require_work_auth_match_when_stated !== false && job.work_authorization) {
    const auth = detectAuthRegion(job.work_authorization);
    const candAuth = candidate.work_authorization;
    if (!auth?.region) {
      checks.push(mkCheck({
        requirement: 'Work authorization',
        requirement_type: 'work_authorization',
        required_value: job.work_authorization,
        result_state: 'unverified',
        explanation: 'Work authorization text did not specify a single unambiguous region.',
        source_reference: jobSourceRef,
      }));
    } else if (candAuth.unauthorized_countries.includes(auth.region)) {
      checks.push(mkCheck({
        requirement: 'Work authorization',
        requirement_type: 'work_authorization',
        required_value: job.work_authorization,
        candidate_evidence: `Not authorized in ${auth.region}`,
        evidence_ids: candidate.eligibility_facts.map((f) => f.fact_id),
        result_state: 'failed',
        explanation: `Verified eligibility states candidate is not authorized in ${auth.region}.`,
        source_reference: jobSourceRef,
      }));
    } else if (auth.noSponsorship && candAuth.requires_sponsorship.includes(auth.region)) {
      checks.push(mkCheck({
        requirement: 'Work authorization',
        requirement_type: 'work_authorization',
        required_value: job.work_authorization,
        candidate_evidence: `Requires sponsorship in ${auth.region}`,
        evidence_ids: candidate.eligibility_facts.map((f) => f.fact_id),
        result_state: 'failed',
        explanation: `Job offers no sponsorship while verified profile requires sponsorship in ${auth.region}.`,
        source_reference: jobSourceRef,
      }));
    } else if (candAuth.authorized_countries.includes(auth.region)) {
      checks.push(mkCheck({
        requirement: 'Work authorization',
        requirement_type: 'work_authorization',
        required_value: job.work_authorization,
        candidate_evidence: `Authorized in ${auth.region}`,
        evidence_ids: candidate.eligibility_facts.map((f) => f.fact_id),
        result_state: 'passed',
        explanation: `Verified work authorization covers ${auth.region}.`,
        source_reference: jobSourceRef,
      }));
    } else {
      checks.push(mkCheck({
        requirement: 'Work authorization',
        requirement_type: 'work_authorization',
        required_value: job.work_authorization,
        result_state: 'unverified',
        explanation: `No verified work-authorization fact for ${auth.region}; missing info is marked unverified, not failed.`,
        source_reference: jobSourceRef,
      }));
    }
  }

  // 9. Explicit language requirement gate (adapted concept from ai-job-search 04-job-evaluation.md)
  // Distinguishes explicit fluency/proficiency requirements from the language of the ad itself.
  if (rules.enforce_language !== false && fullDesc) {
    const langMatch = fullDesc.match(/\b(?:fluent|native|business[- ]level|proficient|must speak|proficiency)\s+(?:in\s+)?(german|french|spanish|japanese|mandarin|chinese|dutch|italian|portuguese|korean|arabic|russian)\b|\b(?:c1|c2|b2)\s+(?:in\s+)?(german|french|spanish|japanese|mandarin|dutch|italian|portuguese|korean)\b/i);
    if (langMatch) {
      const reqLang = (langMatch[1] || langMatch[2] || '').toLowerCase();
      const capLang = reqLang.charAt(0).toUpperCase() + reqLang.slice(1);
      const matchingLangFacts = (candidate.verified_facts ?? []).filter((f) =>
        ['personal', 'eligibility', 'skill', 'achievement', 'certification'].includes(f.category)
        && String(f.value ?? '').toLowerCase().includes(reqLang),
      );
      checks.push(mkCheck({
        requirement: `Explicit language requirement (${capLang})`,
        requirement_type: 'language',
        required_value: langMatch[0],
        candidate_evidence: matchingLangFacts.length ? String(matchingLangFacts[0].value) : null,
        evidence_ids: matchingLangFacts.map((f) => f.fact_id),
        result_state: matchingLangFacts.length ? 'passed' : 'unverified',
        explanation: matchingLangFacts.length
          ? `Verified profile mentions ${capLang} matching explicit language condition.`
          : `Job explicitly states a ${capLang} language requirement not verified in candidate profile; marked unverified, not failed.`,
        source_reference: jobSourceRef,
      }));
    }
  }

  // 10. Explicit mandatory skills availability note (never fails purely for absence of profile evidence!)
  const reqSkills = Array.isArray(job.required_skills) ? job.required_skills : [];
  if (reqSkills.length > 0 && candidate.skills.length === 0 && candidate.substantive_facts.length === 0) {
    checks.push(mkCheck({
      requirement: 'Required skills evidence',
      requirement_type: 'required_qualifications',
      required_value: reqSkills.join(', '),
      result_state: 'unverified',
      explanation: 'No verified skill/project/experience evidence exists to assess mandatory skills.',
      source_reference: jobSourceRef,
    }));
  }

  const failed = checks.filter((c) => c.result_state === 'failed');
  const unverified = checks.filter((c) => c.result_state === 'unverified');
  const passed = checks.filter((c) => c.result_state === 'passed');

  // Important hard checks that push status to `needs_review` when unverified
  const IMPORTANT_TYPES = new Set(['work_authorization', 'education', 'experience_min', 'graduation_year', 'required_qualifications', 'language']);
  const importantUnverified = unverified.filter((c) => IMPORTANT_TYPES.has(c.requirement_type));

  let status = 'eligible';
  if (failed.length > 0) status = 'not_eligible';
  else if (importantUnverified.length > 0) status = 'needs_review';

  return {
    status,
    vetoed: failed.length > 0,
    reason: failed.length > 0
      ? `Failed ${failed.length} hard requirement(s): ${failed.map((c) => c.requirement_type).join(', ')}`
      : importantUnverified.length > 0
        ? `${importantUnverified.length} important requirement(s) unverified: ${importantUnverified.map((c) => c.requirement_type).join(', ')}`
        : 'All applicable deterministic checks passed.',
    checks,
    failed_checks: failed,
    unverified_checks: unverified,
    passed_checks: passed,
  };
}
