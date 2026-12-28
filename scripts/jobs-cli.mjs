#!/usr/bin/env node
// @ts-check
/**
 * scripts/jobs-cli.mjs — Phase 3 Job Discovery Engine CLI.
 *
 * Commands:
 *   sources [list]
 *   sources enable <source-id> [--careers-url <https://...>]
 *   sources disable <source-id>
 *   sources inspect <source-id>
 *   search profile show
 *   search profile validate
 *   scan [--dry-run] [--source <id>] [--query <q>] [--location <loc>] [--max-pages <n>] [--no-filter]
 *   job import <url> [--dry-run]
 *   job import-file <file> [--dry-run]
 *   job add --company <c> --title <t> [--url <u>] [--location <l>] [--description <d>] [--work-mode <m>] [--employment-type <e>]
 *   jobs list [--status <s>] [--source <id>] [--query <q>] [--limit <n>]
 *   jobs show <job-id>
 *   jobs refresh <job-id>
 *   jobs deduplicate [--resolve <pair-id> --action merge|separate]
 *   jobs export [--format json|jsonl|csv|md] [--out <file>]
 *   jobs stats
 */

import { resolve } from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import {
  DEFAULT_JOBS_DATA_DIR,
  DEFAULT_SOURCES_CONFIG,
  getSource,
  loadSourceRegistry,
  setSourceEnabled,
} from '../lib/job-source-registry.mjs';
import { loadSearchProfile, validateSearchProfile } from '../lib/job-search-profile.mjs';
import {
  addManualJob,
  importJobFromUrl,
  importJobsFromFile,
  refreshJobById,
  runDiscoveryScan,
} from '../lib/job-discovery.mjs';
import {
  analyzeExistingDuplicates,
  resolveDuplicatePair,
} from '../lib/job-dedup.mjs';
import {
  computeStoreStats,
  formatJobsExport,
  loadDedupReview,
  loadJobs,
  querySqliteIndex,
  saveJobsAndIndex,
} from '../lib/job-store.mjs';
import { writeFileAtomic } from '../lib/candidate-kb.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function printHelp() {
  console.log(`RoleVeda — Job Discovery CLI (Phase 3)

Usage:
  node scripts/jobs-cli.mjs sources [list]
  node scripts/jobs-cli.mjs sources enable <source-id> [--careers-url <https://...>]
  node scripts/jobs-cli.mjs sources disable <source-id>
  node scripts/jobs-cli.mjs sources inspect <source-id>
  node scripts/jobs-cli.mjs search profile show
  node scripts/jobs-cli.mjs search profile validate
  node scripts/jobs-cli.mjs scan [--dry-run] [--source <id>] [--query <q>] [--location <loc>] [--max-pages <n>] [--no-filter]
  node scripts/jobs-cli.mjs job import <url> [--dry-run]
  node scripts/jobs-cli.mjs job import-file <file> [--dry-run]
  node scripts/jobs-cli.mjs job add --company <name> --title <title> [--url <url>] [--location <loc>] [--description <text>]
  node scripts/jobs-cli.mjs jobs list [--status <s>] [--source <id>] [--query <q>] [--limit <n>]
  node scripts/jobs-cli.mjs jobs show <job-id>
  node scripts/jobs-cli.mjs jobs refresh <job-id>
  node scripts/jobs-cli.mjs jobs deduplicate [--resolve <pair-id> --action merge|separate]
  node scripts/jobs-cli.mjs jobs export [--format json|jsonl|csv|md] [--out <file>]
  node scripts/jobs-cli.mjs jobs stats

Global flags:
  --data-dir <dir>   Override local jobs storage directory (default: data/jobs)
  --config <file>    Override config/job-sources.yml
  --json             Emit machine-readable JSON output
  --help, -h         Show help`);
}

function emit(data, asJson) {
  if (asJson || typeof data === 'object') {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(data);
  }
}

