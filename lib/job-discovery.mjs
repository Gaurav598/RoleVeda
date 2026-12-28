// @ts-check
/**
 * lib/job-discovery.mjs — Complete Phase 3 local-first Job Discovery Engine.
 *
 * Pipeline:
 *   Source selection -> Search profile (verified KB facts only) -> Source fetch
 *   -> HTML/JSON-LD/API extraction -> Posting sanitization (posting-guard.mjs)
 *   -> Deterministic normalization -> Validation -> Multi-signal deduplication
 *   -> Freshness/lifecycle update -> Raw + Normalized + SQLite persistence
 *
 * Note: Zero GPU/LLM inference is performed during ordinary Phase 3 ingestion.
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadYaml } from './yaml-document.mjs';
import { flattenJsonLd, isJobPosting } from '../providers/_json-ld.mjs';
import { htmlToText } from '../providers/_html-to-text.mjs';
import {
  DEFAULT_JOBS_DATA_DIR,
  DEFAULT_SOURCES_CONFIG,
  getSource,
  loadSourceRegistry,
  recordSourceScanOutcome,
} from './job-source-registry.mjs';
import {
  DEFAULT_SEARCH_PROFILE_EXAMPLE,
  loadSearchProfile,
  matchesSearchProfile,
  validateSearchProfile,
} from './job-search-profile.mjs';
import {
  createConcurrencyLimiter,
  createDiscoveryHttpClient,
  DiscoveryHttpError,
} from './job-source-http.mjs';
import {
  evaluateRefreshOutcome,
  normalizeJobRecord,
  validateJobRecord,
} from './job-schema.mjs';
import { deduplicateBatch } from './job-dedup.mjs';
import {
  loadDedupReview,
  loadJobs,
  pruneRawSnapshots,
  saveJobsAndIndex,
  saveRawSnapshot,
  writeScanReport,
} from './job-store.mjs';
import { DEFAULT_KB_DIR } from './candidate-kb.mjs';

export const MAX_LOCAL_IMPORT_BYTES = 10 * 1024 * 1024; // 10 MiB
const ALLOWED_IMPORT_EXTENSIONS = new Set(['.json', '.jsonl', '.csv']);

/**
 * Load a single reviewed provider module strictly by filename inside providers/.
 * Blocks path traversal and never loads `_` helpers or blocked providers.
 */
export async function loadReviewedProvider(providerName, providersDir = resolve('providers')) {
  const name = String(providerName ?? '').trim();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error(`Invalid provider module name: "${name}"`);
  }
  const absDir = resolve(providersDir);
  const absFile = resolve(join(absDir, `${name}.mjs`));
  if (!absFile.startsWith(absDir + sep)) {
    throw new Error(`Provider path escapes providers directory: ${name}`);
  }
  if (!existsSync(absFile)) {
    throw new Error(`Provider module not found: providers/${name}.mjs`);
  }
  if (lstatSync(absFile).isSymbolicLink()) {
    throw new Error(`Refusing to load symlinked provider module: providers/${name}.mjs`);
  }
  const mod = await import(pathToFileURL(absFile).href);
  const provider = mod.default;
  if (!provider || typeof provider.fetch !== 'function' || !provider.id) {
    throw new Error(`Provider module providers/${name}.mjs lacks { id, fetch } default export`);
  }
  return provider;
}

/**
 * Extract structured job metadata from a JSON-LD <script type="application/ld+json">
 * block or fall back to deterministic HTML title + visible text extraction.
 */
