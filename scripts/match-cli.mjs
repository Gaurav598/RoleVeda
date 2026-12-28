#!/usr/bin/env node
// @ts-check
/**
 * scripts/match-cli.mjs — Phase 4 Intelligent Job Matching & Ranking CLI.
 *
 * Commands:
 *   profile-check
 *   <job-id> [--with-ai] [--think] [--with-embeddings]
 *   --all [--with-ai] [--think] [--with-embeddings]
 *   --pending-review
 *   explain <job-id>
 *   rank [--include-ineligible] [--format json|csv|md]
 *   skill-gaps <job-id>
 *   reevaluate <job-id> [--with-ai] [--think]
 *   export [--format json|csv|md] [--out <file>] [--include-ineligible]
 *   stats
 */

import { resolve } from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import { DEFAULT_KB_DIR, writeFileAtomic } from '../lib/candidate-kb.mjs';
import { DEFAULT_JOBS_DATA_DIR } from '../lib/job-source-registry.mjs';
import { loadJobs } from '../lib/job-store.mjs';
import { DEFAULT_MATCHING_CONFIG_PATH, loadMatchingConfig } from '../lib/match-scoring.mjs';
import {
  computeMatchStats,
  evaluateJobsBatch,
  evaluateSingleJob,
  exportRankings,
  loadProjectedCandidate,
  rankEvaluations,
} from '../lib/match-pipeline.mjs';
import { formatEvaluationMarkdown, loadEvaluations } from '../lib/match-store.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) flags[token.slice(2, eq)] = token.slice(eq + 1);
      else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === '-h') flags.help = true;
    else positionals.push(token);
  }
  return { positionals, flags };
}

function printHelp() {
  console.log(`RoleVeda — Job Matching & Ranking CLI (Phase 4)

Usage:
  node scripts/match-cli.mjs profile-check
  node scripts/match-cli.mjs <job-id> [--with-ai] [--think] [--with-embeddings]
  node scripts/match-cli.mjs --all [--with-ai] [--think] [--with-embeddings]
  node scripts/match-cli.mjs --pending-review
  node scripts/match-cli.mjs explain <job-id>
  node scripts/match-cli.mjs rank [--include-ineligible] [--format json|csv|md]
  node scripts/match-cli.mjs skill-gaps <job-id>
  node scripts/match-cli.mjs reevaluate <job-id> [--with-ai] [--think]
  node scripts/match-cli.mjs export [--format json|csv|md] [--out <file>] [--include-ineligible]
  node scripts/match-cli.mjs stats

Global flags:
  --kb-dir <dir>     Candidate KB directory (default: data/knowledge-base)
  --jobs-dir <dir>   Jobs data directory (default: data/jobs)
  --config <file>    Matching config JSON (default: config/matching.json)
  --json             JSON output
  --help, -h         Show help`);
}

function emit(data, asJson = false) {
  if (asJson || typeof data === 'object') console.log(JSON.stringify(data, null, 2));
  else console.log(data);
}

