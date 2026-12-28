#!/usr/bin/env node
/**
 * scripts/profile-cli.mjs — Local-first Candidate Profile & Knowledge Base CLI.
 *
 * Commands:
 *   init                                  Create empty local Knowledge Base
 *   import <file> [--with-ai] [--think] [--unload] [--force] [--allowed-root <dir>]
 *   show [--include-pending]              View profile summary
 *   pending                               List pending_review facts with provenance
 *   verify <fact_id> [--value V] [--note N]
 *   reject <fact_id> [--note N]
 *   edit <fact_id> --value V [--status S] [--note N]
 *   sources                               List imported source documents
 *   validate                              Check schema, completeness & contradictions
 *   export [--out FILE] [--format json|evaluator] [--include-pending]
 *   backup [--dir DIR]                    Create SHA-256 verified backup
 *   restore <backup-file>                 Verify checksum & restore backup
 *   search "<query>" [--top-k N]          Optional local nomic-embed-text retrieval
 *
 * Global optional flag:
 *   --kb-dir <dir>                        Override default `data/knowledge-base`
 */

import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_KB_DIR,
  backupKnowledgeBase,
  checkCompleteness,
  createEmptyKnowledgeBase,
  exportProfile,
  loadKnowledgeBase,
  restoreKnowledgeBaseBackup,
  reviewFact,
  saveKnowledgeBase,
  semanticSearchFacts,
  toEvaluatorProfile,
  validateKnowledgeBase,
} from '../lib/candidate-kb.mjs';
import { ingestDocumentIntoKb } from '../lib/profile-ingestion.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

function argVal(args, flag, fallback = undefined) {
  const i = args.indexOf(flag);
  if (i === -1 || i + 1 >= args.length) return fallback;
  return args[i + 1];
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const kbDir = resolve(argVal(argv, '--kb-dir', join(ROOT, DEFAULT_KB_DIR)));

const USAGE = `Usage: node scripts/profile-cli.mjs <command> [options]

Commands: init | import | show | pending | verify | reject | edit | sources | validate | export | backup | restore | search
Global:   --kb-dir <dir>  (default: data/knowledge-base)
`;

if (!cmd || cmd === '--help' || cmd === '-h') {
  console.log(USAGE);
  process.exit(0);
}

try {
  switch (cmd) {
    case 'init': {
      const target = join(kbDir, 'profile.json');
      if (existsSync(target) && !argv.includes('--force')) {
        console.log(JSON.stringify({ initialized: false, reason: 'already_exists', path: target }, null, 2));
        break;
      }
      const kb = createEmptyKnowledgeBase();
      const saved = saveKnowledgeBase(kb, kbDir);
      console.log(JSON.stringify({ initialized: true, path: saved, schema_version: kb.schema_version }, null, 2));
      break;
    }

    case 'import': {
      const file = argv[1];
      if (!file) throw new Error('import requires a file path.');
      const kb = existsSync(join(kbDir, 'profile.json')) ? loadKnowledgeBase(kbDir) : createEmptyKnowledgeBase();
      const result = await ingestDocumentIntoKb(kb, file, {
        allowedRoot: argVal(argv, '--allowed-root', null),
        force: argv.includes('--force'),
        withAi: argv.includes('--with-ai'),
        model: argVal(argv, '--model', 'ornith-1.5:9b'),
        think: argv.includes('--think'),
        unloadAfter: argv.includes('--unload'),
      });
      if (!result.skipped) saveKnowledgeBase(kb, kbDir);
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    case 'show': {
      const kb = loadKnowledgeBase(kbDir);
      console.log(JSON.stringify(exportProfile(kb, { includePending: argv.includes('--include-pending') }), null, 2));
      break;
    }

    case 'pending': {
      const kb = loadKnowledgeBase(kbDir);
      const pending = kb.facts.filter((f) => f.verification_status === 'pending_review' || f.verification_status === 'needs_update');
      console.log(JSON.stringify({ count: pending.length, facts: pending }, null, 2));
      break;
    }

    case 'verify':
    case 'reject':
    case 'edit': {
      const factId = argv[1];
      if (!factId) throw new Error(`${cmd} requires <fact_id>.`);
      const kb = loadKnowledgeBase(kbDir);
      const updated = reviewFact(kb, factId, {
        status: cmd === 'verify' ? 'verified' : cmd === 'reject' ? 'rejected' : argVal(argv, '--status', undefined),
        value: argVal(argv, '--value', undefined),
        note: argVal(argv, '--note', ''),
      });
      saveKnowledgeBase(kb, kbDir);
      console.log(JSON.stringify(updated, null, 2));
      break;
    }

    case 'sources': {
      const kb = loadKnowledgeBase(kbDir);
      console.log(JSON.stringify({ count: kb.sources.length, sources: kb.sources }, null, 2));
      break;
    }

    case 'validate': {
      const kb = loadKnowledgeBase(kbDir);
      const errors = validateKnowledgeBase(kb);
      const completeness = checkCompleteness(kb);
      console.log(JSON.stringify({ valid: errors.length === 0, errors, completeness, warnings: kb.warnings }, null, 2));
      if (errors.length > 0) process.exitCode = 1;
      break;
    }

    case 'export': {
      const kb = loadKnowledgeBase(kbDir);
      const format = argVal(argv, '--format', 'json');
      const data = format === 'evaluator'
        ? toEvaluatorProfile(kb, { yearsExperience: Number(argVal(argv, '--years', '0')) || 0 })
        : exportProfile(kb, { includePending: argv.includes('--include-pending') });
      const json = JSON.stringify(data, null, 2) + '\n';
      const outPath = argVal(argv, '--out', null);
      if (outPath) {
        writeFileSync(resolve(outPath), json, 'utf8');
        console.log(JSON.stringify({ exported: true, path: resolve(outPath), format }, null, 2));
      } else {
        process.stdout.write(json);
      }
      break;
    }

    case 'backup': {
      const customDir = argVal(argv, '--dir', undefined);
      const res = backupKnowledgeBase(kbDir, customDir);
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case 'restore': {
      const backupFile = argv[1];
      if (!backupFile) throw new Error('restore requires <backup-file>.');
      const res = restoreKnowledgeBaseBackup(backupFile, kbDir);
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case 'search': {
      const query = argv[1];
      if (!query) throw new Error('search requires a query string.');
      const kb = loadKnowledgeBase(kbDir);
      const hits = await semanticSearchFacts(kb, query, {
        topK: Number(argVal(argv, '--top-k', '5')) || 5,
        includePending: argv.includes('--include-pending'),
      });
      console.log(JSON.stringify({ query, count: hits.length, hits }, null, 2));
      break;
    }

    default:
      throw new Error(`Unknown command "${cmd}".\n${USAGE}`);
  }
} catch (err) {
  console.error(`[profile-cli] ${err.code || err.name}: ${err.message}`);
  process.exitCode = 1;
}
