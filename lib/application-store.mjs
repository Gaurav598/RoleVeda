// @ts-check
/**
 * lib/application-store.mjs — Local-first persistence, duplicate guard,
 * append-only audit trail, tracker export, and follow-up reminder/draft store.
 *
 * Layout (all under `data/applications/`, ignored by `.gitignore`):
 *   applications.json        — canonical application records & tracker fields
 *   answer-bank.json         — reusable answer bank with approval history
 *   events.jsonl             — append-only audit trail (zero secrets/tokens!)
 *   followups.json           — follow-up reminders & message drafts (NO auto-email)
 *   reports/<app-id>.json    — review & preflight snapshot
 *   reports/<app-id>.md      — human-readable application audit summary
 */

import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { applicationAnswersContentHash } from '../application-answers.mjs';
import { ApplicationStateError, transitionApplicationState } from './application-state.mjs';

export const DEFAULT_APPS_DIR = join('data', 'applications');

const FORBIDDEN_SECRET_KEYS_RE = /^(?:cookie|cookies|set-cookie|password|passwd|secret|token|access_token|refresh_token|id_token|authorization|api_key|apikey|session_token|csrf)$/i;

function safeId(id, label = 'id') {
  const s = String(id ?? '').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!s || s === '.' || s === '..') throw new Error(`Invalid ${label}: "${id}"`);
  return s.slice(0, 96);
}

export function assertInsideApps(targetPath, rootDir = DEFAULT_APPS_DIR) {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) {
    throw new Error(`Unsafe application path escapes root (${absRoot}): ${absTarget}`);
  }
  if (existsSync(absTarget) && lstatSync(absTarget).isSymbolicLink()) {
    throw new Error(`Refusing to touch symlink: ${absTarget}`);
  }
  return absTarget;
}

export function ensureAppsLayout(appsDir = DEFAULT_APPS_DIR) {
  const root = resolve(appsDir);
  const dirs = {
    root,
    reports: join(root, 'reports'),
  };
  for (const d of Object.values(dirs)) {
    mkdirSync(d, { recursive: true });
    if (lstatSync(d).isSymbolicLink()) {
      throw new Error(`Applications directory must not be a symlink: ${d}`);
    }
  }
  return dirs;
}

export function writeAppsAtomic(filePath, content, rootDir = DEFAULT_APPS_DIR) {
  const target = assertInsideApps(filePath, rootDir);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    try {
      renameSync(tmp, target);
      return target;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break;
    }
  }
  try { unlinkSync(tmp); } catch {}
  throw lastErr;
}

/**
 * Strip forbidden secret/session/cookie keys recursively so nothing sensitive
 * can ever enter `applications.json`, `events.jsonl`, or exported reports.
 */
export function stripSensitiveKeys(value) {
  if (Array.isArray(value)) return value.map(stripSensitiveKeys);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEYS_RE.test(k)) continue;
    out[k] = stripSensitiveKeys(v);
  }
  return out;
}

function appsFile(appsDir) { return join(resolve(appsDir), 'applications.json'); }
function bankFile(appsDir) { return join(resolve(appsDir), 'answer-bank.json'); }
function eventsFile(appsDir) { return join(resolve(appsDir), 'events.jsonl'); }
function followupsFile(appsDir) { return join(resolve(appsDir), 'followups.json'); }

export function makeApplicationId(jobId) {
  return `app_${createHash('sha256').update(String(jobId), 'utf8').digest('hex').slice(0, 12)}`;
}

// ---------------------------------------------------------------------------
// Append-only audit events
// ---------------------------------------------------------------------------
export function appendApplicationEvent(event, appsDir = DEFAULT_APPS_DIR) {
  const dirs = ensureAppsLayout(appsDir);
  const target = assertInsideApps(eventsFile(dirs.root), dirs.root);
  const sanitized = stripSensitiveKeys({
    at: new Date().toISOString(),
    ...event,
  });
  appendFileSync(target, JSON.stringify(sanitized) + '\n', 'utf8');
  return sanitized;
}

export function loadApplicationEvents(applicationId = null, appsDir = DEFAULT_APPS_DIR) {
  const p = eventsFile(appsDir);
  if (!existsSync(p)) return [];
  const rows = readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
  return applicationId ? rows.filter((r) => r.application_id === applicationId) : rows;
}

// ---------------------------------------------------------------------------
// Canonical applications store (with duplicate guard)
// ---------------------------------------------------------------------------
export function loadApplicationsMap(appsDir = DEFAULT_APPS_DIR) {
  const p = appsFile(appsDir);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return parsed?.applications && typeof parsed.applications === 'object' ? parsed.applications : {};
  } catch {
    return {};
  }
}

export function listApplications(appsDir = DEFAULT_APPS_DIR) {
  return Object.values(loadApplicationsMap(appsDir))
    .sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
}

