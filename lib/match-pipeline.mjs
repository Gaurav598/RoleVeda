// @ts-check
/**
 * lib/match-pipeline.mjs — Complete Phase 4 evaluation & ranking orchestrator.
 *
 * Flow:
 *   Candidate KB -> readiness validation -> verified fact projection
 *   -> Job record selection -> hard eligibility checks -> skill matching
 *   -> optional embedding retrieval -> optional local Ollama semantic evaluation
 *   -> deterministic score + coverage + confidence -> persisted history/report
 *   -> ranking (excluding not_eligible from default recommendations).
 */

import { existsSync } from 'node:fs';
import { DEFAULT_KB_DIR, kbFilePath, loadKnowledgeBase } from './candidate-kb.mjs';
import { DEFAULT_JOBS_DATA_DIR } from './job-source-registry.mjs';
import { loadJobs } from './job-store.mjs';
import { projectVerifiedCandidate } from './skill-taxonomy.mjs';
import { evaluateEligibility } from './eligibility-engine.mjs';
import {
  calculateMatchScore,
  DEFAULT_MATCHING_CONFIG_PATH,
  loadMatchingConfig,
  matchJobSkills,
} from './match-scoring.mjs';
import {
  createSemanticOllamaClient,
  retrieveRelevantFactsWithEmbeddings,
  runSemanticEvaluation,
} from './semantic-matcher.mjs';
import {
  checkEvaluationCache,
  loadEvaluations,
  saveEvaluation,
} from './match-store.mjs';

export const EVALUATION_VERSION = '1.0.0';

