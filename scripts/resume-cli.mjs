#!/usr/bin/env node
// @ts-check
/**
 * scripts/resume-cli.mjs — Phase 5 Resume & Document Intelligence Studio CLI.
 *
 * Commands:
 *   resume master show
 *   resume variant list | show <id> | create <id> --role <r> | edit <id> [--template <t>] [--max-pages <n>] | clone <src> <new>
 *   resume generate <job-id> [--variant <id>] [--template <id>] [--with-ai] [--think] [--with-review] [--no-pdf]
 *   resume preview <doc-id>
 *   resume compare <doc-id>
 *   resume verify <doc-id>
 *   resume ats-check <doc-id>
 *   resume history [<doc-id>]
 *   resume restore <doc-id>@v<N>
 *   cover-letter generate <job-id> [--with-ai] [--no-pdf]
 *   cover-letter verify <doc-id>
 *   documents pack <job-id> [--variant <id>] [--template <id>] [--with-ai] [--no-pdf]
 *   documents show <package-id>
 *   documents export <package-id> --out <dir>
 *   backup
 *   restore <backup-file>
 */

import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import { DEFAULT_KB_DIR, kbFilePath, loadKnowledgeBase } from '../lib/candidate-kb.mjs';
import { DEFAULT_JOBS_DATA_DIR } from '../lib/job-source-registry.mjs';
import { loadJobs } from '../lib/job-store.mjs';
import { loadEvaluations } from '../lib/match-store.mjs';
import {
  backupDocumentsState,
  cloneVariant,
  DEFAULT_DOCUMENTS_DIR,
  DEFAULT_STUDIO_CONFIG_PATH,
  listHistory,
  listVariants,
  loadApplicationPackage,
  loadGeneratedDocument,
  loadStudioConfig,
  loadVariant,
  restoreDocumentVersion,
  restoreDocumentsBackup,
  saveVariant,
} from '../lib/resume-store.mjs';
import {
  buildMasterResume,
  createApplicationPack,
  generateCoverLetter,
  generateTailoredResume,
  verifyExistingDocument,
} from '../lib/resume-studio.mjs';
import { analyzeResumeQuality } from '../lib/document-quality.mjs';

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
        } else flags[key] = true;
      }
    } else if (token === '-h') flags.help = true;
    else positionals.push(token);
  }
  return { positionals, flags };
}

function printHelp() {
  console.log(`RoleVeda — Resume & Document Intelligence Studio CLI (Phase 5)

Usage:
  node scripts/resume-cli.mjs resume master show
  node scripts/resume-cli.mjs resume variant list
  node scripts/resume-cli.mjs resume variant create <id> [--name <n>] [--role <r>] [--template <t>] [--max-pages <n>]
  node scripts/resume-cli.mjs resume variant edit <id> [--role <r>] [--template <t>] [--max-pages <n>] [--skills a,b,c]
  node scripts/resume-cli.mjs resume variant clone <src-id> <new-id>
  node scripts/resume-cli.mjs resume generate <job-id> [--variant <id>] [--template <id>] [--with-ai] [--think] [--with-review] [--no-pdf]
  node scripts/resume-cli.mjs resume preview <doc-id>
  node scripts/resume-cli.mjs resume compare <doc-id>
  node scripts/resume-cli.mjs resume verify <doc-id>
  node scripts/resume-cli.mjs resume ats-check <doc-id>
  node scripts/resume-cli.mjs resume history [<doc-id>]
  node scripts/resume-cli.mjs resume restore <doc-id>@v<N>
  node scripts/resume-cli.mjs cover-letter generate <job-id> [--with-ai] [--no-pdf]
  node scripts/resume-cli.mjs cover-letter verify <doc-id>
  node scripts/resume-cli.mjs documents pack <job-id> [--variant <id>] [--template <id>] [--with-ai] [--no-pdf]
  node scripts/resume-cli.mjs documents show <package-id>
  node scripts/resume-cli.mjs documents export <package-id> --out <dir>
  node scripts/resume-cli.mjs backup
  node scripts/resume-cli.mjs restore <backup-file>

Global flags:
  --kb-dir <dir>     Candidate KB dir (default: data/knowledge-base)
  --jobs-dir <dir>   Jobs data dir (default: data/jobs)
  --docs-dir <dir>   Documents dir (default: data/documents)
  --config <file>    Studio config JSON (default: config/resume-studio.json)
  --json             Emit JSON output`);
}

function loadKbOrThrow(kbDir) {
  if (!existsSync(kbFilePath(kbDir))) {
    throw new Error(`Candidate KB not found at ${kbDir}. Initialize and verify facts via scripts/profile-cli.mjs first.`);
  }
  return loadKnowledgeBase(kbDir);
}

function loadJobOrThrow(jobId, jobsDir) {
  const job = loadJobs(jobsDir).find((j) => j.job_id === jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);
  return job;
}

