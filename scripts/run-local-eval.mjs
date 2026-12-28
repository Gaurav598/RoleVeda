#!/usr/bin/env node
/**
 * scripts/run-local-eval.mjs — First end-to-end local job evaluation workflow CLI.
 *
 * Uses ONLY local Ollama (`lib/ollama-client.mjs`), zero cloud fallbacks,
 * zero external discovery, zero browser automation, zero Docker.
 *
 * Usage:
 *   node scripts/run-local-eval.mjs \
 *     --profile test-fixtures/local-eval/synthetic-profile.json \
 *     --jd test-fixtures/local-eval/synthetic-jd-match.txt \
 *     --model ornith-1.5:9b \
 *     --out-dir reports
 *
 * Optional flags:
 *   --think          Enable model thinking mode (default: false)
 *   --num-ctx <n>    Context window (default: 8192)
 *   --max-tokens <n> Output token cap (default: 1536)
 *   --unload         Unload model from VRAM/RAM after run (keep_alive: 0)
 *   --no-save        Skip writing report files to disk
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PRIMARY_MODEL, runLocalJobEvaluation } from '../lib/job-evaluator.mjs';
import { DEFAULT_OLLAMA_NUM_CTX } from '../lib/ollama-client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

function argVal(args, flag, fallback) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  return args[idx + 1];
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node scripts/run-local-eval.mjs [--profile FILE] [--jd FILE] [--model NAME] [--think] [--num-ctx N] [--max-tokens N] [--out-dir DIR] [--unload] [--no-save]');
  process.exit(0);
}

const profilePath = resolve(argVal(args, '--profile', join(ROOT, 'test-fixtures', 'local-eval', 'synthetic-profile.json')));
const jdPath = resolve(argVal(args, '--jd', join(ROOT, 'test-fixtures', 'local-eval', 'synthetic-jd-match.txt')));
const model = argVal(args, '--model', DEFAULT_PRIMARY_MODEL);
const think = args.includes('--think');
const numCtx = Number(argVal(args, '--num-ctx', String(DEFAULT_OLLAMA_NUM_CTX)));
const maxTokens = Number(argVal(args, '--max-tokens', '1536'));
const unloadAfter = args.includes('--unload');
const persistDir = args.includes('--no-save') ? null : resolve(argVal(args, '--out-dir', join(ROOT, 'reports')));

const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
const jdText = readFileSync(jdPath, 'utf8');

try {
  const { report, persisted } = await runLocalJobEvaluation({
    profile,
    jdText,
    model,
    think,
    numCtx,
    maxTokens,
    unloadAfter,
    persistDir,
  });

  console.log(JSON.stringify({
    model: report.meta.model,
    think: report.meta.think,
    numCtx: report.meta.numCtx,
    wallMs: report.meta.wallMs,
    attempts: report.meta.attempts,
    thinkingChars: report.meta.thinkingChars,
    usage: report.meta.usage,
    overall_recommendation: report.evaluation.overall_recommendation,
    evidence_valid: report.evaluation.evidence_valid,
    validation_issues: report.evaluation.validation_issues,
    injection_detected: report.evaluation.injection_detected,
    persisted,
  }, null, 2));
} catch (err) {
  console.error(`[local-eval] ${err.code || err.name}: ${err.message}`);
  process.exitCode = 1;
}