function csvCell(val) {
  if (val === null || val === undefined) return '';
  let s = Array.isArray(val) ? val.join('; ') : String(val);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function loadProjectedCandidate(kbDir = DEFAULT_KB_DIR, config = loadMatchingConfig()) {
  if (!existsSync(kbFilePath(kbDir))) {
    return projectVerifiedCandidate(null, { minVerifiedFacts: config.eligibility_rules?.min_verified_facts ?? 3 });
  }
  const kb = loadKnowledgeBase(kbDir);
  return projectVerifiedCandidate(kb, { minVerifiedFacts: config.eligibility_rules?.min_verified_facts ?? 3 });
}

/**
 * Evaluate one job deterministically (and optionally with local Ollama + embeddings).
 */
export async function evaluateSingleJob({
  job,
  candidate,
  config = loadMatchingConfig(DEFAULT_MATCHING_CONFIG_PATH),
  jobsDataDir = DEFAULT_JOBS_DATA_DIR,
  useAi = false,
  think = false,
  useEmbeddings = false,
  forceReevaluate = false,
  client = null,
  persist = true,
  unloadAfter = false,
} = {}) {
  const existing = persist ? loadEvaluations(jobsDataDir)[job.job_id] : null;
  const cache = forceReevaluate
    ? { valid: false, reason: 'forced_reevaluation' }
    : checkEvaluationCache(existing, {
      jobContentHash: job.content_hash,
      profileVersion: candidate.profile_version,
      scoringVersion: config.scoring_version,
      promptSchemaVersion: config.prompt_schema_version,
      useAi,
      model: config.ai?.model,
    });

  if (cache.valid && existing) {
    return { evaluation: existing, cached: true, reason: 'cache_hit' };
  }

  const eligibility = evaluateEligibility(job, candidate, config);
  const skillMatch = matchJobSkills(job, candidate, config);
  const scoring = calculateMatchScore({ job, candidate, eligibility, skillMatch, config });

  let embeddingHits = null;
  let selectedFactsForAi = candidate.verified_facts;
  if (useEmbeddings && candidate.ready) {
    const embClient = client ?? createSemanticOllamaClient(config);
    embeddingHits = await retrieveRelevantFactsWithEmbeddings(job, candidate, {
      client: embClient,
      model: config.ai?.embedding_model || 'nomic-embed-text:latest',
      maxChars: config.ai?.embedding_max_chars ?? 4500,
      topK: 12,
    });
    const hitIds = new Set(embeddingHits.map((h) => h.fact_id));
    selectedFactsForAi = candidate.verified_facts.filter((f) => hitIds.has(f.fact_id));
  }

  let aiResult = null;
  let aiError = null;
  if (useAi && candidate.ready && eligibility.status !== 'not_eligible') {
    const useThink = Boolean(think || (config.ai?.think_for_complex && eligibility.status === 'needs_review'));
    try {
      aiResult = await runSemanticEvaluation({
        job,
        candidate,
        eligibility,
        config,
        client,
        think: useThink,
        selectedFacts: selectedFactsForAi,
        unloadAfter,
      });
    } catch (err) {
      aiError = String(err?.message || err).slice(0, 400);
    }
  }

  const matchedRequired = skillMatch.required.filter((s) => ['direct_match', 'related_match', 'partial_match'].includes(s.classification)).map((s) => s.skill);
  const missingRequired = skillMatch.required.filter((s) => ['no_evidence', 'unverified'].includes(s.classification)).map((s) => s.skill);
  const preferredMatches = skillMatch.preferred.filter((s) => ['direct_match', 'related_match', 'partial_match'].includes(s.classification)).map((s) => s.skill);

  const relevantProjects = candidate.project_facts
    .filter((p) => {
      const text = `${p.value ?? ''} ${p.supporting_excerpt ?? ''}`.toLowerCase();
      return [...(job.required_skills ?? []), ...(job.preferred_skills ?? [])].some((sk) => text.includes(String(sk).toLowerCase()));
    })
    .map((p) => ({ fact_id: p.fact_id, summary: String(p.value ?? '').slice(0, 160), source_document: p.source_document }));

  const evaluation = {
    evaluation_version: EVALUATION_VERSION,
    scoring_version: config.scoring_version,
    prompt_schema_version: config.prompt_schema_version,
    profile_version: candidate.profile_version,
    job_id: job.job_id,
    job_content_hash: job.content_hash,
    source_id: job.source_id,
    company: job.company,
    job_title: job.job_title,
    job_url: job.job_url,
    posted_at: job.posted_at ?? null,
    recommendation: scoring.recommendation,
    eligibility,
    match_score: scoring.match_score,
    evidence_coverage: scoring.evidence_coverage,
    match_confidence: scoring.match_confidence,
    evaluable_weight: scoring.evaluable_weight ?? 0,
    dimensions: scoring.dimensions,
    unknown_dimensions: scoring.unknown_dimensions,
    skill_match: skillMatch,
    matched_required_skills: matchedRequired,
    missing_required_skills: missingRequired,
    preferred_skill_matches: preferredMatches,
    relevant_projects: relevantProjects,
    experience_alignment: scoring.dimensions?.relevant_experience ?? null,
    hard_requirement_failures: eligibility.failed_checks,
    unverified_requirements: eligibility.unverified_checks,
    skill_gaps: aiResult?.analysis?.skill_gaps ?? missingRequired,
    evidence_ids: scoring.unique_evidence_ids,
    excluded_candidate_fact_counts: candidate.excluded_counts,
    embedding_retrieval: embeddingHits,
    ai_used: Boolean(aiResult),
    ai_model: aiResult?.model ?? null,
    ai_meta: aiResult ? {
      think: aiResult.think,
      duration_ms: aiResult.duration_ms,
      prompt_eval_count: aiResult.prompt_eval_count,
      eval_count: aiResult.eval_count,
      thinking_chars: aiResult.thinking_chars,
    } : null,
    ai_analysis: aiResult?.analysis ?? null,
    ai_error: aiError,
    reevaluation_reason: cache.reason,
    evaluated_at: new Date().toISOString(),
  };

  if (persist) {
    saveEvaluation(evaluation, { jobsDataDir, reevaluationReason: cache.reason });
  }
  return { evaluation, cached: false, reason: cache.reason };
}

/**
 * Evaluate a batch of jobs sequentially (max 1 concurrent LLM call; unloads after batch).
 */
export async function evaluateJobsBatch({
  jobs,
  candidate,
  config = loadMatchingConfig(DEFAULT_MATCHING_CONFIG_PATH),
  jobsDataDir = DEFAULT_JOBS_DATA_DIR,
  useAi = false,
  think = false,
  useEmbeddings = false,
  forceReevaluate = false,
  client = null,
} = {}) {
  const sharedClient = (useAi || useEmbeddings) ? (client ?? createSemanticOllamaClient(config)) : null;
  const results = [];
  let cacheHits = 0;
  let aiEvaluated = 0;

  try {
    for (const job of jobs) {
      const res = await evaluateSingleJob({
        job,
        candidate,
        config,
        jobsDataDir,
        useAi,
        think,
        useEmbeddings,
        forceReevaluate,
        client: sharedClient,
        persist: true,
        unloadAfter: false,
      });
      if (res.cached) cacheHits++;
      if (!res.cached && res.evaluation.ai_used) aiEvaluated++;
      results.push(res.evaluation);
    }
  } finally {
    if (useAi && config.ai?.unload_after_batch !== false && sharedClient && typeof sharedClient.unloadModel === 'function') {
      await sharedClient.unloadModel(config.ai?.model || 'ornith-1.5:9b').catch(() => {});
    }
  }

  return {
    total: results.length,
    cache_hits: cacheHits,
    ai_evaluated: aiEvaluated,
    evaluations: results,
  };
}

/**
 * Rank evaluations separating recommended eligible jobs from ineligible ones.
 */
export function rankEvaluations(evaluations, { includeIneligible = false } = {}) {
  const list = Array.isArray(evaluations) ? evaluations : Object.values(evaluations ?? {});
  const compare = (a, b) => {
    const scoreA = a.match_score ?? -1;
    const scoreB = b.match_score ?? -1;
    if (scoreB !== scoreA) return scoreB - scoreA;
    if ((b.evidence_coverage ?? 0) !== (a.evidence_coverage ?? 0)) {
      return (b.evidence_coverage ?? 0) - (a.evidence_coverage ?? 0);
    }
    const timeA = Date.parse(a.posted_at ?? a.evaluated_at ?? '') || 0;
    const timeB = Date.parse(b.posted_at ?? b.evaluated_at ?? '') || 0;
    return timeB - timeA;
  };

  const recommended = list.filter((e) => !['not_eligible', 'insufficient_profile_data'].includes(e.recommendation)).sort(compare);
  const ineligible = list.filter((e) => e.recommendation === 'not_eligible').sort(compare);
  const insufficient = list.filter((e) => e.recommendation === 'insufficient_profile_data');

  return {
    recommended,
    ineligible,
    insufficient,
    combined: includeIneligible ? [...recommended, ...ineligible, ...insufficient] : recommended,
  };
}

export function exportRankings(rankedList, format = 'json') {
  const fmt = String(format).toLowerCase();
  if (fmt === 'json') {
    return JSON.stringify({ count: rankedList.length, rankings: rankedList }, null, 2) + '\n';
  }
  if (fmt === 'csv') {
    const cols = [
      'job_id', 'company', 'job_title', 'recommendation', 'eligibility_status',
      'match_score', 'evidence_coverage', 'match_confidence',
      'matched_required_skills', 'missing_required_skills',
      'scoring_version', 'prompt_schema_version', 'evaluated_at', 'job_url',
    ];
    return [
      cols.join(','),
      ...rankedList.map((e) => cols.map((c) => {
        if (c === 'eligibility_status') return csvCell(e.eligibility?.status ?? '');
        return csvCell(e[c]);
      }).join(',')),
    ].join('\n') + '\n';
  }
  if (fmt === 'md' || fmt === 'markdown') {
    return [
      '| Rank | Job ID | Company | Title | Category | Eligibility | Score | Coverage | Confidence |',
      '|---:|---|---|---|---|---|---:|---:|---|',
      ...rankedList.map((e, i) => `| ${i + 1} | ${e.job_id} | ${(e.company || '').replace(/\|/g, '/')} | ${(e.job_title || '').replace(/\|/g, '/')} | ${e.recommendation} | ${e.eligibility?.status} | ${e.match_score ?? 'N/A'} | ${e.evidence_coverage}% | ${e.match_confidence} |`),
    ].join('\n') + '\n';
  }
  throw new Error(`Unsupported export format: ${format} (expected json|csv|md)`);
}

export function computeMatchStats({ jobsDataDir = DEFAULT_JOBS_DATA_DIR } = {}) {
  const all = Object.values(loadEvaluations(jobsDataDir));
  const byRecommendation = {};
  const byEligibility = {};
  for (const e of all) {
    byRecommendation[e.recommendation] = (byRecommendation[e.recommendation] ?? 0) + 1;
    const el = e.eligibility?.status ?? 'unknown';
    byEligibility[el] = (byEligibility[el] ?? 0) + 1;
  }
  const activeJobs = loadJobs(jobsDataDir).filter((j) => ['new', 'active', 'refreshed'].includes(j.posting_status));
  return {
    evaluated_jobs: all.length,
    active_jobs_available: activeJobs.length,
    ai_evaluated_jobs: all.filter((e) => e.ai_used).length,
    by_recommendation: byRecommendation,
    by_eligibility: byEligibility,
  };
}