async function main(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseArgs(argv);
  if (flags.help || positionals.length === 0) {
    printHelp();
    return;
  }

  const kbDir = typeof flags['kb-dir'] === 'string' ? flags['kb-dir'] : DEFAULT_KB_DIR;
  const jobsDir = typeof flags['jobs-dir'] === 'string' ? flags['jobs-dir'] : DEFAULT_JOBS_DATA_DIR;
  const docsDir = typeof flags['docs-dir'] === 'string' ? flags['docs-dir'] : DEFAULT_DOCUMENTS_DIR;
  const configPath = typeof flags.config === 'string' ? flags.config : DEFAULT_STUDIO_CONFIG_PATH;
  const config = loadStudioConfig(configPath);
  const renderPdf = !flags['no-pdf'];
  const useAi = Boolean(flags['with-ai']);
  const think = Boolean(flags.think);
  const withReview = Boolean(flags['with-review']);

  const [group, sub, arg1, arg2] = positionals;

  if (group === 'backup') {
    console.log(JSON.stringify(backupDocumentsState(docsDir), null, 2));
    return;
  }
  if (group === 'restore') {
    if (!sub) throw new Error('Missing <backup-file>');
    console.log(JSON.stringify(restoreDocumentsBackup(sub, docsDir), null, 2));
    return;
  }

  if (group === 'resume') {
    if (sub === 'master' && arg1 === 'show') {
      const kb = loadKbOrThrow(kbDir);
      const { master } = buildMasterResume(kb, { docsDir, persist: true });
      console.log(JSON.stringify(master, null, 2));
      return;
    }

    if (sub === 'variant') {
      if (arg1 === 'list' || !arg1) {
        console.log(JSON.stringify(listVariants(docsDir, config), null, 2));
        return;
      }
      if (arg1 === 'show') {
        if (!arg2) throw new Error('Missing <variant-id>');
        console.log(JSON.stringify(loadVariant(arg2, docsDir, config), null, 2));
        return;
      }
      if (arg1 === 'create') {
        if (!arg2) throw new Error('Missing <variant-id>');
        const created = saveVariant({
          variant_id: arg2,
          name: typeof flags.name === 'string' ? flags.name : arg2,
          target_role: typeof flags.role === 'string' ? flags.role : 'Software Engineer',
          template_id: typeof flags.template === 'string' ? flags.template : config.default_template,
          max_pages: flags['max-pages'] ? Number(flags['max-pages']) : config.default_max_pages,
          section_order: ['summary', 'skills', 'experience', 'projects', 'education', 'certifications', 'open_source', 'achievements'],
          priority_skills: typeof flags.skills === 'string' ? flags.skills.split(',').map((s) => s.trim()).filter(Boolean) : [],
          selected_experience_ids: [],
          selected_project_ids: [],
        }, docsDir);
        console.log(JSON.stringify(created, null, 2));
        return;
      }
      if (arg1 === 'edit') {
        if (!arg2) throw new Error('Missing <variant-id>');
        const current = loadVariant(arg2, docsDir, config);
        const updated = saveVariant({
          ...current,
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
          ...(typeof flags.role === 'string' ? { target_role: flags.role } : {}),
          ...(typeof flags.template === 'string' ? { template_id: flags.template } : {}),
          ...(flags['max-pages'] ? { max_pages: Number(flags['max-pages']) } : {}),
          ...(typeof flags.skills === 'string' ? { priority_skills: flags.skills.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
        }, docsDir);
        console.log(JSON.stringify(updated, null, 2));
        return;
      }
      if (arg1 === 'clone') {
        const src = arg2;
        const dst = positionals[4];
        if (!src || !dst) throw new Error('Usage: resume variant clone <src-id> <new-id>');
        console.log(JSON.stringify(cloneVariant(src, dst, {}, docsDir, config), null, 2));
        return;
      }
      throw new Error(`Unknown variant subcommand: ${arg1}`);
    }

    if (sub === 'generate') {
      if (!arg1) throw new Error('Missing <job-id>');
      const kb = loadKbOrThrow(kbDir);
      const job = loadJobOrThrow(arg1, jobsDir);
      const matchReport = loadEvaluations(jobsDir)[arg1] ?? null;
      const res = await generateTailoredResume({
        kb,
        job,
        matchReport,
        variantId: typeof flags.variant === 'string' ? flags.variant : null,
        templateId: typeof flags.template === 'string' ? flags.template : null,
        docsDir,
        config,
        useAi,
        think,
        withReview,
        renderPdf,
      });
      console.log(JSON.stringify({
        doc_id: res.doc_id,
        version: res.version,
        status: res.status,
        pdf_rendered: res.pdf_rendered,
        pdf_error: res.pdf_error,
        ats_score: res.quality_report.dimensions.ats_compatibility.score,
        overall_quality_score: res.quality_report.overall_score,
        factual_errors: res.verification.error_count,
        factual_warnings: res.verification.warning_count,
        ai_meta: res.ai_meta,
        ai_error: res.ai_error,
        doc_dir: res.doc_dir,
      }, null, 2));
      return;
    }

    if (sub === 'preview') {
      if (!arg1) throw new Error('Missing <doc-id>');
      const loaded = loadGeneratedDocument(arg1, 'resume', docsDir);
      console.log(JSON.stringify({ doc_id: loaded.doc_id, status: loaded.document.status, header: loaded.document.header, section_order: loaded.document.section_order, pdf_path: loaded.pdf_path, sections: loaded.document.sections }, null, 2));
      return;
    }

    if (sub === 'compare') {
      if (!arg1) throw new Error('Missing <doc-id>');
      const loaded = loadGeneratedDocument(arg1, 'resume', docsDir);
      console.log(JSON.stringify(loaded.diff_report, null, 2));
      return;
    }

    if (sub === 'verify') {
      if (!arg1) throw new Error('Missing <doc-id>');
      const kb = loadKbOrThrow(kbDir);
      const loaded = loadGeneratedDocument(arg1, 'resume', docsDir);
      const job = loaded.document.job_id ? loadJobs(jobsDir).find((j) => j.job_id === loaded.document.job_id) ?? null : null;
      console.log(JSON.stringify(verifyExistingDocument(arg1, 'resume', kb, { docsDir, job }), null, 2));
      return;
    }

    if (sub === 'ats-check') {
      if (!arg1) throw new Error('Missing <doc-id>');
      const loaded = loadGeneratedDocument(arg1, 'resume', docsDir);
      const job = loaded.document.job_id ? loadJobs(jobsDir).find((j) => j.job_id === loaded.document.job_id) ?? null : null;
      const report = await analyzeResumeQuality({
        html: loaded.html || '',
        pdfPath: loaded.pdf_path,
        job,
        verification: loaded.qa_report?.verification ?? null,
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    if (sub === 'history') {
      console.log(JSON.stringify(listHistory(arg1 || null, docsDir), null, 2));
      return;
    }

    if (sub === 'restore') {
      if (!arg1) throw new Error('Missing <doc-id>@v<N>');
      console.log(JSON.stringify(restoreDocumentVersion(arg1, docsDir), null, 2));
      return;
    }

    throw new Error(`Unknown resume subcommand: ${sub}`);
  }

  if (group === 'cover-letter') {
    if (sub === 'generate') {
      if (!arg1) throw new Error('Missing <job-id>');
      const kb = loadKbOrThrow(kbDir);
      const job = loadJobOrThrow(arg1, jobsDir);
      const res = await generateCoverLetter({ kb, job, docsDir, config, useAi, renderPdf });
      console.log(JSON.stringify({
        doc_id: res.doc_id,
        version: res.version,
        status: res.status,
        pdf_rendered: res.pdf_rendered,
        factual_errors: res.verification.error_count,
        factual_warnings: res.verification.warning_count,
        doc_dir: res.doc_dir,
      }, null, 2));
      return;
    }
    if (sub === 'verify') {
      if (!arg1) throw new Error('Missing <doc-id>');
      const kb = loadKbOrThrow(kbDir);
      const loaded = loadGeneratedDocument(arg1, 'cover-letter', docsDir);
      const job = loaded.document.job_id ? loadJobs(jobsDir).find((j) => j.job_id === loaded.document.job_id) ?? null : null;
      console.log(JSON.stringify(verifyExistingDocument(arg1, 'cover-letter', kb, { docsDir, job }), null, 2));
      return;
    }
    throw new Error(`Unknown cover-letter subcommand: ${sub}`);
  }

  if (group === 'documents') {
    if (sub === 'pack') {
      if (!arg1) throw new Error('Missing <job-id>');
      const kb = loadKbOrThrow(kbDir);
      const job = loadJobOrThrow(arg1, jobsDir);
      const matchReport = loadEvaluations(jobsDir)[arg1] ?? null;
      const pack = await createApplicationPack({
        kb,
        job,
        matchReport,
        variantId: typeof flags.variant === 'string' ? flags.variant : null,
        templateId: typeof flags.template === 'string' ? flags.template : null,
        docsDir,
        config,
        useAi,
        think,
        withReview,
        renderPdf,
      });
      console.log(JSON.stringify({ package_id: pack.package_id, package_dir: pack.package_dir, manifest: pack.manifest }, null, 2));
      return;
    }
    if (sub === 'show') {
      if (!arg1) throw new Error('Missing <package-id>');
      console.log(JSON.stringify(loadApplicationPackage(arg1, docsDir), null, 2));
      return;
    }
    if (sub === 'export') {
      if (!arg1 || typeof flags.out !== 'string') throw new Error('Usage: documents export <package-id> --out <dir>');
      const pkg = loadApplicationPackage(arg1, docsDir);
      const targetDir = resolve(flags.out);
      mkdirSync(targetDir, { recursive: true });
      cpSync(pkg.package_dir, targetDir, { recursive: true });
      console.log(JSON.stringify({ exported: targetDir, package_id: pkg.package_id, files: pkg.files }, null, 2));
      return;
    }
    throw new Error(`Unknown documents subcommand: ${sub}`);
  }

  throw new Error(`Unknown command: ${group}. Run with --help for usage.`);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`resume-cli error: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
