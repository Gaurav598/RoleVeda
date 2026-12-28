// @ts-check
/**
 * lib/match-store.mjs — Local-first atomic storage for Phase 4 evaluations,
 * append-only history, cache lookup/invalidation, and explainable per-job reports.
 *
 * Layout (all under `data/jobs/matches/`, covered by `.gitignore` `data/jobs/`):
 *   evaluations.json         — latest validated evaluation per job_id
 *   history.jsonl            — append-only reproducible evaluation audit log
 *   reports/<job_id>.json    — full explainable JSON report (no contact PII)
 *   reports/<job_id>.md      — readable explanation summary (no contact PII)
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_JOBS_DATA_DIR } from './job-source-registry.mjs';
import { withStoreLock, assertPathInside } from './job-store.mjs';
import { writeFileAtomic } from './candidate-kb.mjs';

export function matchesDir(jobsDataDir = DEFAULT_JOBS_DATA_DIR) {
  return join(resolve(jobsDataDir), 'matches');
}

export function evaluationsPath(jobsDataDir = DEFAULT_JOBS_DATA_DIR) {
  return join(matchesDir(jobsDataDir), 'evaluations.json');
}

export function historyPath(jobsDataDir = DEFAULT_JOBS_DATA_DIR) {
  return join(matchesDir(jobsDataDir), 'history.jsonl');
}

export function loadEvaluations(jobsDataDir = DEFAULT_JOBS_DATA_DIR) {
  const p = evaluationsPath(jobsDataDir);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return parsed?.evaluations && typeof parsed.evaluations === 'object' ? parsed.evaluations : {};
  } catch {
    return {};
  }
}

export function loadEvaluationHistory(jobsDataDir = DEFAULT_JOBS_DATA_DIR) {
  const p = historyPath(jobsDataDir);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

/**
 * Determine whether a cached evaluation is still valid or explain why it must rerun.
 */
export function checkEvaluationCache(existing, {
  jobContentHash,
  profileVersion,
  scoringVersion,
  promptSchemaVersion,
  useAi = false,
  model = null,
}) {
  if (!existing) return { valid: false, reason: 'no_cached_evaluation' };
  if (existing.job_content_hash !== jobContentHash) return { valid: false, reason: 'job_content_changed' };
  if (existing.profile_version !== profileVersion) return { valid: false, reason: 'profile_version_changed' };
  if (existing.scoring_version !== scoringVersion) return { valid: false, reason: 'scoring_version_changed' };
  if (existing.prompt_schema_version !== promptSchemaVersion) return { valid: false, reason: 'prompt_schema_version_changed' };
  if (useAi && !existing.ai_used) return { valid: false, reason: 'ai_evaluation_requested' };
  if (useAi && model && existing.ai_model !== model) return { valid: false, reason: 'ai_model_changed' };
  return { valid: true, reason: 'cache_hit' };
}

function sanitizeIdForFile(id) {
  const clean = String(id ?? '').replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (!clean) throw new Error('Invalid job_id for report filename');
  return clean;
}