export function getApplication(appId, appsDir = DEFAULT_APPS_DIR) {
  const map = loadApplicationsMap(appsDir);
  return map[appId] ?? null;
}

export function findApplicationsByJob(jobId, appsDir = DEFAULT_APPS_DIR) {
  return listApplications(appsDir).filter((a) => a.job_id === jobId);
}

function saveApplicationsMap(map, appsDir) {
  const dirs = ensureAppsLayout(appsDir);
  const payload = {
    schema_version: 1,
    updated_at: new Date().toISOString(),
    applications: stripSensitiveKeys(map),
  };
  return writeAppsAtomic(appsFile(dirs.root), JSON.stringify(payload, null, 2) + '\n', dirs.root);
}

/**
 * Compute deterministic answer snapshot content hash via existing
 * `application-answers.mjs` contract.
 */
export function computeApplicationAnswersHash({ fieldMappings = [], resumePdf = null, coverLetterPdf = null } = {}) {
  const freeText = [];
  const selections = [];
  const fieldValues = [];
  const files = [];
  for (const m of fieldMappings) {
    const f = m?.field;
    const a = m?.answer;
    if (!f) continue;
    if (f.input_type === 'file') {
      if (m.attachment_path) files.push({ label: f.original_label, path: m.attachment_path });
      continue;
    }
    const val = String(a?.approved_answer ?? a?.draft_answer ?? '');
    if (!val) continue;
    if (f.input_type === 'textarea') freeText.push({ label: f.original_label, answer: val });
    else if (['select', 'radio', 'checkbox'].includes(f.input_type)) selections.push({ label: f.original_label, value: val });
    else fieldValues.push({ label: f.original_label, value: val });
  }
  if (resumePdf) files.push({ label: 'Resume', path: resumePdf });
  if (coverLetterPdf) files.push({ label: 'Cover Letter', path: coverLetterPdf });
  return applicationAnswersContentHash({ freeText, selections, fieldValues, files });
}

export function createOrUpdateApplication(record, appsDir = DEFAULT_APPS_DIR) {
  const map = loadApplicationsMap(appsDir);
  const existingForJob = Object.values(map).find((a) => a.job_id === record.job_id);
  if (existingForJob && existingForJob.application_id !== record.application_id) {
    if (['submitted_user_confirmed', 'interview', 'offer'].includes(existingForJob.state)) {
      throw new ApplicationStateError(
        'DUPLICATE_APPLICATION',
        `A submitted application already exists for job "${record.job_id}" (${existingForJob.application_id}, state: ${existingForJob.state}).`,
      );
    }
    // Reuse existing non-submitted record ID to prevent duplicate drafts for the same job
    record = { ...existingForJob, ...record, application_id: existingForJob.application_id };
  }

  const nowIso = new Date().toISOString();
  const appId = safeId(record.application_id || makeApplicationId(record.job_id), 'application_id');
  const prev = map[appId];
  const saved = {
    application_id: appId,
    job_id: record.job_id,
    company: record.company ?? prev?.company ?? '',
    job_title: record.job_title ?? prev?.job_title ?? '',
    application_url: record.application_url ?? prev?.application_url ?? '',
    ats_provider: record.ats_provider ?? prev?.ats_provider ?? 'generic',
    state: record.state ?? prev?.state ?? 'discovered',
    preflight_outcome: record.preflight_outcome ?? prev?.preflight_outcome ?? null,
    submitted_at: record.submitted_at ?? prev?.submitted_at ?? null,
    resume_package_id: record.resume_package_id ?? prev?.resume_package_id ?? null,
    resume_doc_id: record.resume_doc_id ?? prev?.resume_doc_id ?? null,
    cover_letter_doc_id: record.cover_letter_doc_id ?? prev?.cover_letter_doc_id ?? null,
    answer_bank_refs: [...new Set(record.answer_bank_refs ?? prev?.answer_bank_refs ?? [])],
    answers_content_hash: record.answers_content_hash ?? prev?.answers_content_hash ?? null,
    fields: record.fields ?? prev?.fields ?? [],
    followup_date: record.followup_date ?? prev?.followup_date ?? null,
    notes: record.notes ?? prev?.notes ?? '',
    confirmation_evidence_ref: record.confirmation_evidence_ref ?? prev?.confirmation_evidence_ref ?? null,
    potentially_submitted: Boolean(record.potentially_submitted ?? prev?.potentially_submitted ?? false),
    last_failure_reason: record.last_failure_reason ?? prev?.last_failure_reason ?? null,
    created_at: prev?.created_at ?? nowIso,
    updated_at: nowIso,
  };
  map[appId] = saved;
  saveApplicationsMap(map, appsDir);
  appendApplicationEvent({
    type: prev ? 'application_updated' : 'application_created',
    application_id: appId,
    job_id: saved.job_id,
    state: saved.state,
  }, appsDir);
  return saved;
}