async function main(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseArgs(argv);
  if (flags.help || positionals.length === 0) {
    printHelp();
    return;
  }

  const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : DEFAULT_JOBS_DATA_DIR;
  const configPath = typeof flags.config === 'string' ? flags.config : DEFAULT_SOURCES_CONFIG;
  const asJson = Boolean(flags.json);

  const ac = new AbortController();
  const onSigint = () => {
    ac.abort();
    console.error('\nCancellation requested — aborting active discovery requests...');
  };
  process.once('SIGINT', onSigint);

  try {
    const [cmd, sub, arg] = positionals;

    if (cmd === 'sources') {
      const action = sub || 'list';
      if (action === 'list') {
        const reg = loadSourceRegistry({ configPath, dataDir });
        emit({
          global_policy: reg.global_policy,
          sources: reg.sources.map((s) => ({
            id: s.id,
            display_name: s.display_name,
            provider: s.provider,
            source_type: s.source_type,
            enabled: s.enabled,
            trust_status: s.trust_status,
            auth_required: s.auth_required,
            last_successful_scan: s.last_successful_scan,
            last_error: s.last_error,
          })),
          blocked_count: reg.blocked.length,
        }, asJson);
        return;
      }
      if (action === 'enable' || action === 'disable') {
        if (!arg) throw new Error(`Missing <source-id> for \`sources ${action}\``);
        const updated = setSourceEnabled(arg, action === 'enable', {
          configPath,
          dataDir,
          careersUrl: typeof flags['careers-url'] === 'string' ? flags['careers-url'] : undefined,
        });
        emit(updated, asJson);
        return;
      }
      if (action === 'inspect') {
        if (!arg) throw new Error('Missing <source-id> for `sources inspect`');
        const reg = loadSourceRegistry({ configPath, dataDir });
        emit(getSource(reg, arg), asJson);
        return;
      }
      throw new Error(`Unknown sources subcommand: ${action}`);
    }

    if (cmd === 'search' && sub === 'profile') {
      const loaded = loadSearchProfile({ dataDir });
      if (arg === 'show' || !arg) {
        emit(loaded, asJson);
        return;
      }
      if (arg === 'validate') {
        emit({ ...validateSearchProfile(loaded.profile), sources: loaded.sources }, asJson);
        return;
      }
      throw new Error(`Unknown search profile subcommand: ${arg}`);
    }

    if (cmd === 'scan') {
      const result = await runDiscoveryScan({
        configPath,
        dataDir,
        sourceId: typeof flags.source === 'string' ? flags.source : null,
        query: typeof flags.query === 'string' ? flags.query : '',
        location: typeof flags.location === 'string' ? flags.location : '',
        maxPages: flags['max-pages'] !== undefined ? Number(flags['max-pages']) : null,
        dryRun: Boolean(flags['dry-run']),
        applyProfileFilter: !flags['no-filter'],
        signal: ac.signal,
      });
      emit(flags['dry-run'] ? { ...result.report, sample_jobs: (result.jobs ?? []).slice(0, 5) } : result.report, asJson);
      return;
    }

    if (cmd === 'job') {
      if (sub === 'import') {
        if (!arg) throw new Error('Missing <url> for `job import`');
        emit(await importJobFromUrl(arg, { dataDir, dryRun: Boolean(flags['dry-run']), signal: ac.signal }), asJson);
        return;
      }
      if (sub === 'import-file') {
        if (!arg) throw new Error('Missing <file> for `job import-file`');
        emit(importJobsFromFile(arg, { dataDir, dryRun: Boolean(flags['dry-run']) }), asJson);
        return;
      }
      if (sub === 'add') {
        emit(addManualJob({
          company: flags.company,
          job_title: flags.title,
          job_url: typeof flags.url === 'string' ? flags.url : null,
          location: typeof flags.location === 'string' ? flags.location : null,
          description: typeof flags.description === 'string' ? flags.description : '',
          work_mode: typeof flags['work-mode'] === 'string' ? flags['work-mode'] : undefined,
          employment_type: typeof flags['employment-type'] === 'string' ? flags['employment-type'] : undefined,
        }, { dataDir, dryRun: Boolean(flags['dry-run']) }), asJson);
        return;
      }
      throw new Error(`Unknown job subcommand: ${sub}`);
    }

    if (cmd === 'jobs') {
      if (sub === 'list' || !sub) {
        const rows = querySqliteIndex(dataDir, {
          status: typeof flags.status === 'string' ? flags.status : null,
          sourceId: typeof flags.source === 'string' ? flags.source : null,
          query: typeof flags.query === 'string' ? flags.query : null,
          limit: flags.limit !== undefined ? Number(flags.limit) : 50,
        });
        emit({ count: rows.length, jobs: rows }, asJson);
        return;
      }
      if (sub === 'show') {
        if (!arg) throw new Error('Missing <job-id> for `jobs show`');
        const found = loadJobs(dataDir).find((j) => j.job_id === arg);
        if (!found) throw new Error(`Job not found: ${arg}`);
        emit(found, asJson);
        return;
      }
      if (sub === 'refresh') {
        if (!arg) throw new Error('Missing <job-id> for `jobs refresh`');
        emit(await refreshJobById(arg, { dataDir, signal: ac.signal }), asJson);
        return;
      }
      if (sub === 'deduplicate') {
        const jobs = loadJobs(dataDir);
        const uncertain = loadDedupReview(dataDir);
        if (typeof flags.resolve === 'string') {
          const action = typeof flags.action === 'string' ? flags.action : '';
          const res = resolveDuplicatePair(jobs, uncertain, flags.resolve, action);
          saveJobsAndIndex(res.jobs, { dataDir, uncertain: res.uncertain });
          emit(res.resolved, asJson);
          return;
        }
        const analyzed = analyzeExistingDuplicates(jobs, uncertain);
        saveJobsAndIndex(jobs, { dataDir, uncertain: analyzed.uncertain });
        emit({
          newly_found: analyzed.newlyFound.length,
          pending: analyzed.uncertain.filter((u) => u.resolution === 'pending'),
        }, asJson);
        return;
      }
      if (sub === 'export') {
        const fmt = typeof flags.format === 'string' ? flags.format : 'json';
        const output = formatJobsExport(loadJobs(dataDir), fmt);
        if (typeof flags.out === 'string') {
          const target = resolve(flags.out);
          writeFileAtomic(target, output);
          emit({ exported: target, format: fmt, bytes: Buffer.byteLength(output, 'utf8') }, asJson);
        } else {
          process.stdout.write(output);
        }
        return;
      }
      if (sub === 'stats') {
        emit(computeStoreStats(dataDir), asJson);
        return;
      }
      throw new Error(`Unknown jobs subcommand: ${sub}`);
    }

    throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`);
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`jobs-cli error: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