export function formatEvaluationMarkdown(ev) {
  const lines = [
    `# Match Evaluation — ${ev.job_title} @ ${ev.company}`,
    '',
    `- **Job ID:** \`${ev.job_id}\``,
    `- **Recommendation:** \`${ev.recommendation}\``,
    `- **Eligibility:** \`${ev.eligibility.status}\` — ${ev.eligibility.reason}`,
    `- **Match Score:** ${ev.match_score !== null ? `**${ev.match_score} / 100**` : 'N/A'}`,
    `- **Evidence Coverage:** ${ev.evidence_coverage}%`,
    `- **Confidence:** \`${ev.match_confidence}\``,
    `- **Evaluated At:** ${ev.evaluated_at}`,
    `- **Versions:** scoring \`${ev.scoring_version}\` | prompt/schema \`${ev.prompt_schema_version}\` | profile \`${ev.profile_version}\``,
    `- **AI Used:** ${ev.ai_used ? `yes (\`${ev.ai_model}\`, ${ev.ai_meta?.duration_ms ?? '?'} ms)` : 'no (deterministic only)'}`,
    '',
    '## Scoring Breakdown',
    '',
    '| Dimension | Evaluable | Score | Weight | Contribution | Reasoning |',
    '|---|---:|---:|---:|---:|---|',
    ...Object.entries(ev.dimensions ?? {}).map(([k, d]) =>
      `| ${k} | ${d.evaluable ? 'yes' : 'no'} | ${d.score ?? 'N/A'} | ${d.weight} | ${d.contribution} | ${(d.reasoning ?? '').replace(/\|/g, '/')} |`),
    '',
    '## Hard Eligibility Checks',
    '',
    ...(ev.eligibility.checks?.length
      ? ev.eligibility.checks.map((c) => `- **${c.requirement_type}:** \`${c.result_state}\` — ${c.explanation}`)
      : ['- No explicit hard eligibility checks triggered.']),
    '',
    '## Skill Gaps & Matches',
    '',
    `- **Direct required matches:** ${(ev.matched_required_skills ?? []).join(', ') || 'none'}`,
    `- **Missing required evidence:** ${(ev.missing_required_skills ?? []).join(', ') || 'none'}`,
    `- **Preferred matches:** ${(ev.preferred_skill_matches ?? []).join(', ') || 'none'}`,
    '',
  ];
  if (ev.ai_analysis) {
    lines.push(
      '## Local AI Semantic Summary',
      '',
      ev.ai_analysis.matching_rationale || '',
      '',
      `- **Evidence Valid:** ${ev.ai_analysis.evidence_valid}`,
      `- **Validation Issues:** ${ev.ai_analysis.validation_issues?.length ? ev.ai_analysis.validation_issues.join('; ') : 'none'}`,
      '',
    );
  }
  return lines.join('\n');
}

export function saveEvaluation(evaluation, { jobsDataDir = DEFAULT_JOBS_DATA_DIR, reevaluationReason = 'initial' } = {}) {
  return withStoreLock(jobsDataDir, () => {
    const dir = matchesDir(jobsDataDir);
    const reportsDir = join(dir, 'reports');
    mkdirSync(reportsDir, { recursive: true });

    const all = loadEvaluations(jobsDataDir);
    all[evaluation.job_id] = evaluation;

    const evalFile = assertPathInside(evaluationsPath(jobsDataDir), dir);
    writeFileAtomic(evalFile, JSON.stringify({
      schema_version: 1,
      updated_at: new Date().toISOString(),
      count: Object.keys(all).length,
      evaluations: all,
    }, null, 2) + '\n');

    const safeFile = sanitizeIdForFile(evaluation.job_id);
    const jsonReport = assertPathInside(join(reportsDir, `${safeFile}.json`), dir);
    const mdReport = assertPathInside(join(reportsDir, `${safeFile}.md`), dir);
    writeFileAtomic(jsonReport, JSON.stringify(evaluation, null, 2) + '\n');
    writeFileAtomic(mdReport, formatEvaluationMarkdown(evaluation));

    const histEntry = {
      job_id: evaluation.job_id,
      profile_version: evaluation.profile_version,
      evaluation_version: evaluation.evaluation_version,
      scoring_version: evaluation.scoring_version,
      prompt_schema_version: evaluation.prompt_schema_version,
      job_content_hash: evaluation.job_content_hash,
      match_score: evaluation.match_score,
      evidence_coverage: evaluation.evidence_coverage,
      eligibility_status: evaluation.eligibility.status,
      recommendation: evaluation.recommendation,
      evidence_ids: evaluation.evidence_ids,
      ai_used: evaluation.ai_used,
      reevaluation_reason: reevaluationReason,
      evaluated_at: evaluation.evaluated_at,
    };
    const histFile = assertPathInside(historyPath(jobsDataDir), dir);
    appendFileSync(histFile, JSON.stringify(histEntry) + '\n', 'utf8');

    return { evalFile, jsonReport, mdReport, histFile };
  });
}