export function transitionAndSaveApplication(appId, nextState, opts = {}, appsDir = DEFAULT_APPS_DIR) {
  const current = getApplication(appId, appsDir);
  if (!current) throw new Error(`Application not found: ${appId}`);
  const next = transitionApplicationState(current, nextState, opts);
  const map = loadApplicationsMap(appsDir);
  map[appId] = next;
  saveApplicationsMap(map, appsDir);
  appendApplicationEvent({
    type: 'state_transition',
    application_id: appId,
    job_id: next.job_id,
    from: current.state,
    to: next.state,
    user_confirmed: Boolean(opts.userConfirmed || opts.userApprovedPrefill),
    note: opts.note ?? null,
  }, appsDir);
  return next;
}

// ---------------------------------------------------------------------------
// Reusable Answer Bank store
// ---------------------------------------------------------------------------
export function loadAnswerBank(appsDir = DEFAULT_APPS_DIR) {
  const p = bankFile(appsDir);
  if (!existsSync(p)) return [];
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(parsed?.answers) ? parsed.answers : [];
  } catch {
    return [];
  }
}

export function saveAnswerBank(answers, appsDir = DEFAULT_APPS_DIR) {
  const dirs = ensureAppsLayout(appsDir);
  const payload = {
    schema_version: 1,
    updated_at: new Date().toISOString(),
    answers: stripSensitiveKeys(answers ?? []),
  };
  return writeAppsAtomic(bankFile(dirs.root), JSON.stringify(payload, null, 2) + '\n', dirs.root);
}

export function upsertAnswerBankRecords(records, appsDir = DEFAULT_APPS_DIR) {
  const current = loadAnswerBank(appsDir);
  const byId = new Map(current.map((r) => [r.answer_id, r]));
  for (const r of records ?? []) {
    if (!r?.answer_id) continue;
    byId.set(r.answer_id, r);
  }
  const next = [...byId.values()];
  saveAnswerBank(next, appsDir);
  return next;
}

// ---------------------------------------------------------------------------
// Follow-up reminders & message drafts (NO automatic email sending!)
// ---------------------------------------------------------------------------
export function loadFollowups(appsDir = DEFAULT_APPS_DIR) {
  const p = followupsFile(appsDir);
  if (!existsSync(p)) return [];
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(parsed?.followups) ? parsed.followups : [];
  } catch {
    return [];
  }
}

