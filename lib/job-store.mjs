// @ts-check
/**
 * lib/job-store.mjs — Local-first persistence for raw postings, normalized jobs,
 * archived records, scan reports, duplicate-review state, and derived SQLite index.
 *
 * Canonical store:
 *   data/jobs/normalized/jobs.json (atomic write + file lock)
 *   data/jobs/raw/<source_id>/<YYYY-MM-DD>/<sha256>.json
 *   data/jobs/archive/archived-jobs.json
 *   data/jobs/reports/scan-<timestamp>.{json,md}
 *   data/jobs/state/dedup-review.json
 *
 * Derived index (built using Node 26 built-in node:sqlite — zero external deps):
 *   data/jobs/state/jobs-index.sqlite
 */

import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_JOBS_DATA_DIR } from './job-source-registry.mjs';
import { sha256Hex, validateJobRecord } from './job-schema.mjs';

export const STORE_SCHEMA_VERSION = 1;
const LOCK_STALE_MS = 30_000;

function sanitizeSegment(seg) {
  const cleaned = String(seg ?? '').trim().replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '');
  return cleaned || 'unknown';
}

export function assertPathInside(targetPath, rootDir) {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) {
    throw new Error(`Unsafe storage path escapes data root: ${absTarget}`);
  }
  if (existsSync(absTarget) && lstatSync(absTarget).isSymbolicLink()) {
    throw new Error(`Refusing to write through symlink: ${absTarget}`);
  }
  return absTarget;
}

export function ensureStoreLayout(dataDir = DEFAULT_JOBS_DATA_DIR) {
  const root = resolve(dataDir);
  const dirs = {
    root,
    raw: join(root, 'raw'),
    normalized: join(root, 'normalized'),
    archive: join(root, 'archive'),
    reports: join(root, 'reports'),
    state: join(root, 'state'),
  };
  for (const d of Object.values(dirs)) {
    mkdirSync(d, { recursive: true });
    if (lstatSync(d).isSymbolicLink()) {
      throw new Error(`Storage directory must not be a symlink: ${d}`);
    }
  }
  return dirs;
}