export function extractJobFromHtml(html, pageUrl) {
  const rawHtml = String(html ?? '');
  const ldBlocks = [];
  const re = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(rawHtml)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      for (const node of flattenJsonLd(parsed)) {
        if (isJobPosting(node)) ldBlocks.push(node);
      }
    } catch {
      // Ignore malformed JSON-LD block; continue checking others.
    }
  }

  if (ldBlocks.length > 0) {
    const jp = ldBlocks[0];
    const addr = Array.isArray(jp.jobLocation) ? jp.jobLocation[0]?.address : jp.jobLocation?.address;
    const locParts = [addr?.addressLocality, addr?.addressRegion, addr?.addressCountry].filter(Boolean);
    const salaryVal = jp.baseSalary?.value;
    return {
      title: typeof jp.title === 'string' ? jp.title : '',
      company: typeof jp.hiringOrganization === 'string'
        ? jp.hiringOrganization
        : (jp.hiringOrganization?.name ?? ''),
      url: typeof jp.url === 'string' && /^https?:\/\//i.test(jp.url) ? jp.url : pageUrl,
      application_url: typeof jp.url === 'string' && /^https?:\/\//i.test(jp.url) ? jp.url : pageUrl,
      location: locParts.join(', '),
      country: addr?.addressCountry ?? null,
      workplaceType: typeof jp.jobLocationType === 'string' && /telecommute/i.test(jp.jobLocationType) ? 'remote' : undefined,
      employmentType: Array.isArray(jp.employmentType) ? jp.employmentType[0] : jp.employmentType,
      description: typeof jp.description === 'string' ? jp.description : '',
      postedAt: jp.datePosted ?? null,
      externalId: typeof jp.identifier?.value === 'string' ? jp.identifier.value : (typeof jp.identifier === 'string' ? jp.identifier : null),
      salary_min: typeof salaryVal?.minValue === 'number' ? salaryVal.minValue : (typeof salaryVal?.value === 'number' ? salaryVal.value : undefined),
      salary_max: typeof salaryVal?.maxValue === 'number' ? salaryVal.maxValue : (typeof salaryVal?.value === 'number' ? salaryVal.value : undefined),
      salary_currency: typeof jp.baseSalary?.currency === 'string' ? jp.baseSalary.currency : undefined,
      extraction_method: 'json_ld',
    };
  }

  // Fallback: HTML <title> + sanitized body text
  const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawTitle = titleMatch ? htmlToText(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
  let hostFallback = '';
  try {
    hostFallback = new URL(pageUrl).hostname.replace(/^www\./, '');
  } catch {}
  return {
    title: rawTitle || 'Untitled Role',
    company: hostFallback,
    url: pageUrl,
    application_url: pageUrl,
    location: '',
    description: rawHtml,
    extraction_method: 'html_fallback',
  };
}

/**
 * Simple RFC 4180 CSV parser (zero extra dependencies, handles quoted commas & newlines).
 */
export function parseCsvRecords(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== '')) rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  return rows.slice(1).map((cols) => {
    const obj = {};
    for (let i = 0; i < headers.length; i++) {
      if (headers[i]) obj[headers[i]] = (cols[i] ?? '').trim();
    }
    return obj;
  });
}

function assertSafeLocalFile(filePath, allowedRoot = process.cwd()) {
  const raw = String(filePath ?? '');
  if (!raw || raw.includes('\0')) {
    throw new Error('Invalid local import file path');
  }
  const absRoot = resolve(allowedRoot);
  const absPath = resolve(raw);
  if (absPath !== absRoot && !absPath.startsWith(absRoot + sep)) {
    throw new Error(`Refusing local import path outside allowed root (${absRoot}): ${absPath}`);
  }
  if (!existsSync(absPath)) {
    throw new Error(`Import file not found: ${absPath}`);
  }
  const st = lstatSync(absPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink import file: ${absPath}`);
  }
  if (!st.isFile()) {
    throw new Error(`Import path is not a regular file: ${absPath}`);
  }
  if (st.size > MAX_LOCAL_IMPORT_BYTES) {
    throw new Error(`Import file exceeds ${MAX_LOCAL_IMPORT_BYTES} bytes cap (${st.size} bytes)`);
  }
  const ext = extname(absPath).toLowerCase();
  if (!ALLOWED_IMPORT_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported job import extension "${ext}" (allowed: .json, .jsonl, .csv)`);
  }
  return { absPath, ext };
}

/**
 * Execute a bounded one-shot discovery scan over enabled (or selected) sources.
 */