export function scheduleFollowup({
  applicationId,
  dueDate = null,
  daysAfter = 7,
  kind = 'post_submission_followup',
  candidateName = '',
  company = '',
  jobTitle = '',
  notes = '',
}, appsDir = DEFAULT_APPS_DIR) {
  const dirs = ensureAppsLayout(appsDir);
  const followups = loadFollowups(appsDir);
  const app = getApplication(applicationId, appsDir);
  const resolvedCompany = company || app?.company || 'your team';
  const resolvedTitle = jobTitle || app?.job_title || 'the role';
  const baseMs = app?.submitted_at ? Date.parse(app.submitted_at) : Date.now();
  const computedDue = dueDate || new Date(baseMs + daysAfter * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const draftMessage = kind === 'interview_reminder'
    ? `Reminder: Prepare for ${resolvedTitle} interview at ${resolvedCompany}. Review submitted resume and verified project evidence.`
    : [
      'Subject: Following up on application — ' + resolvedTitle,
      '',
      `Hello ${resolvedCompany} Hiring Team,`,
      '',
      `I recently submitted my application for the ${resolvedTitle} role and wanted to follow up briefly to confirm my materials were received. Please let me know if any additional information would be helpful.`,
      '',
      'Best regards,',
      candidateName || '[Your Name]',
    ].join('\n');

  const record = {
    followup_id: `fup_${createHash('sha256').update(`${applicationId}|${kind}|${computedDue}|${Date.now()}`).digest('hex').slice(0, 10)}`,
    application_id: applicationId,
    kind,
    due_date: computedDue,
    status: 'pending',
    draft_message: draftMessage,
    auto_send: false, // Hard invariant: NEVER sends emails automatically!
    notes,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  followups.push(record);
  writeAppsAtomic(followupsFile(dirs.root), JSON.stringify({
    schema_version: 1,
    updated_at: new Date().toISOString(),
    followups,
  }, null, 2) + '\n', dirs.root);

  if (app) {
    createOrUpdateApplication({ ...app, followup_date: computedDue }, appsDir);
  }
  appendApplicationEvent({
    type: 'followup_scheduled',
    application_id: applicationId,
    followup_id: record.followup_id,
    due_date: computedDue,
    kind,
  }, appsDir);
  return record;
}

export function updateFollowupStatus(followupId, status, appsDir = DEFAULT_APPS_DIR) {
  if (!['pending', 'completed', 'dismissed'].includes(status)) {
    throw new Error(`Invalid follow-up status: "${status}"`);
  }
  const dirs = ensureAppsLayout(appsDir);
  const followups = loadFollowups(appsDir);
  const idx = followups.findIndex((f) => f.followup_id === followupId);
  if (idx === -1) throw new Error(`Follow-up not found: ${followupId}`);
  followups[idx] = { ...followups[idx], status, updated_at: new Date().toISOString() };
  writeAppsAtomic(followupsFile(dirs.root), JSON.stringify({
    schema_version: 1,
    updated_at: new Date().toISOString(),
    followups,
  }, null, 2) + '\n', dirs.root);
  return followups[idx];
}

// ---------------------------------------------------------------------------
// Reports & tracker export (JSON / Markdown / CSV)
// ---------------------------------------------------------------------------
export function renderApplicationReviewMarkdown(app, { preflight = null, answerRecords = [], matchSummary = null } = {}) {
  const lines = [
    `# Application Review — ${app.company} — ${app.job_title}`,
    '',
    `- **Application ID:** \`${app.application_id}\``,
    `- **Job ID:** \`${app.job_id}\``,
    `- **State:** \`${app.state}\``,
    `- **ATS Provider:** \`${app.ats_provider}\``,
    `- **Application URL:** ${app.application_url}`,
    `- **Resume Package:** ${app.resume_package_id ?? 'None'}`,
    `- **Resume Doc:** ${app.resume_doc_id ?? 'None'}`,
    `- **Cover Letter:** ${app.cover_letter_doc_id ?? 'None'}`,
    `- **Answers Hash:** \`${app.answers_content_hash ?? 'N/A'}\``,
    `- **Follow-up Date:** ${app.followup_date ?? 'Not scheduled'}`,
    '',
  ];
  if (matchSummary) {
    lines.push('## Match Summary', '', `- **Eligibility:** \`${matchSummary.eligibility}\``, `- **Match Score:** ${matchSummary.match_score ?? 'N/A'}`, `- **Confidence:** ${matchSummary.match_confidence ?? 'N/A'}`, '');
  }
  if (preflight) {
    lines.push('## Preflight', '', `- **Outcome:** \`${preflight.outcome}\``);
    for (const b of preflight.blocking_reasons ?? []) lines.push(`- **BLOCK:** ${b.message}`);
    for (const w of preflight.warnings ?? []) lines.push(`- **WARN:** ${w.message}`);
    lines.push('');
  }
  lines.push('## Proposed Field Answers', '');
  if (!answerRecords.length) {
    lines.push('- No field answers recorded yet.');
  } else {
    lines.push('| Category | Question | Kind | Status | Chars | Answer |');
    lines.push('|---|---|---|---|---:|---|');
    for (const r of answerRecords) {
      const val = String(r.approved_answer ?? r.draft_answer ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      lines.push(`| ${r.category} | ${String(r.original_question).replace(/\|/g, '\\|')} | ${r.answer_kind} | ${r.approval_state} | ${val.length} | ${val.slice(0, 120)} |`);
    }
  }
  lines.push('', '> **Safety notice:** Browser prefill requires explicit user approval. Final Submit / Apply / Send must always be clicked manually by the user.', '');
  return lines.join('\n');
}

export function saveApplicationReport(app, context = {}, appsDir = DEFAULT_APPS_DIR) {
  const dirs = ensureAppsLayout(appsDir);
  const id = safeId(app.application_id, 'application_id');
  const jsonPayload = stripSensitiveKeys({
    generated_at: new Date().toISOString(),
    application: app,
    preflight: context.preflight ?? null,
    match_summary: context.matchSummary ?? null,
    answers: context.answerRecords ?? [],
  });
  const md = renderApplicationReviewMarkdown(app, context);
  const jsonPath = writeAppsAtomic(join(dirs.reports, `${id}.json`), JSON.stringify(jsonPayload, null, 2) + '\n', dirs.root);
  const mdPath = writeAppsAtomic(join(dirs.reports, `${id}.md`), md, dirs.root);
  return { json_path: jsonPath, md_path: mdPath };
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportApplicationsCsv(appsDir = DEFAULT_APPS_DIR) {
  const headers = [
    'application_id',
    'job_id',
    'company',
    'job_title',
    'application_url',
    'ats_provider',
    'state',
    'submitted_at',
    'resume_package_id',
    'cover_letter_doc_id',
    'followup_date',
    'confirmation_evidence_ref',
  ];
  const rows = listApplications(appsDir);
  return [
    headers.join(','),
    ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(',')),
  ].join('\n') + '\n';
}
