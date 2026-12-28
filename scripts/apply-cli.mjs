#!/usr/bin/env node
// @ts-check
/**
 * scripts/apply-cli.mjs — Phase 6 AI Application Copilot & Browser-Assisted
 * Application CLI.
 *
 * Commands (18 total):
 *   preflight <job-id>
 *   prepare <job-id> [--from-file <questions.json>] [--with-ai] [--think]
 *   questions <job-id> [--from-file <questions.json>] [--url <url>]
 *   answers generate <job-id> [--from-file <questions.json>] [--with-ai] [--think]
 *   answers review <app-id>
 *   answers approve <app-id|answer-id> [--text <value>]
 *   answers edit <answer-id> --text <value>
 *   answers reject <answer-id> [--note <text>]
 *   documents <job-id>
 *   review <app-id> [--approve-prefill]
 *   browser open <app-id> [--persistent-consent]
 *   browser inspect <app-id> [--url <url>] [--keep-open]
 *   browser prefill <app-id> --confirm-prefill [--persistent-consent] [--keep-open]
 *   browser status
 *   mark-submitted <app-id> --confirm-submitted [--evidence <ref>] [--note <text>]
 *   history [<app-id>]
 *   followup <app-id> [--days <n>] [--due <YYYY-MM-DD>] [--kind <k>] [--complete <id>] [--dismiss <id>]
 *   export <app-id> [--format json|md|csv] [--out <file>]
 *
 * Safeguards:
 *   - Never auto-submits applications or clicks Submit / Apply / Send.
 *   - Never approves answers automatically.
 *   - Never overrides a Phase 4 `not_eligible` veto.
 *   - Never sends follow-up emails automatically (drafts only).
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import { DEFAULT_KB_DIR, kbFilePath, loadKnowledgeBase } from '../lib/candidate-kb.mjs';
import { DEFAULT_JOBS_DATA_DIR } from '../lib/job-source-registry.mjs';
import { loadJobs } from '../lib/job-store.mjs';
import { loadEvaluations } from '../lib/match-store.mjs';
import { projectVerifiedCandidate } from '../lib/skill-taxonomy.mjs';
import { DEFAULT_DOCUMENTS_DIR, loadApplicationPackage, loadGeneratedDocument } from '../lib/resume-store.mjs';
import { runApplicationPreflight } from '../lib/application-state.mjs';
import {
  generateAnswersForFields,
  normalizeFormField,
  updateAnswerRecord,
  validateAnswerForField,
} from '../lib/answer-intelligence.mjs';
import { selectAtsAdapter } from '../lib/ats-adapters.mjs';
import {
  DEFAULT_BROWSER_PROFILE_DIR,
  getBrowserStatus,
  inspectForm,
  matchAnswersToFields,
  openVisibleBrowser,
  prefillForm,
} from '../lib/browser-copilot.mjs';
import {
  computeApplicationAnswersHash,
  createOrUpdateApplication,
  DEFAULT_APPS_DIR,
  exportApplicationsCsv,
  getApplication,
  listApplications,
  loadAnswerBank,
  loadApplicationEvents,
  loadFollowups,
  makeApplicationId,
  renderApplicationReviewMarkdown,
  saveApplicationReport,
  scheduleFollowup,
  transitionAndSaveApplication,
  updateFollowupStatus,
  upsertAnswerBankRecords,
} from '../lib/application-store.mjs';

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
  console.log(`RoleVeda — AI Application Copilot CLI (Phase 6)

Usage:
  node scripts/apply-cli.mjs preflight <job-id>
  node scripts/apply-cli.mjs prepare <job-id> [--from-file <questions.json>] [--with-ai] [--think]
  node scripts/apply-cli.mjs questions <job-id> [--from-file <questions.json>] [--url <url>]
  node scripts/apply-cli.mjs answers generate <job-id> [--from-file <questions.json>] [--with-ai] [--think]
  node scripts/apply-cli.mjs answers review <app-id>
  node scripts/apply-cli.mjs answers approve <app-id|answer-id> [--text <value>]
  node scripts/apply-cli.mjs answers edit <answer-id> --text <value>
  node scripts/apply-cli.mjs answers reject <answer-id> [--note <text>]
  node scripts/apply-cli.mjs documents <job-id>
  node scripts/apply-cli.mjs review <app-id> [--approve-prefill]
  node scripts/apply-cli.mjs browser open <app-id> [--persistent-consent]
  node scripts/apply-cli.mjs browser inspect <app-id> [--url <url>] [--keep-open]
  node scripts/apply-cli.mjs browser prefill <app-id> --confirm-prefill [--persistent-consent] [--keep-open]
  node scripts/apply-cli.mjs browser status
  node scripts/apply-cli.mjs mark-submitted <app-id> --confirm-submitted [--evidence <ref>] [--note <text>]
  node scripts/apply-cli.mjs history [<app-id>]
  node scripts/apply-cli.mjs followup <app-id> [--days <n>] [--due <YYYY-MM-DD>] [--kind <k>] [--complete <id>] [--dismiss <id>]
  node scripts/apply-cli.mjs export <app-id> [--format json|md|csv] [--out <file>]

Global flags:
  --kb-dir <dir>       Candidate KB dir (default: data/knowledge-base)
  --jobs-dir <dir>     Jobs data dir (default: data/jobs)
  --docs-dir <dir>     Documents dir (default: data/documents)
  --apps-dir <dir>     Applications dir (default: data/applications)
  --profile-dir <dir>  Dedicated browser profile dir (default: data/browser-profile)
  --json               Emit JSON output`);
}

function loadKbOrEmpty(kbDir) {
  if (!existsSync(kbFilePath(kbDir))) return { facts: [], personal: {}, profile_version: '' };
  return loadKnowledgeBase(kbDir);
}

function loadJobOrThrow(jobId, jobsDir) {
  const job = loadJobs(jobsDir).find((j) => j.job_id === jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);
  return job;
}

function findLatestPackageForJob(jobId, docsDir) {
  const pkgRoot = join(resolve(docsDir), 'packages');
  if (!existsSync(pkgRoot)) return null;
  let best = null;
  for (const name of readdirSync(pkgRoot).sort()) {
    try {
      const pkg = loadApplicationPackage(name, docsDir);
      const m = pkg.manifest;
      if (m?.job_id === jobId) {
        if (!best || String(m.created_at ?? '') > String(best.created_at ?? '')) {
          let status = 'needs_review';
          let atsScore = null;
          if (m.resume_doc_id) {
            try {
              const r = loadGeneratedDocument(m.resume_doc_id, 'resume', docsDir);
              status = r.qa_report?.status ?? r.document?.status ?? status;
              atsScore = r.ats_report?.score ?? null;
            } catch {}
          }
          best = {
            package_id: pkg.package_id,
            package_dir: pkg.package_dir,
            job_id: m.job_id,
            profile_version: m.profile_version ?? null,
            doc_id: m.resume_doc_id ?? null,
            cover_letter_doc_id: m.cover_letter_doc_id ?? null,
            resume_pdf_path: m.resume_pdf ? join(pkg.package_dir, m.resume_pdf) : (m.resume_doc_id ? join(resolve(docsDir), 'generated', m.resume_doc_id, 'resume.pdf') : null),
            cover_letter_pdf_path: m.cover_letter_pdf ? join(pkg.package_dir, m.cover_letter_pdf) : null,
            status,
            ats_score: atsScore,
            created_at: m.created_at ?? '',
            files: pkg.files,
          };
        }
      }
    } catch {
      // skip invalid package dir
    }
  }
  return best;
}

function loadQuestionsFromFile(filePath, sourceUrl = '') {
  const abs = resolve(String(filePath));
  if (!existsSync(abs)) throw new Error(`Questions file not found: ${abs}`);
  const parsed = JSON.parse(readFileSync(abs, 'utf8'));
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.questions) ? parsed.questions : []);
  return list.map((q) => normalizeFormField(q, sourceUrl));
}

function emit(data, asJson, humanLines) {
  if (asJson) console.log(JSON.stringify(data, null, 2));
  else console.log(humanLines.join('\n'));
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || positionals.length === 0) {
    printHelp();
    process.exit(flags.help ? 0 : 1);
  }

  const kbDir = String(flags['kb-dir'] || DEFAULT_KB_DIR);
  const jobsDir = String(flags['jobs-dir'] || DEFAULT_JOBS_DATA_DIR);
  const docsDir = String(flags['docs-dir'] || DEFAULT_DOCUMENTS_DIR);
  const appsDir = String(flags['apps-dir'] || DEFAULT_APPS_DIR);
  const profileDir = String(flags['profile-dir'] || DEFAULT_BROWSER_PROFILE_DIR);
  const asJson = Boolean(flags.json);
  const cmd = positionals[0];
  const sub = positionals[1];

  if (cmd === 'preflight') {
    const jobId = positionals[1];
    if (!jobId) throw new Error('Usage: preflight <job-id>');
    const kb = loadKbOrEmpty(kbDir);
    const candidate = projectVerifiedCandidate(kb);
    const job = loadJobOrThrow(jobId, jobsDir);
    const evals = loadEvaluations(jobsDir);
    const matchReport = evals[jobId] ?? null;
    const resumePkg = findLatestPackageForJob(jobId, docsDir);
    const existingApps = listApplications(appsDir);
    const preflight = runApplicationPreflight({ job, candidate, matchReport, resumePkg, existingApplications: existingApps });
    emit(preflight, asJson, [
      `Preflight for ${job.job_id} (${job.company} — ${job.job_title}): ${preflight.outcome}`,
      `ATS vendor: ${preflight.ats_vendor ?? 'unknown'}`,
      ...preflight.blocking_reasons.map((b) => `  [BLOCK] ${b.message}`),
      ...preflight.warnings.map((w) => `  [WARN]  ${w.message}`),
      ...preflight.actionable_fixes.map((f) => `  [FIX]   ${f}`),
    ]);
    return;
  }

  if (cmd === 'documents') {
    const jobId = positionals[1];
    if (!jobId) throw new Error('Usage: documents <job-id>');
    const pkg = findLatestPackageForJob(jobId, docsDir);
    if (!pkg) throw new Error(`No application document package found for job "${jobId}". Generate one via scripts/resume-cli.mjs documents pack ${jobId}.`);
    emit(pkg, asJson, [
      `Package: ${pkg.package_id} (job: ${pkg.job_id})`,
      `Resume Doc: ${pkg.doc_id} (status: ${pkg.status}, ATS: ${pkg.ats_score ?? 'N/A'})`,
      `Cover Letter: ${pkg.cover_letter_doc_id ?? 'none'}`,
      `Files: ${pkg.files.join(', ')}`,
    ]);
    return;
  }

  if (cmd === 'questions') {
    const jobId = positionals[1];
    if (!jobId) throw new Error('Usage: questions <job-id> [--from-file <json>] [--url <url>]');
    const job = loadJobOrThrow(jobId, jobsDir);
    const url = String(flags.url || job.application_url || job.job_url || '');
    let fields;
    if (flags['from-file']) {
      fields = loadQuestionsFromFile(String(flags['from-file']), url);
    } else if (url) {
      const inspected = await inspectForm(url, { appsDir, profileDir });
      if (inspected.status === 'handoff_required') {
        emit(inspected, asJson, [`HANDOFF REQUIRED: ${inspected.restriction.reason}`]);
        return;
      }
      fields = inspected.fields;
    } else {
      throw new Error('Provide --from-file <questions.json> or ensure job has an application_url.');
    }
    emit({ job_id: jobId, url, fields }, asJson, [
      `Extracted ${fields.length} question(s) for ${jobId}:`,
      ...fields.map((f) => `  - [${f.normalized_type}] ${f.original_label} (${f.input_type}${f.required ? ', required' : ''}${f.max_length ? `, max ${f.max_length}` : ''})`),
    ]);
    return;
  }

  if (cmd === 'prepare' || (cmd === 'answers' && sub === 'generate')) {
    const jobId = cmd === 'prepare' ? positionals[1] : positionals[2];
    if (!jobId) throw new Error(`Usage: ${cmd === 'prepare' ? 'prepare' : 'answers generate'} <job-id> [--from-file <json>] [--with-ai] [--think]`);
    const kb = loadKbOrEmpty(kbDir);
    const candidate = projectVerifiedCandidate(kb);
    const job = loadJobOrThrow(jobId, jobsDir);
    const evals = loadEvaluations(jobsDir);
    const matchReport = evals[jobId] ?? null;
    const resumePkg = findLatestPackageForJob(jobId, docsDir);
    const existingApps = listApplications(appsDir);
    const appUrl = String(flags.url || job.application_url || job.job_url || '');
    const fields = flags['from-file'] ? loadQuestionsFromFile(String(flags['from-file']), appUrl) : [];
    const bank = loadAnswerBank(appsDir);

    const gen = fields.length
      ? await generateAnswersForFields({
        fields,
        kb,
        candidate,
        job,
        answerBank: bank,
        useAi: Boolean(flags['with-ai']),
        think: Boolean(flags.think),
      })
      : { results: [], newly_outdated_ids: [] };

    const updatedBank = bank.map((r) => (gen.newly_outdated_ids.includes(r.answer_id) ? updateAnswerRecord(r, { action: 'outdate' }) : r));
    const newRecords = gen.results.map((r) => r.answer).filter((a) => a && !a.reused);
    upsertAnswerBankRecords([...updatedBank, ...newRecords], appsDir);

    const mappings = gen.results.map((r) => ({ field: r.field, answer: r.answer }));
    const missingReq = gen.results
      .filter((r) => r.field.required && r.field.input_type !== 'file' && !String(r.answer?.approved_answer ?? r.answer?.draft_answer ?? '').trim())
      .map((r) => r.field.original_label);

    const preflight = runApplicationPreflight({
      job,
      candidate,
      matchReport,
      resumePkg,
      existingApplications: existingApps,
      missingRequiredAnswers: missingReq,
    });

    const app = createOrUpdateApplication({
      application_id: makeApplicationId(jobId),
      job_id: jobId,
      company: job.company,
      job_title: job.job_title,
      application_url: appUrl,
      ats_provider: selectAtsAdapter(appUrl || 'https://example.com'),
      state: preflight.outcome === 'not_eligible' ? 'discovered' : 'ready_for_review',
      preflight_outcome: preflight.outcome,
      resume_package_id: resumePkg?.package_id ?? null,
      resume_doc_id: resumePkg?.doc_id ?? null,
      cover_letter_doc_id: resumePkg?.cover_letter_doc_id ?? null,
      answer_bank_refs: gen.results.map((r) => r.answer?.answer_id).filter(Boolean),
      answers_content_hash: computeApplicationAnswersHash({
        fieldMappings: mappings,
        resumePdf: resumePkg?.resume_pdf_path ?? null,
        coverLetterPdf: resumePkg?.cover_letter_pdf_path ?? null,
      }),
      fields,
    }, appsDir);

    const reportPaths = saveApplicationReport(app, {
      preflight,
      answerRecords: gen.results.map((r) => r.answer).filter(Boolean),
      matchSummary: matchReport ? {
        eligibility: matchReport.eligibility?.status,
        match_score: matchReport.match_score,
        match_confidence: matchReport.match_confidence,
      } : null,
    }, appsDir);

    emit({ application: app, preflight, answers: gen.results, reports: reportPaths }, asJson, [
      `Prepared application: ${app.application_id} (${app.company} — ${app.job_title})`,
      `Preflight: ${preflight.outcome} | State: ${app.state} | ATS: ${app.ats_provider}`,
      `Answers generated/reused: ${gen.results.filter((r) => r.answer).length} | Outdated invalidated: ${gen.newly_outdated_ids.length}`,
      `Review report: ${reportPaths.md_path}`,
    ]);
    return;
  }

  if (cmd === 'answers' && sub === 'review') {
    const appId = positionals[2];
    const app = getApplication(appId, appsDir);
    if (!app) throw new Error(`Application not found: ${appId}`);
    const bank = loadAnswerBank(appsDir);
    const records = bank.filter((a) => (app.answer_bank_refs ?? []).includes(a.answer_id));
    const kb = loadKbOrEmpty(kbDir);
    const candidate = projectVerifiedCandidate(kb);
    const matched = matchAnswersToFields(app.fields ?? [], records).map((m) => ({
      ...m,
      validation: m.answer ? validateAnswerForField(m.field, m.answer, candidate) : null,
    }));
    emit({ application_id: appId, items: matched }, asJson, [
      `Answers for ${appId} (${matched.length} field(s)):`,
      ...matched.map((m) => {
        const a = m.answer;
        const val = a ? String(a.approved_answer ?? a.draft_answer ?? '') : '';
        const errTag = m.validation && !m.validation.valid ? ` [INVALID: ${m.validation.errors.map((e) => e.code).join(',')}]` : '';
        return `  - ${a?.answer_id ?? 'NONE'} | ${m.field.original_label} | ${a?.approval_state ?? 'unanswered'} | ${val.length} chars${errTag}`;
      }),
    ]);
    return;
  }

  if (cmd === 'answers' && (sub === 'approve' || sub === 'edit' || sub === 'reject')) {
    const targetId = positionals[2];
    if (!targetId) throw new Error(`Usage: answers ${sub} <id>`);
    const bank = loadAnswerBank(appsDir);
    const app = sub === 'approve' ? getApplication(targetId, appsDir) : null;
    if (app) {
      // Approve all valid non-sensitive non-empty pending answers attached to app
      const updated = [];
      const nextBank = bank.map((rec) => {
        if (!(app.answer_bank_refs ?? []).includes(rec.answer_id)) return rec;
        if (rec.category === 'demographic_sensitive' || rec.approval_state === 'rejected' || rec.approval_state === 'outdated') return rec;
        if (!String(rec.draft_answer ?? rec.approved_answer ?? '').trim()) return rec;
        const nxt = updateAnswerRecord(rec, { action: 'approve' });
        updated.push(nxt.answer_id);
        return nxt;
      });
      upsertAnswerBankRecords(nextBank, appsDir);
      emit({ application_id: targetId, approved_ids: updated }, asJson, [
        `Approved ${updated.length} non-sensitive answer(s) for ${targetId}. Sensitive/empty/rejected fields were left untouched.`,
      ]);
      return;
    }

    const idx = bank.findIndex((a) => a.answer_id === targetId);
    if (idx === -1) throw new Error(`Answer record not found: ${targetId}`);
    const nextRec = updateAnswerRecord(bank[idx], {
      action: sub,
      text: flags.text !== undefined ? String(flags.text) : undefined,
      note: flags.note ? String(flags.note) : undefined,
    });
    bank[idx] = nextRec;
    upsertAnswerBankRecords(bank, appsDir);
    emit(nextRec, asJson, [`${sub.toUpperCase()} ${nextRec.answer_id} -> state: ${nextRec.approval_state}`]);
    return;
  }

  if (cmd === 'review') {
    const appId = positionals[1];
    const app = getApplication(appId, appsDir);
    if (!app) throw new Error(`Application not found: ${appId}`);
    const bank = loadAnswerBank(appsDir);
    const records = bank.filter((a) => (app.answer_bank_refs ?? []).includes(a.answer_id));
    if (flags['approve-prefill']) {
      if (app.preflight_outcome === 'not_eligible') {
        throw new Error('Cannot approve prefill for a job with Phase 4 deterministic eligibility failure (not_eligible).');
      }
      const next = transitionAndSaveApplication(appId, 'approved_for_prefill', { userApprovedPrefill: true, note: 'CLI explicit review approval' }, appsDir);
      emit(next, asJson, [`Approved application ${appId} for browser prefill (state: ${next.state}). Final submit remains strictly manual.`]);
      return;
    }
    const md = renderApplicationReviewMarkdown(app, { answerRecords: records });
    emit({ application: app, answers: records }, asJson, [md]);
    return;
  }

  if (cmd === 'browser') {
    if (sub === 'status') {
      const st = getBrowserStatus(appsDir);
      emit(st, asJson, [JSON.stringify(st, null, 2)]);
      return;
    }
    const appId = positionals[2];
    const app = getApplication(appId, appsDir);
    if (!app) throw new Error(`Application not found: ${appId}`);
    const url = String(flags.url || app.application_url);

    if (sub === 'open') {
      const res = await openVisibleBrowser(url, {
        applicationId: appId,
        persistentConsent: Boolean(flags['persistent-consent']),
        profileDir,
        appsDir,
      });
      emit(res, asJson, [`Opened visible browser for ${appId} (adapter: ${res.adapter}, status: ${res.status})`]);
      return;
    }
    if (sub === 'inspect') {
      const res = await inspectForm(url, {
        applicationId: appId,
        appsDir,
        profileDir,
        keepOpen: Boolean(flags['keep-open']),
      });
      if (res.status === 'inspected') {
        createOrUpdateApplication({ ...app, fields: res.fields, ats_provider: res.adapter }, appsDir);
      }
      emit(res, asJson, [
        `Inspect ${appId}: ${res.status} (adapter: ${res.adapter}, fields: ${res.fields.length})`,
        ...(res.restriction?.restricted ? [`  HANDOFF: ${res.restriction.reason}`] : []),
      ]);
      return;
    }
    if (sub === 'prefill') {
      if (!flags['confirm-prefill']) {
        throw new Error('Browser prefill requires explicit `--confirm-prefill` flag after reviewing answers.');
      }
      if (app.state !== 'approved_for_prefill') {
        throw new Error(`Application ${appId} must be in state "approved_for_prefill" (current: "${app.state}"). Run \`review ${appId} --approve-prefill\` first.`);
      }
      const bank = loadAnswerBank(appsDir);
      const records = bank.filter((a) => (app.answer_bank_refs ?? []).includes(a.answer_id));
      const resumePkg = findLatestPackageForJob(app.job_id, docsDir);
      const kb = loadKbOrEmpty(kbDir);
      const candidate = projectVerifiedCandidate(kb);
      const mappings = matchAnswersToFields(app.fields ?? [], records).map((m) => (
        m.field.input_type === 'file'
          ? { field: m.field, attachment_path: resumePkg?.resume_pdf_path ?? null, attachment_verified: resumePkg?.status === 'verified' }
          : m
      ));
      const res = await prefillForm(url, mappings, {
        applicationId: appId,
        userApprovedPrefill: true,
        appState: app.state,
        candidate,
        allowedDocsRoot: docsDir,
        persistentConsent: Boolean(flags['persistent-consent']),
        profileDir,
        appsDir,
        keepOpen: Boolean(flags['keep-open']),
      });
      if (res.status === 'prefilled') {
        transitionAndSaveApplication(appId, 'prefilled', { note: `Prefilled ${res.prefilled.length} field(s)` }, appsDir);
        transitionAndSaveApplication(appId, 'awaiting_user_submission', { note: 'Awaiting manual user submission' }, appsDir);
      }
      emit(res, asJson, [
        `Prefill ${appId}: ${res.status} (prefilled: ${res.prefilled.length}, skipped: ${res.skipped.length}, submit_clicked: ${res.submit_clicked})`,
        'Review the form in the visible browser and click Submit manually when ready.',
      ]);
      return;
    }
    throw new Error(`Unknown browser subcommand: ${sub}`);
  }

  if (cmd === 'mark-submitted') {
    const appId = positionals[1];
    if (!flags['confirm-submitted'] && !flags.evidence) {
      throw new Error('Explicit `--confirm-submitted` (or `--evidence <ref>`) is required to record submission.');
    }
    const next = transitionAndSaveApplication(appId, 'submitted_user_confirmed', {
      userConfirmed: Boolean(flags['confirm-submitted']),
      confirmationEvidenceRef: flags.evidence ? String(flags.evidence) : null,
      note: flags.note ? String(flags.note) : 'User confirmed manual submission',
    }, appsDir);
    const fup = scheduleFollowup({ applicationId: appId, daysAfter: 7, company: next.company, jobTitle: next.job_title }, appsDir);
    emit({ application: next, followup: fup }, asJson, [
      `Marked ${appId} as submitted_user_confirmed (at ${next.submitted_at}).`,
      `Scheduled follow-up reminder ${fup.followup_id} for ${fup.due_date} (draft only — no auto-email).`,
    ]);
    return;
  }

  if (cmd === 'history') {
    const appId = positionals[1] ?? null;
    const apps = appId ? [getApplication(appId, appsDir)].filter(Boolean) : listApplications(appsDir);
    const events = loadApplicationEvents(appId, appsDir);
    emit({ applications: apps, events }, asJson, [
      `Applications (${apps.length}):`,
      ...apps.map((a) => `  - ${a.application_id} | ${a.company} — ${a.job_title} | ${a.state} | followup: ${a.followup_date ?? 'none'}`),
      `Audit events: ${events.length}`,
    ]);
    return;
  }

  if (cmd === 'followup') {
    const appId = positionals[1];
    if (!appId) throw new Error('Usage: followup <app-id> [--days <n>] [--due <YYYY-MM-DD>] [--kind <k>] [--complete <id>] [--dismiss <id>]');
    if (flags.complete) {
      const updated = updateFollowupStatus(String(flags.complete), 'completed', appsDir);
      emit(updated, asJson, [`Follow-up ${updated.followup_id} -> completed`]);
      return;
    }
    if (flags.dismiss) {
      const updated = updateFollowupStatus(String(flags.dismiss), 'dismissed', appsDir);
      emit(updated, asJson, [`Follow-up ${updated.followup_id} -> dismissed`]);
      return;
    }
    if (flags.days || flags.due || flags.kind) {
      const rec = scheduleFollowup({
        applicationId: appId,
        daysAfter: flags.days ? Number(flags.days) : 7,
        dueDate: flags.due ? String(flags.due) : null,
        kind: flags.kind ? String(flags.kind) : 'post_submission_followup',
      }, appsDir);
      emit(rec, asJson, [`Scheduled ${rec.followup_id} for ${rec.due_date} (auto_send: false):\n\n${rec.draft_message}`]);
      return;
    }
    const items = loadFollowups(appsDir).filter((f) => f.application_id === appId);
    emit(items, asJson, items.length ? items.map((f) => `  - ${f.followup_id} | ${f.kind} | due ${f.due_date} | ${f.status}`) : ['No follow-ups scheduled.']);
    return;
  }

  if (cmd === 'export') {
    const appId = positionals[1];
    const fmt = String(flags.format || 'json').toLowerCase();
    let content;
    if (fmt === 'csv') {
      content = exportApplicationsCsv(appsDir);
    } else {
      const app = getApplication(appId, appsDir);
      if (!app) throw new Error(`Application not found: ${appId}`);
      const bank = loadAnswerBank(appsDir);
      const records = bank.filter((a) => (app.answer_bank_refs ?? []).includes(a.answer_id));
      content = fmt === 'md'
        ? renderApplicationReviewMarkdown(app, { answerRecords: records })
        : JSON.stringify({ application: app, answers: records, events: loadApplicationEvents(appId, appsDir) }, null, 2) + '\n';
    }
    if (flags.out) {
      writeFileSync(resolve(String(flags.out)), content, 'utf8');
      emit({ exported: resolve(String(flags.out)), format: fmt }, asJson, [`Exported (${fmt}) -> ${resolve(String(flags.out))}`]);
    } else {
      console.log(content);
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
