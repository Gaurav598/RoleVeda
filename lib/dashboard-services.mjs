// @ts-check
/**
 * lib/dashboard-services.mjs — Unified RoleVeda Service Layer.
 *
 * Direct in-process integration of Phases 1–6 with ZERO CLI spawning for
 * application workflows, ZERO cloud LLM fallback, and strict record-ID
 * resolution inside server-owned storage roots.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { dump as dumpYaml } from 'js-yaml';

import { createOllamaClient, DEFAULT_OLLAMA_NUM_CTX } from './ollama-client.mjs';
import { assertModelAllowedOnHardware, listEnabledProviders, loadProviderPolicy } from './provider-policy.mjs';
import {
  addFact,
  backupKnowledgeBase,
  checkCompleteness,
  createEmptyKnowledgeBase,
  DEFAULT_KB_DIR,
  kbFilePath,
  loadKnowledgeBase,
  reviewFact,
  saveKnowledgeBase,
} from './candidate-kb.mjs';
import { ingestDocumentIntoKb } from './profile-ingestion.mjs';
import { DEFAULT_JOBS_DATA_DIR, loadSourceRegistry, setSourceEnabled } from './job-source-registry.mjs';
import {
  loadSearchProfile,
  LOCAL_SEARCH_PROFILE_FILE,
  validateSearchProfile,
} from './job-search-profile.mjs';
import { loadArchivedJobs, loadJobs } from './job-store.mjs';
import { addManualJob, importJobFromUrl, refreshJobById, runDiscoveryScan } from './job-discovery.mjs';
import { loadEvaluations } from './match-store.mjs';
import {
  computeMatchStats,
  evaluateJobsBatch,
  evaluateSingleJob,
  loadProjectedCandidate,
  rankEvaluations,
} from './match-pipeline.mjs';
import { loadMatchingConfig } from './match-scoring.mjs';
import {
  backupDocumentsState,
  cloneVariant,
  DEFAULT_DOCUMENTS_DIR,
  listHistory,
  listVariants,
  loadApplicationPackage,
  loadGeneratedDocument,
  loadMasterResume,
  loadStudioConfig,
  loadVariant,
  restoreDocumentVersion,
  saveVariant,
} from './resume-store.mjs';
import {
  buildMasterResume,
  createApplicationPack,
  findLocalBrowserExecutable,
  generateCoverLetter,
  generateTailoredResume,
  verifyExistingDocument,
} from './resume-studio.mjs';
import { analyzeResumeQuality } from './document-quality.mjs';
import { runApplicationPreflight } from './application-state.mjs';
import { generateAnswersForFields, normalizeFormField, updateAnswerRecord, validateAnswerForField } from './answer-intelligence.mjs';
import { selectAtsAdapter } from './ats-adapters.mjs';
import {
  closeActiveBrowser,
  getBrowserStatus,
  inspectForm,
  matchAnswersToFields,
  openVisibleBrowser,
  prefillForm,
} from './browser-copilot.mjs';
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
} from './application-store.mjs';
import { assertSafeRecordId } from './dashboard-security.mjs';
import { createTaskManager, DEFAULT_DASHBOARD_DIR } from './dashboard-tasks.mjs';
import {
  buildCareerAnalytics,
  buildOverviewAndBriefing,
  neutralizeCsvCell,
  runGlobalSearch,
} from './dashboard-analytics.mjs';

const execFileAsync = promisify(execFile);

const ALLOWED_IMPORT_EXTS = new Set(['.pdf', '.txt', '.md', '.json', '.yml', '.yaml']);
const DEFAULT_SETTINGS = Object.freeze({
  schema_version: 1,
  theme: 'dark',
  default_resume_variant: 'software-engineer',
  default_model: 'ornith-1.5:9b',
  num_ctx: 8192,
  think_default: false,
  unload_after_work: true,
  match_thresholds: { excellent: 85, strong: 70, moderate: 55 },
});

function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try { return JSON.parse(readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function writeJsonSafe(filePath, obj) {
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

export function createDashboardServices({
  kbDir = DEFAULT_KB_DIR,
  jobsDir = DEFAULT_JOBS_DATA_DIR,
  docsDir = DEFAULT_DOCUMENTS_DIR,
  appsDir = DEFAULT_APPS_DIR,
  dashboardDir = DEFAULT_DASHBOARD_DIR,
  profileDir = join('data', 'browser-profile'),
} = {}) {
  const absKb = resolve(kbDir);
  const absJobs = resolve(jobsDir);
  const absDocs = resolve(docsDir);
  const absApps = resolve(appsDir);
  const absDash = resolve(dashboardDir);
  const absProfile = resolve(profileDir);

  mkdirSync(absDash, { recursive: true });
  const taskManager = createTaskManager({ dashboardDir: absDash });
  const settingsFile = join(absDash, 'settings.json');
  const interviewsFile = join(absApps, 'interviews.json');
  const stateMeta = {
    last_inference_status: null,
    last_inference_at: null,
    last_model_error: null,
    last_scan_at: null,
  };

  function getSettings() {
    const raw = readJsonSafe(settingsFile, {});
    return {
      ...DEFAULT_SETTINGS,
      ...raw,
      match_thresholds: { ...DEFAULT_SETTINGS.match_thresholds, ...(raw.match_thresholds ?? {}) },
      read_only_info: {
        bind_host: '127.0.0.1',
        data_directories: {
          knowledge_base: basename(absKb),
          jobs: basename(absJobs),
          documents: basename(absDocs),
          applications: basename(absApps),
        },
        cloud_providers_enabled: false,
        docx_export: 'unavailable_deferred',
      },
    };
  }

  function updateSettings(patch) {
    const current = getSettings();
    const policy = loadProviderPolicy();
    const next = {
      schema_version: 1,
      theme: ['light', 'dark', 'system'].includes(patch.theme) ? patch.theme : current.theme,
      default_resume_variant: patch.default_resume_variant ? assertSafeRecordId(patch.default_resume_variant, 'variant_id') : current.default_resume_variant,
      default_model: current.default_model,
      num_ctx: current.num_ctx,
      think_default: patch.think_default !== undefined ? Boolean(patch.think_default) : current.think_default,
      unload_after_work: patch.unload_after_work !== undefined ? Boolean(patch.unload_after_work) : current.unload_after_work,
      match_thresholds: { ...current.match_thresholds },
    };

    if (patch.default_model !== undefined) {
      const m = String(patch.default_model).trim();
      try {
        assertModelAllowedOnHardware(m, { policy });
      } catch (policyErr) {
        const err = new Error(policyErr?.message || `Model "${m}" is excluded on current hardware.`);
        // @ts-ignore
        err.status = 400;
        throw err;
      }
      if (!['ornith-1.5:9b', 'nanbeige/Nanbeige4.3-3B:q4_k_m'].includes(m)) {
        const err = new Error(`Model "${m}" is not an approved local generation model.`);
        // @ts-ignore
        err.status = 400;
        throw err;
      }
      next.default_model = m;
    }

    if (patch.num_ctx !== undefined) {
      const ctx = Number(patch.num_ctx);
      if (!Number.isInteger(ctx) || ctx < 2048 || ctx > 8192) {
        const err = new Error('num_ctx must be an integer between 2048 and 8192 for current hardware limits.');
        // @ts-ignore
        err.status = 400;
        throw err;
      }
      next.num_ctx = ctx;
    }

    if (patch.match_thresholds && typeof patch.match_thresholds === 'object') {
      const ex = Number(patch.match_thresholds.excellent ?? current.match_thresholds.excellent);
      const st = Number(patch.match_thresholds.strong ?? current.match_thresholds.strong);
      const mo = Number(patch.match_thresholds.moderate ?? current.match_thresholds.moderate);
      if (!(ex >= st && st >= mo && mo >= 0 && ex <= 100)) {
        const err = new Error('match_thresholds must satisfy 100 >= excellent >= strong >= moderate >= 0.');
        // @ts-ignore
        err.status = 400;
        throw err;
      }
      next.match_thresholds = { excellent: ex, strong: st, moderate: mo };
    }

    writeJsonSafe(settingsFile, next);
    return getSettings();
  }

  function safeLoadKb() {
    if (!existsSync(kbFilePath(absKb))) return createEmptyKnowledgeBase();
    try { return loadKnowledgeBase(absKb); } catch { return createEmptyKnowledgeBase(); }
  }

  function listDocumentSummaries() {
    const genDir = join(absDocs, 'generated');
    if (!existsSync(genDir)) return [];
    const items = [];
    for (const d of readdirSync(genDir).sort()) {
      const folder = join(genDir, d);
      try {
        const rPath = join(folder, 'resume.json');
        const cPath = join(folder, 'cover-letter.json');
        const qaPath = join(folder, 'qa-report.json');
        const atsPath = join(folder, 'ats-report.json');
        const kind = existsSync(rPath) ? 'resume' : existsSync(cPath) ? 'cover-letter' : null;
        if (!kind) continue;
        const doc = readJsonSafe(kind === 'resume' ? rPath : cPath, {});
        const qa = readJsonSafe(qaPath, null);
        const ats = readJsonSafe(atsPath, null);
        items.push({
          doc_id: d,
          kind,
          job_id: doc.job_id ?? null,
          variant_id: doc.variant_id ?? null,
          template_id: doc.template_id ?? null,
          status: qa?.status ?? doc.status ?? 'needs_review',
          ats_score: ats?.overall_score ?? ats?.score ?? null,
          ats_grade: ats?.grade ?? ats?.dimensions?.ats_compatibility?.grade ?? null,
          has_pdf: existsSync(join(folder, kind === 'resume' ? 'resume.pdf' : 'cover-letter.pdf')),
          has_html: existsSync(join(folder, kind === 'resume' ? 'resume.html' : 'cover-letter.html')),
          saved_at: doc.generated_at ?? doc.updated_at ?? null,
        });
      } catch {}
    }
    return items.sort((a, b) => String(b.saved_at ?? '').localeCompare(String(a.saved_at ?? '')));
  }

  function listPackages() {
    const pkgDir = join(absDocs, 'packages');
    if (!existsSync(pkgDir)) return [];
    const out = [];
    for (const name of readdirSync(pkgDir).sort()) {
      try {
        const pkg = loadApplicationPackage(name, absDocs);
        out.push({ package_id: pkg.package_id, manifest: pkg.manifest, files: pkg.files });
      } catch {}
    }
    return out.sort((a, b) => String(b.manifest?.created_at ?? '').localeCompare(String(a.manifest?.created_at ?? '')));
  }

  function findLatestPackageForJob(jobId) {
    const matches = listPackages().filter((p) => p.manifest?.job_id === jobId);
    if (!matches.length) return null;
    const p = matches[0];
    const doc = p.manifest?.resume_doc_id ? listDocumentSummaries().find((d) => d.doc_id === p.manifest.resume_doc_id) : null;
    return {
      package_id: p.package_id,
      job_id: p.manifest.job_id,
      profile_version: p.manifest.profile_version ?? null,
      doc_id: p.manifest.resume_doc_id ?? null,
      cover_letter_doc_id: p.manifest.cover_letter_doc_id ?? null,
      status: doc?.status ?? 'needs_review',
      ats_score: doc?.ats_score ?? null,
      resume_pdf_path: p.manifest.resume_doc_id ? join(absDocs, 'generated', p.manifest.resume_doc_id, 'resume.pdf') : null,
      cover_letter_pdf_path: p.manifest.cover_letter_doc_id ? join(absDocs, 'generated', p.manifest.cover_letter_doc_id, 'cover-letter.pdf') : null,
    };
  }

  function loadInterviews() {
    const data = readJsonSafe(interviewsFile, { interviews: [] });
    return Array.isArray(data?.interviews) ? data.interviews : [];
  }

  function saveInterviews(list) {
    writeJsonSafe(interviewsFile, { schema_version: 1, updated_at: new Date().toISOString(), interviews: list });
  }

  function buildAppsWithPendingCounts() {
    const bank = loadAnswerBank(absApps);
    const byId = new Map(bank.map((a) => [a.answer_id, a]));
    return listApplications(absApps).map((a) => ({
      ...a,
      pending_answer_count: (a.answer_bank_refs ?? []).filter((id) => {
        const rec = byId.get(id);
        return rec && ['draft', 'pending_review'].includes(rec.approval_state);
      }).length,
    }));
  }

  return {
    taskManager,
    getSettings,
    updateSettings,

    // -----------------------------------------------------------------------
    // 1. Overview & Daily Briefing
    // -----------------------------------------------------------------------
    getOverview() {
      const jobs = loadJobs(absJobs);
      const evaluations = loadEvaluations(absJobs);
      const kb = safeLoadKb();
      const documents = listDocumentSummaries();
      const applications = buildAppsWithPendingCounts();
      const events = loadApplicationEvents(null, absApps);
      const followups = loadFollowups(absApps);
      const interviews = loadInterviews();
      return {
        ...buildOverviewAndBriefing({
          jobs,
          evaluations,
          kb,
          documents,
          applications,
          events,
          followups,
          interviews,
          lastScanAt: stateMeta.last_scan_at,
        }),
        queue: taskManager.queueSummary(),
      };
    },

    async generateBriefingNarrative() {
      const settings = getSettings();
      const overview = this.getOverview();
      const client = createOllamaClient({ model: settings.default_model, numCtx: settings.num_ctx, timeoutMs: 90_000, maxRetries: 1, keepAlive: '1m' });
      try {
        const summaryInput = {
          active_jobs: overview.kpis.active_jobs,
          strong_matches: overview.kpis.excellent_and_strong_matches,
          pending_facts: overview.kpis.pending_candidate_facts,
          due_followups: overview.kpis.upcoming_followups,
          upcoming_interviews: overview.kpis.upcoming_interviews,
          docs_awaiting_review: overview.kpis.resumes_awaiting_review,
          top_missing_skills: overview.briefing.frequently_missing_skills.slice(0, 5),
        };
        const res = await client.chat({
          model: settings.default_model,
          numCtx: settings.num_ctx,
          think: false,
          temperature: 0.2,
          maxTokens: 256,
          messages: [
            { role: 'system', content: 'Summarize these exact career dashboard numbers in 2-3 crisp sentences. Do not invent numbers, jobs, or companies.' },
            { role: 'user', content: JSON.stringify(summaryInput) },
          ],
        });
        stateMeta.last_inference_status = 'ok';
        stateMeta.last_inference_at = new Date().toISOString();
        return { narrative: String(res.text ?? '').trim(), model: settings.default_model, advisory_only: true };
      } catch (err) {
        stateMeta.last_inference_status = 'error';
        stateMeta.last_model_error = String(err?.message ?? err).slice(0, 200);
        throw err;
      } finally {
        if (settings.unload_after_work) await client.unloadModel(settings.default_model).catch(() => {});
      }
    },

    globalSearch(query) {
      return runGlobalSearch(query, {
        jobs: loadJobs(absJobs),
        applications: listApplications(absApps),
        documents: listDocumentSummaries(),
        kb: safeLoadKb(),
        followups: loadFollowups(absApps),
      });
    },

    // -----------------------------------------------------------------------
    // 2. Job Discovery & Explorer
    // -----------------------------------------------------------------------
    getDiscoverySources() {
      const reg = loadSourceRegistry({ dataDir: absJobs });
      const searchProfile = loadSearchProfile({ dataDir: absJobs, kbDir: absKb });
      const scanReportsDir = join(absJobs, 'reports');
      let recentScans = [];
      if (existsSync(scanReportsDir)) {
        recentScans = readdirSync(scanReportsDir)
          .filter((f) => f.startsWith('scan-') && f.endsWith('.json'))
          .sort()
          .reverse()
          .slice(0, 10)
          .map((f) => readJsonSafe(join(scanReportsDir, f), null))
          .filter(Boolean);
      }
      return {
        global_policy: reg.global_policy,
        sources: reg.sources,
        search_profile: searchProfile.profile ?? searchProfile,
        recent_scans: recentScans,
        archived_count: loadArchivedJobs(absJobs).length,
      };
    },

    toggleSource(sourceId, enabled) {
      const safeId = assertSafeRecordId(sourceId, 'source_id');
      return setSourceEnabled(safeId, Boolean(enabled), { dataDir: absJobs });
    },

    updateSearchProfile(payload) {
      const next = {
        schema_version: 1,
        preferred_titles: Array.isArray(payload.preferred_titles) ? payload.preferred_titles.map(String) : [],
        search_keywords: Array.isArray(payload.search_keywords) ? payload.search_keywords.map(String) : [],
        preferred_countries: Array.isArray(payload.preferred_countries) ? payload.preferred_countries.map(String) : [],
        preferred_cities: Array.isArray(payload.preferred_cities) ? payload.preferred_cities.map(String) : [],
        work_modes: Array.isArray(payload.work_modes) ? payload.work_modes.map(String) : [],
        internship_or_full_time: Array.isArray(payload.internship_or_full_time) ? payload.internship_or_full_time.map(String) : [],
        employment_types: Array.isArray(payload.employment_types) ? payload.employment_types.map(String) : [],
        experience_min_years: payload.experience_min_years ?? null,
        experience_max_years: payload.experience_max_years ?? null,
        preferred_tech_stack: Array.isArray(payload.preferred_tech_stack) ? payload.preferred_tech_stack.map(String) : [],
        excluded_keywords: Array.isArray(payload.excluded_keywords) ? payload.excluded_keywords.map(String) : [],
        excluded_companies: Array.isArray(payload.excluded_companies) ? payload.excluded_companies.map(String) : [],
        max_posting_age_days: Number(payload.max_posting_age_days ?? 30),
      };
      const check = validateSearchProfile(next);
      if (!check.valid) {
        const err = new Error(`Invalid search profile: ${check.errors.join('; ')}`);
        // @ts-ignore
        err.status = 400;
        throw err;
      }
      const target = join(absJobs, 'state', LOCAL_SEARCH_PROFILE_FILE);
      mkdirSync(resolve(target, '..'), { recursive: true });
      writeFileSync(target, dumpYaml(next), 'utf8');
      return next;
    },

    startScanTask({ sourceId = null, query = '', location = '', maxPages = 2, dryRun = false } = {}) {
      return taskManager.start({
        type: 'job_scan',
        label: sourceId ? `Scan source: ${sourceId}` : 'Scan enabled job sources',
        isAi: false,
        allowConcurrentSameType: false,
        run: async ({ signal, updateProgress }) => {
          updateProgress(10, 'Starting reviewed job scan...');
          const res = await runDiscoveryScan({
            sourceId: sourceId ? assertSafeRecordId(sourceId, 'source_id') : null,
            query: String(query || '').slice(0, 120),
            location: String(location || '').slice(0, 120),
            maxPages: Math.max(1, Math.min(Number(maxPages) || 2, 5)),
            dryRun: Boolean(dryRun),
            dataDir: absJobs,
            kbDir: absKb,
            signal,
          });
          stateMeta.last_scan_at = new Date().toISOString();
          return {
            sources: res.source_reports ?? res.sources ?? [],
            added: res.added ?? res.stats?.added ?? 0,
            updated: res.updated ?? res.stats?.updated ?? 0,
            duplicates: res.duplicates ?? res.stats?.duplicates ?? 0,
          };
        },
      });
    },

    async importJobUrl(url) {
      return importJobFromUrl(String(url ?? '').trim(), { dataDir: absJobs, kbDir: absKb });
    },

    addManualJobEntry(payload) {
      return addManualJob(payload, { dataDir: absJobs });
    },

    async refreshJob(jobId) {
      return refreshJobById(assertSafeRecordId(jobId, 'job_id'), { dataDir: absJobs });
    },

    listJobsPaginated(params = {}) {
      const jobs = loadJobs(absJobs);
      const evals = loadEvaluations(absJobs);
      const q = String(params.q ?? '').trim().toLowerCase();
      const company = String(params.company ?? '').trim().toLowerCase();
      const location = String(params.location ?? '').trim().toLowerCase();
      const workMode = String(params.work_mode ?? '').trim().toLowerCase();
      const empType = String(params.employment_type ?? '').trim().toLowerCase();
      const status = String(params.posting_status ?? '').trim().toLowerCase();
      const source = String(params.source_id ?? '').trim().toLowerCase();
      const eligibility = String(params.eligibility ?? '').trim().toLowerCase();
      const rec = String(params.recommendation ?? '').trim().toLowerCase();
      const skill = String(params.skill ?? '').trim().toLowerCase();
      const minScore = params.min_score !== undefined && params.min_score !== '' ? Number(params.min_score) : null;
      const page = Math.max(1, Number(params.page) || 1);
      const pageSize = Math.max(1, Math.min(Number(params.page_size) || 20, 100));

      const filtered = jobs.filter((j) => {
        const ev = evals[j.job_id] ?? null;
        if (q && !`${j.company} ${j.job_title} ${j.location} ${(j.required_skills ?? []).join(' ')}`.toLowerCase().includes(q)) return false;
        if (company && !String(j.company ?? '').toLowerCase().includes(company)) return false;
        if (location && !String(j.location ?? '').toLowerCase().includes(location)) return false;
        if (workMode && String(j.work_mode ?? '').toLowerCase() !== workMode) return false;
        if (empType && String(j.employment_type ?? '').toLowerCase() !== empType) return false;
        if (status && String(j.posting_status ?? '').toLowerCase() !== status) return false;
        if (source && String(j.source_id ?? '').toLowerCase() !== source) return false;
        if (eligibility && String(ev?.eligibility?.status ?? 'unevaluated').toLowerCase() !== eligibility) return false;
        if (rec && String(ev?.recommendation ?? 'unevaluated').toLowerCase() !== rec) return false;
        if (skill && !`${(j.required_skills ?? []).join(' ')} ${(j.preferred_skills ?? []).join(' ')}`.toLowerCase().includes(skill)) return false;
        if (minScore !== null && Number.isFinite(minScore) && (ev?.match_score ?? -1) < minScore) return false;
        return true;
      });

      const slice = filtered.slice((page - 1) * pageSize, page * pageSize).map((j) => {
        const ev = evals[j.job_id] ?? null;
        return {
          job_id: j.job_id,
          company: j.company,
          job_title: j.job_title,
          location: j.location,
          work_mode: j.work_mode,
          employment_type: j.employment_type,
          source_id: j.source_id,
          posted_at: j.posted_at,
          first_seen_at: j.first_seen_at,
          posting_status: j.posting_status,
          required_skills: (j.required_skills ?? []).slice(0, 8),
          evaluation: ev ? {
            eligibility_status: ev.eligibility?.status ?? null,
            match_score: ev.match_score ?? null,
            evidence_coverage: ev.evidence_coverage ?? null,
            recommendation: ev.recommendation ?? null,
          } : null,
        };
      });

      return { total: filtered.length, page, page_size: pageSize, items: slice };
    },

    getJobDetail(jobId) {
      const id = assertSafeRecordId(jobId, 'job_id');
      const job = loadJobs(absJobs).find((j) => j.job_id === id);
      if (!job) return null;
      const evals = loadEvaluations(absJobs);
      const app = listApplications(absApps).find((a) => a.job_id === id) ?? null;
      return {
        job,
        evaluation: evals[id] ?? null,
        application: app,
        latest_package: findLatestPackageForJob(id),
      };
    },

    getArchivedJobs() {
      return loadArchivedJobs(absJobs).slice(0, 100);
    },

    // -----------------------------------------------------------------------
    // 3. Job Matching & Ranking
    // -----------------------------------------------------------------------
    getRankings({ includeIneligible = false } = {}) {
      const evals = loadEvaluations(absJobs);
      const r = rankEvaluations(evals, { includeIneligible });
      return {
        stats: computeMatchStats({ jobsDataDir: absJobs }),
        ranked: r.combined,
        recommended: r.recommended,
        ineligible: r.ineligible,
        insufficient: r.insufficient,
      };
    },

    startMatchTask({ jobIds = [], useAi = false, think = false, forceReevaluate = false } = {}) {
      const settings = getSettings();
      const targetIds = Array.isArray(jobIds) && jobIds.length
        ? jobIds.map((x) => assertSafeRecordId(x, 'job_id')).slice(0, 50)
        : loadJobs(absJobs).filter((j) => ['new', 'active', 'refreshed'].includes(j.posting_status)).slice(0, 25).map((j) => j.job_id);
      return taskManager.start({
        type: useAi ? 'match_ai' : 'match_deterministic',
        label: `Evaluate ${targetIds.length} job(s)${useAi ? ' (local AI)' : ''}`,
        isAi: Boolean(useAi),
        run: async ({ signal, updateProgress }) => {
          const config = loadMatchingConfig();
          const candidate = loadProjectedCandidate(absKb, config);
          const allJobs = loadJobs(absJobs);
          const selected = allJobs.filter((j) => targetIds.includes(j.job_id));
          if (!selected.length) throw new Error('No matching job records found.');
          updateProgress(10, `Evaluating ${selected.length} job(s)...`);
          if (selected.length === 1) {
            const res = await evaluateSingleJob({
              job: selected[0],
              candidate,
              config,
              jobsDataDir: absJobs,
              useAi: Boolean(useAi),
              think: Boolean(think ?? settings.think_default),
              forceReevaluate: Boolean(forceReevaluate),
              unloadAfter: settings.unload_after_work,
            });
            if (signal.aborted) throw new Error('ABORTED');
            if (useAi) {
              stateMeta.last_inference_status = res.evaluation.ai_error ? 'error' : 'ok';
              stateMeta.last_inference_at = new Date().toISOString();
              if (res.evaluation.ai_error) stateMeta.last_model_error = res.evaluation.ai_error;
            }
            return { total: 1, cached: res.cached ? 1 : 0, ai_evaluated: res.evaluation.ai_used ? 1 : 0 };
          }
          const batch = await evaluateJobsBatch({
            jobs: selected,
            candidate,
            config,
            jobsDataDir: absJobs,
            useAi: Boolean(useAi),
            think: Boolean(think ?? settings.think_default),
            forceReevaluate: Boolean(forceReevaluate),
          });
          return { total: batch.total, cache_hits: batch.cache_hits, ai_evaluated: batch.ai_evaluated };
        },
      });
    },

    // -----------------------------------------------------------------------
    // 4. Candidate Profile & Knowledge Base
    // -----------------------------------------------------------------------
    getProfile() {
      const kb = safeLoadKb();
      const completeness = checkCompleteness(kb);
      return {
        profile_version: kb.profile_version ?? '',
        schema_version: kb.schema_version ?? 2,
        sources: kb.sources ?? [],
        warnings: kb.warnings ?? [],
        facts: kb.facts ?? [],
        completeness,
      };
    },

    addManualFact(payload) {
      const kb = safeLoadKb();
      const res = addFact(kb, {
        category: String(payload.category ?? 'experience'),
        field_key: String(payload.field_key ?? payload.category ?? 'entry'),
        value: String(payload.value ?? '').trim(),
        source_document: 'dashboard-manual-entry',
        source_location: 'ui',
        supporting_excerpt: String(payload.supporting_excerpt ?? payload.value ?? '').trim(),
        origin: 'user_manual',
      });
      if (res.added && payload.verify_immediately === true) {
        reviewFact(kb, res.fact.fact_id, { status: 'verified', note: 'User entered and verified in dashboard' });
      }
      saveKnowledgeBase(kb, absKb);
      return res;
    },

    reviewProfileFact(factId, { status, value, note }) {
      const id = assertSafeRecordId(factId, 'fact_id');
      const kb = safeLoadKb();
      const updated = reviewFact(kb, id, { status, value, note });
      saveKnowledgeBase(kb, absKb);
      return updated;
    },

    async importProfileDocument({ filename, textContent = null, contentBase64 = null, useAi = false } = {}) {
      const rawName = basename(String(filename ?? 'document.md')).replace(/[^a-zA-Z0-9._-]+/g, '_');
      const ext = extname(rawName).toLowerCase();
      if (!ALLOWED_IMPORT_EXTS.has(ext)) {
        const err = new Error(`Unsupported document extension "${ext}". Allowed: ${[...ALLOWED_IMPORT_EXTS].join(', ')}`);
        // @ts-ignore
        err.status = 400;
        throw err;
      }
      const buf = contentBase64
        ? Buffer.from(String(contentBase64), 'base64')
        : Buffer.from(String(textContent ?? ''), 'utf8');
      if (buf.byteLength === 0 || buf.byteLength > 2 * 1024 * 1024) {
        const err = new Error('Document must be between 1 byte and 2 MiB.');
        // @ts-ignore
        err.status = 400;
        throw err;
      }
      const tmpDir = join(absDash, 'tmp-imports');
      mkdirSync(tmpDir, { recursive: true });
      const tmpFile = join(tmpDir, `${randomBytes(6).toString('hex')}-${rawName}`);
      writeFileSync(tmpFile, buf);
      try {
        const kb = safeLoadKb();
        const res = await ingestDocumentIntoKb(kb, tmpFile, {
          allowedRoot: tmpDir,
          useOllama: Boolean(useAi),
          model: getSettings().default_model,
          numCtx: getSettings().num_ctx,
        });
        saveKnowledgeBase(kb, absKb);
        return res;
      } finally {
        try { rmSync(tmpFile, { force: true }); } catch {}
      }
    },

    backupProfile() {
      const res = backupKnowledgeBase(absKb);
      return { created: true, backup_name: basename(res.backup_path ?? res.backupPath ?? ''), sha256: res.sha256 ?? null };
    },

    // -----------------------------------------------------------------------
    // 5. Resume & Document Studio
    // -----------------------------------------------------------------------
    getResumeOverview() {
      const kb = safeLoadKb();
      let master = loadMasterResume(absDocs);
      if (!master && (kb.facts ?? []).some((f) => f.verification_status === 'verified')) {
        try { master = buildMasterResume(kb, { docsDir: absDocs, persist: false }); } catch {}
      }
      return {
        master,
        variants: listVariants(absDocs),
        templates: loadStudioConfig().templates ?? [],
        documents: listDocumentSummaries(),
        packages: listPackages(),
        history: listHistory(null, absDocs),
        docx_export_available: false,
        docx_export_reason: 'DOCX export is intentionally deferred until a clean dependency is approved. HTML, JSON, Markdown, and PDF are available.',
      };
    },

    createOrUpdateVariant(payload) {
      const id = assertSafeRecordId(payload.variant_id, 'variant_id');
      if (payload.clone_from) {
        return cloneVariant(assertSafeRecordId(payload.clone_from, 'clone_from'), id, payload, absDocs);
      }
      return saveVariant({ ...payload, variant_id: id }, absDocs);
    },

    startResumeGenerationTask({ jobId, variantId = null, templateId = null, useAi = false, think = false, includeCoverLetter = false, buildPack = true } = {}) {
      const id = assertSafeRecordId(jobId, 'job_id');
      const settings = getSettings();
      return taskManager.start({
        type: useAi ? 'resume_generate_ai' : 'resume_generate',
        label: `Generate resume for ${id}${useAi ? ' (local AI)' : ''}`,
        isAi: Boolean(useAi),
        run: async ({ updateProgress }) => {
          const kb = safeLoadKb();
          const job = loadJobs(absJobs).find((j) => j.job_id === id);
          if (!job) throw new Error('Job not found.');
          const matchReport = loadEvaluations(absJobs)[id] ?? null;
          updateProgress(25, 'Generating tailored resume...');
          if (buildPack) {
            const pack = await createApplicationPack({
              kb,
              job,
              matchReport,
              variantId: variantId || settings.default_resume_variant,
              templateId,
              useAi: Boolean(useAi),
              think: Boolean(think),
              includeCoverLetter: Boolean(includeCoverLetter),
              docsDir: absDocs,
              renderPdf: Boolean(findLocalBrowserExecutable()),
            });
            return { package_id: pack.package_id, resume_doc_id: pack.manifest?.resume_doc_id, cover_letter_doc_id: pack.manifest?.cover_letter_doc_id, status: pack.manifest?.status };
          }
          const res = await generateTailoredResume({
            kb,
            job,
            matchReport,
            variantId: variantId || settings.default_resume_variant,
            templateId,
            useAi: Boolean(useAi),
            think: Boolean(think),
            docsDir: absDocs,
            renderPdf: Boolean(findLocalBrowserExecutable()),
          });
          return { doc_id: res.doc_id, status: res.verification?.status, ats_score: res.quality_report?.overall_score ?? null };
        },
      });
    },

    startCoverLetterTask({ jobId, useAi = false } = {}) {
      const id = assertSafeRecordId(jobId, 'job_id');
      return taskManager.start({
        type: useAi ? 'cover_letter_ai' : 'cover_letter',
        label: `Generate cover letter for ${id}`,
        isAi: Boolean(useAi),
        run: async () => {
          const kb = safeLoadKb();
          const job = loadJobs(absJobs).find((j) => j.job_id === id);
          if (!job) throw new Error('Job not found.');
          const res = await generateCoverLetter({
            kb,
            job,
            matchReport: loadEvaluations(absJobs)[id] ?? null,
            useAi: Boolean(useAi),
            docsDir: absDocs,
            renderPdf: Boolean(findLocalBrowserExecutable()),
          });
          return { doc_id: res.doc_id, status: res.verification?.status };
        },
      });
    },

    getDocumentDetail(docId, kind = 'resume') {
      const id = assertSafeRecordId(docId, 'doc_id');
      const k = kind === 'cover-letter' ? 'cover-letter' : 'resume';
      const loaded = loadGeneratedDocument(id, k, absDocs);
      return {
        doc_id: loaded.doc_id,
        kind: k,
        document: loaded.document,
        qa_report: loaded.qa_report,
        ats_report: loaded.ats_report,
        diff_report: loaded.diff_report,
        evidence_manifest: loaded.evidence_manifest,
        has_pdf: Boolean(loaded.pdf_path),
        has_html: Boolean(loaded.html),
      };
    },

    getDocumentAsset(docId, kind, format) {
      const id = assertSafeRecordId(docId, 'doc_id');
      const k = kind === 'cover-letter' ? 'cover-letter' : 'resume';
      const loaded = loadGeneratedDocument(id, k, absDocs);
      if (format === 'html' && loaded.html) return { contentType: 'text/html; charset=utf-8', body: Buffer.from(loaded.html, 'utf8'), isSandbox: true };
      if (format === 'pdf' && loaded.pdf_path && existsSync(loaded.pdf_path)) return { contentType: 'application/pdf', body: readFileSync(loaded.pdf_path), isSandbox: false };
      if (format === 'json') return { contentType: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify(loaded.document, null, 2), 'utf8'), isSandbox: false };
      return null;
    },

    verifyDocument(docId, kind = 'resume') {
      const id = assertSafeRecordId(docId, 'doc_id');
      const kb = safeLoadKb();
      const loaded = loadGeneratedDocument(id, kind === 'cover-letter' ? 'cover-letter' : 'resume', absDocs);
      const job = loaded.document?.job_id ? loadJobs(absJobs).find((j) => j.job_id === loaded.document.job_id) ?? null : null;
      return verifyExistingDocument(id, kind === 'cover-letter' ? 'cover-letter' : 'resume', kb, { docsDir: absDocs, job });
    },

    restoreDoc(docRef) {
      if (!/^[a-zA-Z0-9._-]+@v\d+$/.test(String(docRef ?? ''))) {
        const err = new Error('Invalid document version reference.');
        // @ts-ignore
        err.status = 400;
        throw err;
      }
      return restoreDocumentVersion(docRef, absDocs);
    },

    backupDocuments() {
      const res = backupDocumentsState(absDocs);
      return { created: true, backup_name: basename(res.backup_path), sha256: res.sha256 };
    },

    // -----------------------------------------------------------------------
    // 6. Application Copilot & Tracker
    // -----------------------------------------------------------------------
    listApplications() {
      return buildAppsWithPendingCounts();
    },

    getApplicationDetail(appId) {
      const id = assertSafeRecordId(appId, 'application_id');
      const app = getApplication(id, absApps);
      if (!app) return null;
      const bank = loadAnswerBank(absApps);
      const kb = safeLoadKb();
      const candidate = loadProjectedCandidate(absKb, loadMatchingConfig());
      const answers = bank.filter((a) => (app.answer_bank_refs ?? []).includes(a.answer_id));
      const matched = matchAnswersToFields(app.fields ?? [], answers).map((m) => ({
        ...m,
        validation: m.answer ? validateAnswerForField(m.field, m.answer, candidate) : null,
      }));
      return {
        application: app,
        answers: matched,
        events: loadApplicationEvents(id, absApps),
        followups: loadFollowups(absApps).filter((f) => f.application_id === id),
        review_markdown: renderApplicationReviewMarkdown(app, { answerRecords: answers }),
      };
    },

    getAnswerBank() {
      return loadAnswerBank(absApps);
    },

    runPreflightForJob(jobId) {
      const id = assertSafeRecordId(jobId, 'job_id');
      const job = loadJobs(absJobs).find((j) => j.job_id === id);
      if (!job) return null;
      const candidate = loadProjectedCandidate(absKb, loadMatchingConfig());
      const matchReport = loadEvaluations(absJobs)[id] ?? null;
      const resumePkg = findLatestPackageForJob(id);
      return runApplicationPreflight({ job, candidate, matchReport, resumePkg, existingApplications: listApplications(absApps) });
    },

    async prepareApplication({ jobId, questions = [], useAi = false, think = false } = {}) {
      const id = assertSafeRecordId(jobId, 'job_id');
      const job = loadJobs(absJobs).find((j) => j.job_id === id);
      if (!job) throw new Error('Job not found.');
      const kb = safeLoadKb();
      const candidate = loadProjectedCandidate(absKb, loadMatchingConfig());
      const matchReport = loadEvaluations(absJobs)[id] ?? null;
      const resumePkg = findLatestPackageForJob(id);
      const appUrl = job.application_url || job.job_url || '';
      const fields = Array.isArray(questions) ? questions.map((q) => normalizeFormField(q, appUrl)) : [];
      const bank = loadAnswerBank(absApps);

      const gen = fields.length
        ? await generateAnswersForFields({
          fields,
          kb,
          candidate,
          job,
          answerBank: bank,
          useAi: Boolean(useAi),
          think: Boolean(think),
          model: getSettings().default_model,
          numCtx: getSettings().num_ctx,
        })
        : { results: [], newly_outdated_ids: [] };

      const updatedBank = bank.map((r) => (gen.newly_outdated_ids.includes(r.answer_id) ? updateAnswerRecord(r, { action: 'outdate' }) : r));
      const newRecords = gen.results.map((r) => r.answer).filter((a) => a && !a.reused);
      upsertAnswerBankRecords([...updatedBank, ...newRecords], absApps);

      const missingReq = gen.results
        .filter((r) => r.field.required && r.field.input_type !== 'file' && !String(r.answer?.approved_answer ?? r.answer?.draft_answer ?? '').trim())
        .map((r) => r.field.original_label);
      const preflight = runApplicationPreflight({ job, candidate, matchReport, resumePkg, existingApplications: listApplications(absApps), missingRequiredAnswers: missingReq });

      const app = createOrUpdateApplication({
        application_id: makeApplicationId(id),
        job_id: id,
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
        answers_content_hash: computeApplicationAnswersHash({ fieldMappings: gen.results.map((r) => ({ field: r.field, answer: r.answer })), resumePdf: resumePkg?.resume_pdf_path ?? null }),
        fields,
      }, absApps);

      saveApplicationReport(app, { preflight, answerRecords: gen.results.map((r) => r.answer).filter(Boolean) }, absApps);
      return { application: app, preflight, newly_outdated: gen.newly_outdated_ids.length };
    },

    mutateAnswer(answerId, { action, text, note }) {
      const id = assertSafeRecordId(answerId, 'answer_id');
      const bank = loadAnswerBank(absApps);
      const idx = bank.findIndex((a) => a.answer_id === id);
      if (idx === -1) return null;
      bank[idx] = updateAnswerRecord(bank[idx], { action, text, note });
      upsertAnswerBankRecords(bank, absApps);
      return bank[idx];
    },

    transitionApplication(appId, nextState, opts = {}) {
      const id = assertSafeRecordId(appId, 'application_id');
      const app = getApplication(id, absApps);
      if (!app) return null;
      if (nextState === 'approved_for_prefill' && app.preflight_outcome === 'not_eligible') {
        const err = new Error('Cannot approve prefill for a job with Phase 4 deterministic eligibility veto (not_eligible).');
        // @ts-ignore
        err.status = 409;
        throw err;
      }
      const next = transitionAndSaveApplication(id, nextState, opts, absApps);
      if (nextState === 'submitted_user_confirmed') {
        scheduleFollowup({ applicationId: id, daysAfter: 7, company: next.company, jobTitle: next.job_title }, absApps);
      }
      return next;
    },

    updateApplicationNotes(appId, notes) {
      const id = assertSafeRecordId(appId, 'application_id');
      const app = getApplication(id, absApps);
      if (!app) return null;
      return createOrUpdateApplication({ ...app, notes: String(notes ?? '').slice(0, 4000) }, absApps);
    },

    getBrowserStatus() {
      return { ...getBrowserStatus(absApps), chrome_available: Boolean(findLocalBrowserExecutable()) };
    },

    async browserInspect(appId) {
      const id = assertSafeRecordId(appId, 'application_id');
      const app = getApplication(id, absApps);
      if (!app) return null;
      const res = await inspectForm(app.application_url, { applicationId: id, appsDir: absApps, profileDir: absProfile });
      if (res.status === 'inspected') {
        createOrUpdateApplication({ ...app, fields: res.fields, ats_provider: res.adapter }, absApps);
      }
      return res;
    },

    async browserPrefill(appId, { userApprovedPrefill = false, persistentConsent = false } = {}) {
      const id = assertSafeRecordId(appId, 'application_id');
      const app = getApplication(id, absApps);
      if (!app) return null;
      if (userApprovedPrefill !== true || app.state !== 'approved_for_prefill') {
        const err = new Error('Prefill requires explicit user confirmation AND application state "approved_for_prefill".');
        // @ts-ignore
        err.status = 409;
        throw err;
      }
      const bank = loadAnswerBank(absApps);
      const records = bank.filter((a) => (app.answer_bank_refs ?? []).includes(a.answer_id));
      const resumePkg = findLatestPackageForJob(app.job_id);
      const candidate = loadProjectedCandidate(absKb, loadMatchingConfig());
      const mappings = matchAnswersToFields(app.fields ?? [], records).map((m) => (
        m.field.input_type === 'file'
          ? { field: m.field, attachment_path: resumePkg?.resume_pdf_path ?? null, attachment_verified: resumePkg?.status === 'verified' }
          : m
      ));
      const res = await prefillForm(app.application_url, mappings, {
        applicationId: id,
        userApprovedPrefill: true,
        appState: app.state,
        candidate,
        allowedDocsRoot: absDocs,
        persistentConsent: Boolean(persistentConsent),
        profileDir: absProfile,
        appsDir: absApps,
      });
      if (res.status === 'prefilled') {
        transitionAndSaveApplication(id, 'prefilled', { note: `Prefilled ${res.prefilled.length} field(s) via dashboard` }, absApps);
        transitionAndSaveApplication(id, 'awaiting_user_submission', { note: 'Awaiting manual user submission' }, absApps);
      }
      return res;
    },

    async browserClose() {
      return closeActiveBrowser(absApps);
    },

    // -----------------------------------------------------------------------
    // 7. Interviews, Follow-ups & Local .ICS Export
    // -----------------------------------------------------------------------
    getInterviewsAndFollowups() {
      const kb = safeLoadKb();
      const verifiedStories = (kb.facts ?? [])
        .filter((f) => f.verification_status === 'verified' && ['experience', 'project', 'achievement'].includes(f.category))
        .map((f) => ({ fact_id: f.fact_id, category: f.category, value: f.value, source_document: f.source_document }));
      return {
        followups: loadFollowups(absApps),
        interviews: loadInterviews(),
        verified_evidence_stories: verifiedStories,
      };
    },

    createFollowup(payload) {
      return scheduleFollowup({
        applicationId: assertSafeRecordId(payload.application_id, 'application_id'),
        dueDate: payload.due_date || null,
        daysAfter: Number(payload.days_after) || 7,
        kind: payload.kind === 'interview_reminder' ? 'interview_reminder' : 'post_submission_followup',
        notes: String(payload.notes ?? '').slice(0, 1000),
      }, absApps);
    },

    setFollowupStatus(followupId, status) {
      return updateFollowupStatus(assertSafeRecordId(followupId, 'followup_id'), status, absApps);
    },

    createInterview(payload) {
      const list = loadInterviews();
      const rec = {
        interview_id: `int_${randomBytes(5).toString('hex')}`,
        application_id: payload.application_id ? assertSafeRecordId(payload.application_id, 'application_id') : null,
        company: String(payload.company ?? '').slice(0, 120),
        role: String(payload.role ?? '').slice(0, 120),
        round: String(payload.round ?? 'Technical').slice(0, 80),
        scheduled_at: String(payload.scheduled_at ?? '').slice(0, 40),
        duration_minutes: Math.max(15, Math.min(Number(payload.duration_minutes) || 60, 240)),
        meeting_url: /^https:\/\//i.test(String(payload.meeting_url ?? '')) ? String(payload.meeting_url) : '',
        status: 'scheduled',
        prep_notes: String(payload.prep_notes ?? '').slice(0, 4000),
        debrief_notes: '',
        created_at: new Date().toISOString(),
      };
      list.push(rec);
      saveInterviews(list);
      return rec;
    },

    updateInterview(interviewId, patch) {
      const id = assertSafeRecordId(interviewId, 'interview_id');
      const list = loadInterviews();
      const idx = list.findIndex((i) => i.interview_id === id);
      if (idx === -1) return null;
      list[idx] = {
        ...list[idx],
        status: ['scheduled', 'completed', 'cancelled'].includes(patch.status) ? patch.status : list[idx].status,
        prep_notes: patch.prep_notes !== undefined ? String(patch.prep_notes).slice(0, 4000) : list[idx].prep_notes,
        debrief_notes: patch.debrief_notes !== undefined ? String(patch.debrief_notes).slice(0, 4000) : list[idx].debrief_notes,
        updated_at: new Date().toISOString(),
      };
      saveInterviews(list);
      return list[idx];
    },

    exportInterviewIcs(interviewId) {
      const id = assertSafeRecordId(interviewId, 'interview_id');
      const rec = loadInterviews().find((i) => i.interview_id === id);
      if (!rec) return null;
      const start = new Date(rec.scheduled_at);
      if (Number.isNaN(start.getTime())) return null;
      const end = new Date(start.getTime() + (rec.duration_minutes || 60) * 60_000);
      const fmt = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      const escIcs = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
      return [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//RoleVeda//Local Command Center//EN',
        'BEGIN:VEVENT',
        `UID:${rec.interview_id}@roleveda.local`,
        `DTSTAMP:${fmt(new Date())}`,
        `DTSTART:${fmt(start)}`,
        `DTEND:${fmt(end)}`,
        `SUMMARY:${escIcs(`${rec.company} — ${rec.role} (${rec.round})`)}`,
        `DESCRIPTION:${escIcs(rec.prep_notes)}`,
        ...(rec.meeting_url ? [`URL:${rec.meeting_url}`] : []),
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n');
    },

    // -----------------------------------------------------------------------
    // 8. Analytics & Exports
    // -----------------------------------------------------------------------
    getAnalytics(range = 'all') {
      const r = ['7d', '30d', '90d', 'all'].includes(range) ? range : 'all';
      return buildCareerAnalytics({
        jobs: loadJobs(absJobs),
        evaluations: loadEvaluations(absJobs),
        kb: safeLoadKb(),
        documents: listDocumentSummaries(),
        applications: listApplications(absApps),
        events: loadApplicationEvents(null, absApps),
        followups: loadFollowups(absApps),
        interviews: loadInterviews(),
        range: r,
      });
    },

    exportApplications(format = 'csv') {
      if (format === 'csv') return { contentType: 'text/csv; charset=utf-8', filename: 'roleveda-applications.csv', body: exportApplicationsCsv(absApps) };
      return { contentType: 'application/json; charset=utf-8', filename: 'roleveda-applications.json', body: JSON.stringify(listApplications(absApps), null, 2) + '\n' };
    },

    exportAnalyticsCsv(range = 'all') {
      const a = this.getAnalytics(range);
      const rows = [
        ['metric', 'value', 'sample_size'],
        ['range', a.range, ''],
        ['jobs_total', a.sample_sizes.jobs, a.sample_sizes.jobs],
        ['evaluations_total', a.sample_sizes.evaluations, a.sample_sizes.evaluations],
        ['eligible', a.job_pipeline.eligible, a.sample_sizes.evaluations],
        ['not_eligible', a.job_pipeline.not_eligible, a.sample_sizes.evaluations],
        ['applications_prepared', a.application_funnel.prepared, a.sample_sizes.applications],
        ['applications_submitted', a.application_funnel.submitted, a.sample_sizes.applications],
        ['interviews', a.application_funnel.interview, a.sample_sizes.applications],
        ['offers', a.application_funnel.offer, a.sample_sizes.applications],
        ['rejected', a.application_funnel.rejected, a.sample_sizes.applications],
        ['app_to_response_pct', a.conversions.application_to_response.rate ?? 'N/A', a.conversions.application_to_response.denominator],
        ['response_to_interview_pct', a.conversions.response_to_interview.rate ?? 'N/A', a.conversions.response_to_interview.denominator],
        ['interview_to_offer_pct', a.conversions.interview_to_offer.rate ?? 'N/A', a.conversions.interview_to_offer.denominator],
      ];
      return rows.map((r) => r.map(neutralizeCsvCell).join(',')).join('\n') + '\n';
    },

    // -----------------------------------------------------------------------
    // 9. AI Models & System Monitor (read-only local diagnostics!)
    // -----------------------------------------------------------------------
    async getSystemStatus({ probeOllama = false } = {}) {
      const policy = loadProviderPolicy();
      const settings = getSettings();
      let ollamaReachable = false;
      let installedModels = [];
      let loadedModels = [];
      let ollamaError = null;

      if (probeOllama) {
        try {
          const client = createOllamaClient({ model: settings.default_model, numCtx: settings.num_ctx, timeoutMs: 3000, maxRetries: 0 });
          const tags = await client.listModels();
          ollamaReachable = true;
          installedModels = tags.models ?? [];
          const psRes = await fetch('http://127.0.0.1:11434/api/ps', { redirect: 'error', signal: AbortSignal.timeout(2000) });
          if (psRes.ok) {
            const psJson = await psRes.json();
            loadedModels = psJson.models ?? [];
          }
        } catch (err) {
          ollamaError = String(err?.message ?? err).slice(0, 180);
        }
      }

      let gpu = null;
      try {
        const { stdout } = await execFileAsync('nvidia-smi', ['--query-gpu=name,memory.used,memory.total,memory.free', '--format=csv,noheader,nounits'], { timeout: 2000, windowsHide: true });
        const line = stdout.trim().split(/\r?\n/)[0];
        if (line) {
          const [name, used, total, free] = line.split(',').map((s) => s.trim());
          gpu = { name, memory_used_mib: Number(used), memory_total_mib: Number(total), memory_free_mib: Number(free) };
        }
      } catch {
        gpu = null; // unavailable on non-NVIDIA / no nvidia-smi
      }

      let disk = null;
      try {
        const st = statfsSync(absDash);
        disk = {
          free_gb: Number(((st.bavail * st.bsize) / (1024 ** 3)).toFixed(2)),
          total_gb: Number(((st.blocks * st.bsize) / (1024 ** 3)).toFixed(2)),
        };
      } catch {
        disk = null;
      }

      return {
        server: {
          bind_host: '127.0.0.1',
          node_version: process.version,
          platform: `${os.platform()} ${os.release()}`,
          uptime_sec: Math.floor(process.uptime()),
          rss_mb: Number((process.memoryUsage().rss / (1024 ** 2)).toFixed(1)),
          legacy_web_active: false,
        },
        hardware: {
          cpu_model: os.cpus()[0]?.model ?? 'unknown',
          cpu_cores: os.cpus().length,
          total_ram_gb: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
          free_ram_gb: Number((os.freemem() / (1024 ** 3)).toFixed(2)),
          gpu,
          disk,
        },
        ollama: {
          endpoint: 'http://127.0.0.1:11434',
          probed: Boolean(probeOllama),
          reachable: ollamaReachable,
          selected_model: settings.default_model,
          num_ctx: settings.num_ctx,
          installed_models: installedModels,
          loaded_models: loadedModels,
          error: ollamaError,
          last_inference_status: stateMeta.last_inference_status,
          last_inference_at: stateMeta.last_inference_at,
          last_model_error: stateMeta.last_model_error,
        },
        providers: Object.entries(policy.providers ?? {}).map(([id, p]) => ({
          id,
          enabled: Boolean(p.enabled),
          local: Boolean(p.local),
          has_api_key_field: false, // NEVER expose keys!
        })),
        active_providers: listEnabledProviders(policy, {}),
        queue: taskManager.queueSummary(),
        browser: { ...getBrowserStatus(absApps), chrome_available: Boolean(findLocalBrowserExecutable()) },
      };
    },

    async shutdown() {
      taskManager.shutdown();
      await closeActiveBrowser(absApps).catch(() => {});
    },
  };
}