export async function runDiscoveryScan({
  configPath = DEFAULT_SOURCES_CONFIG,
  dataDir = DEFAULT_JOBS_DATA_DIR,
  kbDir = DEFAULT_KB_DIR,
  profileExamplePath = DEFAULT_SEARCH_PROFILE_EXAMPLE,
  sourceId = null,
  query = '',
  location = '',
  maxPages = null,
  dryRun = false,
  applyProfileFilter = true,
  httpClient = null,
  providerLoader = loadReviewedProvider,
  signal = undefined,
} = {}) {
  const startedAt = new Date().toISOString();
  const registry = loadSourceRegistry({ configPath, dataDir });
  const { profile, sources: profileSources } = loadSearchProfile({
    examplePath: profileExamplePath,
    dataDir,
    kbDir,
  });
  const pv = validateSearchProfile(profile);
  if (!pv.valid) {
    throw new Error(`Invalid search profile: ${pv.errors.join('; ')}`);
  }

  let selected;
  if (sourceId) {
    const target = getSource(registry, sourceId);
    if (!target.enabled) {
      throw new Error(`Source "${sourceId}" is disabled. Enable it explicitly first via \`jobs-cli sources enable ${sourceId}\`.`);
    }
    if (target.provider.startsWith('builtin_')) {
      throw new Error(`Source "${sourceId}" is a non-scannable manual/local source (${target.source_type}).`);
    }
    selected = [target];
  } else {
    selected = registry.sources.filter((s) => s.enabled && !s.provider.startsWith('builtin_'));
  }

  const client = httpClient ?? createDiscoveryHttpClient({
    httpsOnly: registry.global_policy.https_only,
    timeoutMs: registry.global_policy.default_timeout_ms,
    maxBytes: registry.global_policy.max_response_bytes,
    maxRedirects: registry.global_policy.max_redirects,
    respectRobots: registry.global_policy.respect_robots_txt,
    maxConcurrent: registry.global_policy.max_concurrent_providers,
  });

  const runSource = createConcurrencyLimiter(registry.global_policy.max_concurrent_providers);
  const incomingNormalized = [];
  const sourceReports = [];

  await Promise.all(selected.map((source) => runSource(async () => {
    const t0 = Date.now();
    const report = {
      id: source.id,
      provider: source.provider,
      ok: false,
      fetched: 0,
      matched: 0,
      duration_ms: 0,
      error: null,
    };
    try {
      if (signal?.aborted) throw new DiscoveryHttpError('ABORTED', 'Scan cancelled');
      const provider = await providerLoader(source.provider);
      const effectiveMaxPages = maxPages ? Math.max(1, Math.min(Number(maxPages), 10)) : source.rate_limit.max_pages;
      const entry = {
        name: source.display_name,
        provider: source.provider,
        ...source.config,
        max_pages: effectiveMaxPages,
        ...(query ? { searchKeywords: query } : {}),
        ...(location ? { searchLocation: location } : {}),
      };
      const ctx = client.makeProviderCtx(source, { maxPages: effectiveMaxPages, signal });
      const rawJobs = await provider.fetch(entry, ctx);
      if (!Array.isArray(rawJobs)) {
        throw new Error(`Provider "${source.provider}" returned non-array result`);
      }
      report.fetched = rawJobs.length;
      const retrievedAt = new Date().toISOString();

      for (const rawJob of rawJobs) {
        let rawMeta = { rawRef: null, rawSha256: null };
        if (!dryRun) {
          rawMeta = saveRawSnapshot(dataDir, source.id, rawJob, { retrievedAt });
        }
        const normalized = normalizeJobRecord(rawJob, {
          sourceId: source.id,
          sourceType: source.source_type,
          retrievedAt,
          rawRef: rawMeta.rawRef,
          rawSha256: rawMeta.rawSha256,
        });
        const v = validateJobRecord(normalized);
        if (!v.valid) continue;

        if (applyProfileFilter) {
          const match = matchesSearchProfile(normalized, profile, {
            queryOverride: query,
            locationOverride: location,
          });
          if (!match.matched) continue;
        }
        report.matched++;
        incomingNormalized.push(normalized);
      }

      report.ok = true;
      if (!dryRun) {
        recordSourceScanOutcome(source.id, { ok: true, at: retrievedAt }, { dataDir });
      }
    } catch (err) {
      report.ok = false;
      report.error = String(err?.message || err).slice(0, 500);
      if (!dryRun) {
        recordSourceScanOutcome(source.id, { ok: false, error: report.error }, { dataDir });
      }
    } finally {
      report.duration_ms = Date.now() - t0;
      sourceReports.push(report);
    }
  })));

  const existingJobs = dryRun ? [] : loadJobs(dataDir);
  const existingUncertain = dryRun ? [] : loadDedupReview(dataDir);
  const deduped = deduplicateBatch(existingJobs, incomingNormalized, existingUncertain);

  let persistence = null;
  if (!dryRun) {
    persistence = saveJobsAndIndex(deduped.records, { dataDir, uncertain: deduped.uncertain });
    pruneRawSnapshots(dataDir, { maxFiles: 5000 });
  }

  const finishedAt = new Date().toISOString();
  const scanReport = {
    schema_version: 1,
    started_at: startedAt,
    finished_at: finishedAt,
    dry_run: dryRun,
    query: query || null,
    location: location || null,
    profile_sources: profileSources,
    sources: sourceReports,
    totals: {
      sources_selected: selected.length,
      sources_ok: sourceReports.filter((s) => s.ok).length,
      sources_failed: sourceReports.filter((s) => !s.ok).length,
      fetched: sourceReports.reduce((a, b) => a + b.fetched, 0),
      matched: sourceReports.reduce((a, b) => a + b.matched, 0),
      ...deduped.stats,
    },
    persistence,
  };

  if (!dryRun) {
    scanReport.report_files = writeScanReport(dataDir, scanReport);
  }
  return { report: scanReport, jobs: dryRun ? deduped.records : undefined };
}