function writeAtomicSync(filePath, content, rootDir) {
  const target = assertPathInside(filePath, rootDir);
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

export function withStoreLock(dataDir, fn) {
  const dirs = ensureStoreLayout(dataDir);
  const lockPath = join(dirs.state, '.jobs-store.lock');
  let fd = null;
  const acquire = () => {
    try {
      fd = openSync(lockPath, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const info = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (Date.now() - (info?.at ?? 0) > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          return false;
        }
      } catch {
        // Corrupt/stale lock
        try { unlinkSync(lockPath); } catch {}
        return false;
      }
      return false;
    }
  };
  for (let attempt = 0; attempt < 10; attempt++) {
    if (acquire()) break;
  }
  if (fd === null) {
    throw new Error(`Could not acquire store lock at ${lockPath}`);
  }
  try {
    return fn(dirs);
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
}

export function jobsFilePath(dataDir = DEFAULT_JOBS_DATA_DIR) {
  return join(resolve(dataDir), 'normalized', 'jobs.json');
}

export function sqliteIndexPath(dataDir = DEFAULT_JOBS_DATA_DIR) {
  return join(resolve(dataDir), 'state', 'jobs-index.sqlite');
}

export function dedupReviewPath(dataDir = DEFAULT_JOBS_DATA_DIR) {
  return join(resolve(dataDir), 'state', 'dedup-review.json');
}

export function archiveFilePath(dataDir = DEFAULT_JOBS_DATA_DIR) {
  return join(resolve(dataDir), 'archive', 'archived-jobs.json');
}

/**
 * Save immutable raw posting payload snapshot under data/jobs/raw/<source>/<date>/<sha256>.json
 */
export function saveRawSnapshot(dataDir, sourceId, payload, { retrievedAt = new Date().toISOString() } = {}) {
  const dirs = ensureStoreLayout(dataDir);
  const datePart = String(retrievedAt).slice(0, 10).replace(/[^0-9-]/g, '') || 'unknown-date';
  const safeSource = sanitizeSegment(sourceId);
  const serialized = JSON.stringify({
    source_id: sourceId,
    retrieved_at: retrievedAt,
    payload,
  }, null, 2) + '\n';
  const hash = sha256Hex(serialized);
  const relPath = join('raw', safeSource, datePart, `${hash.slice(0, 24)}.json`);
  const absPath = join(dirs.root, relPath);
  if (!existsSync(absPath)) {
    writeAtomicSync(absPath, serialized, dirs.root);
  }
  return { rawRef: relPath.replace(/\\/g, '/'), rawSha256: hash };
}

export function loadJobs(dataDir = DEFAULT_JOBS_DATA_DIR) {
  const p = jobsFilePath(dataDir);
  if (!existsSync(p)) return [];
  const parsed = JSON.parse(readFileSync(p, 'utf8'));
  return Array.isArray(parsed?.jobs) ? parsed.jobs : [];
}

export function loadDedupReview(dataDir = DEFAULT_JOBS_DATA_DIR) {
  const p = dedupReviewPath(dataDir);
  if (!existsSync(p)) return [];
  const parsed = JSON.parse(readFileSync(p, 'utf8'));
  return Array.isArray(parsed?.pairs) ? parsed.pairs : [];
}

export function loadArchivedJobs(dataDir = DEFAULT_JOBS_DATA_DIR) {
  const p = archiveFilePath(dataDir);
  if (!existsSync(p)) return [];
  const parsed = JSON.parse(readFileSync(p, 'utf8'));
  return Array.isArray(parsed?.jobs) ? parsed.jobs : [];
}

/**
 * Rebuild derived SQLite index cleanly from canonical normalized jobs array.
 */
export function rebuildSqliteIndex(dataDir = DEFAULT_JOBS_DATA_DIR, jobs = null) {
  const dirs = ensureStoreLayout(dataDir);
  const records = jobs ?? loadJobs(dataDir);
  const dbPath = assertPathInside(sqliteIndexPath(dataDir), dirs.root);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        source_job_id TEXT,
        company TEXT NOT NULL,
        job_title TEXT NOT NULL,
        job_url TEXT,
        canonical_url TEXT,
        location TEXT,
        country TEXT,
        work_mode TEXT,
        employment_type TEXT,
        seniority TEXT,
        experience_min REAL,
        experience_max REAL,
        salary_min REAL,
        salary_max REAL,
        salary_currency TEXT,
        posted_at TEXT,
        first_seen_at TEXT,
        last_seen_at TEXT,
        last_checked_at TEXT,
        posting_status TEXT NOT NULL,
        content_hash TEXT,
        guard_verdict TEXT,
        required_skills_json TEXT,
        preferred_skills_json TEXT,
        description TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(posting_status);
      CREATE INDEX IF NOT EXISTS idx_jobs_source ON jobs(source_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_company ON jobs(company);
      CREATE INDEX IF NOT EXISTS idx_jobs_canonical_url ON jobs(canonical_url);
      DELETE FROM jobs;
    `);
    const stmt = db.prepare(`
      INSERT INTO jobs (
        job_id, source_id, source_job_id, company, job_title, job_url, canonical_url,
        location, country, work_mode, employment_type, seniority,
        experience_min, experience_max, salary_min, salary_max, salary_currency,
        posted_at, first_seen_at, last_seen_at, last_checked_at,
        posting_status, content_hash, guard_verdict,
        required_skills_json, preferred_skills_json, description
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?
      )
    `);
    db.exec('BEGIN');
    try {
      for (const j of records) {
        stmt.run(
          j.job_id, j.source_id, j.source_job_id ?? null, j.company, j.job_title,
          j.job_url ?? null, j.canonical_url ?? null, j.location ?? null, j.country ?? null,
          j.work_mode ?? null, j.employment_type ?? null, j.seniority ?? null,
          j.experience_min ?? null, j.experience_max ?? null,
          j.salary_min ?? null, j.salary_max ?? null, j.salary_currency ?? null,
          j.posted_at ?? null, j.first_seen_at ?? null, j.last_seen_at ?? null, j.last_checked_at ?? null,
          j.posting_status, j.content_hash ?? null, j.guard_verdict ?? null,
          JSON.stringify(j.required_skills ?? []), JSON.stringify(j.preferred_skills ?? []),
          j.description ?? null,
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { dbPath, indexedCount: records.length };
  } finally {
    db.close();
  }
}

export function querySqliteIndex(dataDir = DEFAULT_JOBS_DATA_DIR, { status = null, sourceId = null, query = null, limit = 50 } = {}) {
  const dbPath = sqliteIndexPath(dataDir);
  if (!existsSync(dbPath)) {
    rebuildSqliteIndex(dataDir);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const clauses = [];
    const params = [];
    if (status) {
      clauses.push('posting_status = ?');
      params.push(status);
    }
    if (sourceId) {
      clauses.push('source_id = ?');
      params.push(sourceId);
    }
    if (query) {
      const like = `%${String(query).toLowerCase()}%`;
      clauses.push('(LOWER(job_title) LIKE ? OR LOWER(company) LIKE ? OR LOWER(COALESCE(description, \'\')) LIKE ? OR LOWER(COALESCE(location, \'\')) LIKE ?)');
      params.push(like, like, like, like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
    params.push(safeLimit);
    return db.prepare(`SELECT job_id, source_id, company, job_title, location, country, work_mode, employment_type, posting_status, posted_at, last_seen_at, job_url FROM jobs ${where} ORDER BY COALESCE(posted_at, last_seen_at) DESC LIMIT ?`).all(...params);
  } finally {
    db.close();
  }
}

export function saveJobsAndIndex(jobs, { dataDir = DEFAULT_JOBS_DATA_DIR, uncertain = null, updateArchive = true } = {}) {
  for (const job of jobs) {
    const v = validateJobRecord(job);
    if (!v.valid) {
      throw new Error(`Refusing to persist invalid job record ${job?.job_id}: ${v.errors.join('; ')}`);
    }
  }
  return withStoreLock(dataDir, (dirs) => {
    const nowIso = new Date().toISOString();
    const payload = {
      schema_version: STORE_SCHEMA_VERSION,
      updated_at: nowIso,
      count: jobs.length,
      jobs,
    };
    const jobsPath = writeAtomicSync(join(dirs.normalized, 'jobs.json'), JSON.stringify(payload, null, 2) + '\n', dirs.root);
    let dedupPath = null;
    if (Array.isArray(uncertain)) {
      dedupPath = writeAtomicSync(
        join(dirs.state, 'dedup-review.json'),
        JSON.stringify({ schema_version: 1, updated_at: nowIso, pairs: uncertain }, null, 2) + '\n',
        dirs.root,
      );
    }
    if (updateArchive) {
      const inactive = jobs.filter((j) => ['expired', 'closed'].includes(j.posting_status));
      if (inactive.length > 0) {
        const prev = loadArchivedJobs(dataDir);
        const byId = new Map(prev.map((j) => [j.job_id, j]));
        for (const item of inactive) byId.set(item.job_id, item);
        writeAtomicSync(
          join(dirs.archive, 'archived-jobs.json'),
          JSON.stringify({ schema_version: 1, updated_at: nowIso, jobs: [...byId.values()] }, null, 2) + '\n',
          dirs.root,
        );
      }
    }
    const sqlite = rebuildSqliteIndex(dataDir, jobs);
    return { jobsPath, dedupPath, ...sqlite };
  });
}

export function writeScanReport(dataDir, report) {
  const dirs = ensureStoreLayout(dataDir);
  const stamp = String(report.finished_at ?? new Date().toISOString()).replace(/[:.]/g, '-');
  const jsonPath = writeAtomicSync(
    join(dirs.reports, `scan-${stamp}.json`),
    JSON.stringify(report, null, 2) + '\n',
    dirs.root,
  );
  const lines = [
    '# Career Agent — Discovery Scan Report',
    '',
    `- **Started:** ${report.started_at}`,
    `- **Finished:** ${report.finished_at}`,
    `- **Dry Run:** ${report.dry_run}`,
    `- **Fetched:** ${report.totals.fetched}`,
    `- **Matched Profile:** ${report.totals.matched}`,
    `- **Added:** ${report.totals.added}`,
    `- **Merged Duplicates:** ${report.totals.merged}`,
    `- **Reposted:** ${report.totals.reposted}`,
    `- **Uncertain Pairs Flagged:** ${report.totals.flagged_uncertain}`,
    '',
    '## Per-Source Outcomes',
    '',
    '| Source | Status | Fetched | Matched | Duration (ms) | Error |',
    '|---|---:|---:|---:|---:|---|',
    ...(report.sources ?? []).map(
      (s) => `| ${s.id} | ${s.ok ? 'ok' : 'error'} | ${s.fetched} | ${s.matched} | ${s.duration_ms} | ${(s.error ?? '').replace(/\|/g, '/')} |`,
    ),
    '',
  ];
  const mdPath = writeAtomicSync(join(dirs.reports, `scan-${stamp}.md`), lines.join('\n'), dirs.root);
  return { jsonPath, mdPath };
}

/**
 * Neutralize spreadsheet formula injection when exporting CSV cells.
 */
function csvCell(val) {
  if (val === null || val === undefined) return '';
  let s = Array.isArray(val) ? val.join('; ') : String(val);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function formatJobsExport(jobs, format = 'json') {
  const fmt = String(format).toLowerCase();
  if (fmt === 'json') return JSON.stringify({ schema_version: STORE_SCHEMA_VERSION, count: jobs.length, jobs }, null, 2) + '\n';
  if (fmt === 'jsonl') return jobs.map((j) => JSON.stringify(j)).join('\n') + (jobs.length ? '\n' : '');
  if (fmt === 'csv') {
    const cols = [
      'job_id', 'source_id', 'company', 'job_title', 'location', 'country',
      'work_mode', 'employment_type', 'seniority', 'experience_min', 'experience_max',
      'salary_min', 'salary_max', 'salary_currency', 'posted_at', 'posting_status',
      'required_skills', 'job_url', 'application_url',
    ];
    return [cols.join(','), ...jobs.map((j) => cols.map((c) => csvCell(j[c])).join(','))].join('\n') + '\n';
  }
  if (fmt === 'md' || fmt === 'markdown') {
    const rows = [
      '| ID | Company | Title | Location | Mode | Status | URL |',
      '|---|---|---|---|---|---|---|',
      ...jobs.map((j) => `| ${j.job_id} | ${(j.company || '').replace(/\|/g, '/')} | ${(j.job_title || '').replace(/\|/g, '/')} | ${(j.location || '').replace(/\|/g, '/')} | ${j.work_mode ?? ''} | ${j.posting_status} | ${j.job_url ?? ''} |`),
    ];
    return rows.join('\n') + '\n';
  }
  throw new Error(`Unsupported export format: ${format} (expected json|jsonl|csv|md)`);
}

export function computeStoreStats(dataDir = DEFAULT_JOBS_DATA_DIR) {
  const jobs = loadJobs(dataDir);
  const uncertain = loadDedupReview(dataDir);
  const byStatus = {};
  const bySource = {};
  for (const j of jobs) {
    byStatus[j.posting_status] = (byStatus[j.posting_status] ?? 0) + 1;
    bySource[j.source_id] = (bySource[j.source_id] ?? 0) + 1;
  }
  let sqliteHealthy = false;
  let sqliteCount = 0;
  const dbPath = sqliteIndexPath(dataDir);
  if (existsSync(dbPath)) {
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      sqliteCount = Number(db.prepare('SELECT COUNT(*) AS n FROM jobs').get()?.n ?? 0);
      db.close();
      sqliteHealthy = sqliteCount === jobs.length;
    } catch {
      sqliteHealthy = false;
    }
  }
  return {
    total_jobs: jobs.length,
    by_status: byStatus,
    by_source: bySource,
    pending_duplicate_pairs: uncertain.filter((u) => u.resolution === 'pending').length,
    sqlite_indexed: sqliteCount,
    sqlite_consistent: sqliteHealthy,
    canonical_file: jobsFilePath(dataDir),
    sqlite_file: dbPath,
  };
}

/**
 * Bounded raw snapshot retention helper.
 */
export function pruneRawSnapshots(dataDir = DEFAULT_JOBS_DATA_DIR, { maxFiles = 5000 } = {}) {
  const rawDir = join(resolve(dataDir), 'raw');
  if (!existsSync(rawDir)) return { removed: 0, remaining: 0 };
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(rawDir);
  files.sort();
  if (files.length <= maxFiles) return { removed: 0, remaining: files.length };
  const excess = files.slice(0, files.length - maxFiles);
  for (const f of excess) {
    rmSync(f, { force: true });
  }
  return { removed: excess.length, remaining: maxFiles };
}