async function main(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseArgs(argv);
  if (flags.help || (positionals.length === 0 && !flags.all && !flags['pending-review'])) {
    printHelp();
    return;
  }

  const kbDir = typeof flags['kb-dir'] === 'string' ? flags['kb-dir'] : DEFAULT_KB_DIR;
  const jobsDataDir = typeof flags['jobs-dir'] === 'string' ? flags['jobs-dir'] : DEFAULT_JOBS_DATA_DIR;
  const configPath = typeof flags.config === 'string' ? flags.config : DEFAULT_MATCHING_CONFIG_PATH;
  const config = loadMatchingConfig(configPath);
  const asJson = Boolean(flags.json);
  const useAi = Boolean(flags['with-ai']);
  const think = Boolean(flags.think);
  const useEmbeddings = Boolean(flags['with-embeddings']);

  const [cmd, arg] = positionals;

  if (cmd === 'profile-check') {
    const candidate = loadProjectedCandidate(kbDir, config);
    emit({
      ready: candidate.ready,
      readiness_reason: candidate.readiness_reason,
      profile_version: candidate.profile_version,
      verified_count: candidate.verified_count,
      excluded_counts: candidate.excluded_counts,
      skills_count: candidate.skills.length,
      experience_facts: candidate.experience_facts.length,
      project_facts: candidate.project_facts.length,
      education_facts: candidate.education_facts.length,
      graduation_year: candidate.graduation_year,
      years_experience: candidate.years_experience,
      review_hint: candidate.excluded_counts.pending_review > 0
        ? 'Run `node scripts/profile-cli.mjs pending` to verify pending facts before matching.'
        : null,
    }, asJson);
    return;
  }

  if (cmd === 'stats') {
    emit(computeMatchStats({ jobsDataDir }), asJson);
    return;
  }

  if (flags['pending-review']) {
    const all = Object.values(loadEvaluations(jobsDataDir));
    const review = all.filter((e) => ['needs_review', 'insufficient_profile_data'].includes(e.recommendation));
    emit({ count: review.length, evaluations: review.map((e) => ({ job_id: e.job_id, company: e.company, job_title: e.job_title, recommendation: e.recommendation, reason: e.eligibility?.reason })) }, asJson);
    return;
  }

  if (cmd === 'rank') {
    const ranked = rankEvaluations(loadEvaluations(jobsDataDir), { includeIneligible: Boolean(flags['include-ineligible']) });
    const fmt = typeof flags.format === 'string' ? flags.format : (asJson ? 'json' : 'md');
    if (fmt === 'json') emit({ ...ranked, combined_count: ranked.combined.length }, true);
    else process.stdout.write(exportRankings(ranked.combined, fmt));
    return;
  }

  if (cmd === 'export') {
    const ranked = rankEvaluations(loadEvaluations(jobsDataDir), { includeIneligible: Boolean(flags['include-ineligible']) });
    const fmt = typeof flags.format === 'string' ? flags.format : 'json';
    const text = exportRankings(ranked.combined, fmt);
    if (typeof flags.out === 'string') {
      const target = resolve(flags.out);
      writeFileAtomic(target, text);
      emit({ exported: target, format: fmt, count: ranked.combined.length }, asJson);
    } else {
      process.stdout.write(text);
    }
    return;
  }

  if (cmd === 'explain') {
    if (!arg) throw new Error('Missing <job-id> for `explain`');
    const ev = loadEvaluations(jobsDataDir)[arg];
    if (!ev) throw new Error(`No cached evaluation found for ${arg}. Run \`match-cli.mjs ${arg}\` first.`);
    if (asJson) emit(ev, true);
    else process.stdout.write(formatEvaluationMarkdown(ev) + '\n');
    return;
  }

  if (cmd === 'skill-gaps') {
    if (!arg) throw new Error('Missing <job-id> for `skill-gaps`');
    const ev = loadEvaluations(jobsDataDir)[arg];
    if (!ev) throw new Error(`No cached evaluation found for ${arg}.`);
    emit({
      job_id: ev.job_id,
      company: ev.company,
      job_title: ev.job_title,
      matched_required: ev.skill_match?.required?.filter((s) => ['direct_match', 'related_match', 'partial_match'].includes(s.classification)) ?? [],
      missing_required: ev.skill_match?.required?.filter((s) => ['no_evidence', 'unverified'].includes(s.classification)) ?? [],
      preferred: ev.skill_match?.preferred ?? [],
      ai_skill_gaps: ev.ai_analysis?.skill_gaps ?? null,
    }, asJson);
    return;
  }

  if (flags.all) {
    const candidate = loadProjectedCandidate(kbDir, config);
    const activeJobs = loadJobs(jobsDataDir).filter((j) => ['new', 'active', 'refreshed'].includes(j.posting_status));
    const batch = await evaluateJobsBatch({
      jobs: activeJobs,
      candidate,
      config,
      jobsDataDir,
      useAi,
      think,
      useEmbeddings,
    });
    emit({
      total: batch.total,
      cache_hits: batch.cache_hits,
      ai_evaluated: batch.ai_evaluated,
      profile_ready: candidate.ready,
      profile_version: candidate.profile_version,
    }, asJson);
    return;
  }

  if (cmd === 'reevaluate') {
    if (!arg) throw new Error('Missing <job-id> for `reevaluate`');
    const job = loadJobs(jobsDataDir).find((j) => j.job_id === arg);
    if (!job) throw new Error(`Job not found: ${arg}`);
    const candidate = loadProjectedCandidate(kbDir, config);
    const res = await evaluateSingleJob({
      job,
      candidate,
      config,
      jobsDataDir,
      useAi,
      think,
      useEmbeddings,
      forceReevaluate: true,
      unloadAfter: useAi,
    });
    emit(res.evaluation, asJson);
    return;
  }

  // Default: `match <job-id>`
  const job = loadJobs(jobsDataDir).find((j) => j.job_id === cmd);
  if (!job) throw new Error(`Unknown command or job_id not found: ${cmd}. Run with --help for usage.`);
  const candidate = loadProjectedCandidate(kbDir, config);
  const res = await evaluateSingleJob({
    job,
    candidate,
    config,
    jobsDataDir,
    useAi,
    think,
    useEmbeddings,
    unloadAfter: useAi,
  });
  if (asJson) emit(res, true);
  else process.stdout.write(formatEvaluationMarkdown(res.evaluation) + '\n');
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`match-cli error: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