/**
 * Import a single user-supplied job posting URL (SSRF-guarded, HTTPS-only, robots-checked).
 */
export async function importJobFromUrl(rawUrl, {
  dataDir = DEFAULT_JOBS_DATA_DIR,
  dryRun = false,
  httpClient = null,
  signal = undefined,
} = {}) {
  const client = httpClient ?? createDiscoveryHttpClient({
    httpsOnly: true,
    respectRobots: true,
    maxConcurrent: 1,
  });
  const retrievedAt = new Date().toISOString();
  const res = await client.fetchDetailed(rawUrl, {
    sourceId: 'manual-url',
    rateLimit: { requests_per_minute: 10, min_interval_ms: 1500 },
    respectRobots: true,
    signal,
    headers: { accept: 'text/html,application/xhtml+xml,application/json' },
  });

  const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase();
  const extracted = contentType.includes('application/json')
    ? JSON.parse(res.text)
    : extractJobFromHtml(res.text, res.url);

  const rawMeta = dryRun ? { rawRef: null, rawSha256: null } : saveRawSnapshot(dataDir, 'manual-url', { url: res.url, content_type: contentType, extracted }, { retrievedAt });
  const normalized = normalizeJobRecord(extracted, {
    sourceId: 'manual-url',
    sourceType: 'user_supplied_url',
    retrievedAt,
    rawRef: rawMeta.rawRef,
    rawSha256: rawMeta.rawSha256,
  });
  const v = validateJobRecord(normalized);
  if (!v.valid) throw new Error(`Imported job validation failed: ${v.errors.join('; ')}`);

  if (dryRun) return { dry_run: true, job: normalized, stats: { added: 1, merged: 0, reposted: 0, flagged_uncertain: 0 } };
  const deduped = deduplicateBatch(loadJobs(dataDir), [normalized], loadDedupReview(dataDir));
  const saved = saveJobsAndIndex(deduped.records, { dataDir, uncertain: deduped.uncertain });
  return { dry_run: false, job: normalized, stats: deduped.stats, saved };
}

/**
 * Import jobs from a local .json, .jsonl, or .csv file (zero network).
 */
export function importJobsFromFile(filePath, {
  dataDir = DEFAULT_JOBS_DATA_DIR,
  allowedRoot = process.cwd(),
  dryRun = false,
} = {}) {
  const { absPath, ext } = assertSafeLocalFile(filePath, allowedRoot);
  const content = readFileSync(absPath, 'utf8');
  let rawItems = [];
  if (ext === '.json') {
    const parsed = JSON.parse(content);
    rawItems = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.jobs) ? parsed.jobs : [parsed]);
  } else if (ext === '.jsonl') {
    rawItems = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } else if (ext === '.csv') {
    rawItems = parseCsvRecords(content);
  }

  const retrievedAt = new Date().toISOString();
  const normalized = [];
  const invalid = [];
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i];
    if (!raw || typeof raw !== 'object') {
      invalid.push({ index: i, error: 'record is not an object' });
      continue;
    }
    const rawMeta = dryRun ? { rawRef: null, rawSha256: null } : saveRawSnapshot(dataDir, 'local-file', raw, { retrievedAt });
    const rec = normalizeJobRecord(raw, {
      sourceId: 'local-file',
      sourceType: 'local_file_import',
      retrievedAt,
      rawRef: rawMeta.rawRef,
      rawSha256: rawMeta.rawSha256,
    });
    const v = validateJobRecord(rec);
    if (!v.valid) invalid.push({ index: i, error: v.errors.join('; ') });
    else normalized.push(rec);
  }

  if (dryRun) return { dry_run: true, file: absPath, count: normalized.length, invalid, jobs: normalized };
  const deduped = deduplicateBatch(loadJobs(dataDir), normalized, loadDedupReview(dataDir));
  const saved = saveJobsAndIndex(deduped.records, { dataDir, uncertain: deduped.uncertain });
  return { dry_run: false, file: absPath, count: normalized.length, invalid, stats: deduped.stats, saved };
}

/**
 * Add a manual job entry directly (zero network).
 */
export function addManualJob(input, { dataDir = DEFAULT_JOBS_DATA_DIR, dryRun = false } = {}) {
  if (!input?.company || !input?.job_title) {
    throw new Error('Manual job entry requires at least company and job_title');
  }
  const retrievedAt = new Date().toISOString();
  const rawMeta = dryRun ? { rawRef: null, rawSha256: null } : saveRawSnapshot(dataDir, 'manual-entry', input, { retrievedAt });
  const rec = normalizeJobRecord(input, {
    sourceId: 'manual-entry',
    sourceType: 'manual_entry',
    retrievedAt,
    rawRef: rawMeta.rawRef,
    rawSha256: rawMeta.rawSha256,
  });
  const v = validateJobRecord(rec);
  if (!v.valid) throw new Error(`Invalid manual job entry: ${v.errors.join('; ')}`);
  if (dryRun) return { dry_run: true, job: rec };
  const deduped = deduplicateBatch(loadJobs(dataDir), [rec], loadDedupReview(dataDir));
  const saved = saveJobsAndIndex(deduped.records, { dataDir, uncertain: deduped.uncertain });
  return { dry_run: false, job: rec, stats: deduped.stats, saved };
}

/**
 * Refresh one stored job conservatively. A single transient failure never marks it expired.
 */
export async function refreshJobById(jobId, {
  dataDir = DEFAULT_JOBS_DATA_DIR,
  httpClient = null,
  signal = undefined,
} = {}) {
  const jobs = loadJobs(dataDir);
  const idx = jobs.findIndex((j) => j.job_id === jobId);
  if (idx === -1) throw new Error(`Job not found: ${jobId}`);
  const job = jobs[idx];
  if (!job.job_url) {
    throw new Error(`Job ${jobId} has no job_url to refresh`);
  }

  const client = httpClient ?? createDiscoveryHttpClient({ httpsOnly: true, respectRobots: true, maxConcurrent: 1, maxRetries: 1 });
  let outcome;
  try {
    const res = await client.fetchDetailed(job.job_url, {
      sourceId: `refresh:${job.source_id}`,
      rateLimit: { requests_per_minute: 10, min_interval_ms: 1500 },
      respectRobots: true,
      signal,
    });
    const closedText = /\b(?:this job (?:is no longer available|has been filled|has closed)|position has been filled|job expired)\b/i.test(res.text);
    outcome = closedText ? { kind: 'closed', reason: 'closure_text' } : { kind: 'active' };
  } catch (err) {
    if (err?.status === 404 || err?.status === 410) {
      outcome = { kind: 'not_found', confirmedGone: false };
    } else if (err?.code === 'CLOUDFLARE_CHALLENGE' || err?.code === 'ROBOTS_DISALLOWED') {
      outcome = { kind: 'transient_error', reason: err.code };
    } else {
      outcome = { kind: 'transient_error', reason: err?.code || String(err?.message || err).slice(0, 120) };
    }
  }

  const updated = evaluateRefreshOutcome(job, outcome);
  jobs[idx] = updated;
  saveJobsAndIndex(jobs, { dataDir });
  return { job_id: jobId, outcome, previous_status: job.posting_status, new_status: updated.posting_status, consecutive_failures: updated.consecutive_failures };
}
