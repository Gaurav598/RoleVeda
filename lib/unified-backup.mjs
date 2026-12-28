// @ts-check
/**
 * lib/unified-backup.mjs — Complete RoleVeda Local Backup & Recovery.
 *
 * Covers canonical local domains under `data/`:
 *   knowledge-base/, jobs/, documents/, applications/, dashboard/
 *
 * Strict exclusions:
 *   - `browser-profile/` (never backs up browser session tokens/cookies!)
 *   - `tmp-imports/`, `cache/`, `node_modules/`, `.git/`
 *   - `.env`, `.env.*`, `.career-ops.env`, `.capture-token`
 *   - `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.lock`, `*.tmp`, `*.part`, `*.sqlite-wal`, `*.sqlite-shm`
 *   - Symlinks / junctions (refused on both backup and restore)
 *
 * Guarantees:
 *   - Every archived file records its SHA-256 digest in `manifest.json`.
 *   - Restore verifies EVERY checksum and path-containment rule BEFORE writing a single file.
 *   - Restore refuses writing outside `targetDataRoot` or into source directories.
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isMainModule } from './is-main-module.mjs';

export const BACKUP_DOMAINS = Object.freeze([
  'knowledge-base',
  'jobs',
  'documents',
  'applications',
  'dashboard',
]);

const FORBIDDEN_BACKUP_EXT_RE = /\.(?:pem|key|pfx|p12|lock|tmp|part|tick|sqlite-wal|sqlite-shm)$/i;
const FORBIDDEN_BACKUP_SEGMENTS = new Set(['browser-profile', 'tmp-imports', 'cache', 'node_modules', '.git', 'backups']);
const FORBIDDEN_CODE_TOP_DIRS = new Set(['lib', 'scripts', 'providers', 'dashboard-ui', 'web', 'tests', 'docs', 'config']);

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function isExcludedFromUnifiedBackup(relPosix) {
  const lower = String(relPosix ?? '').replaceAll('\\', '/').toLowerCase();
  const segs = lower.split('/').filter(Boolean);
  if (segs.length === 0) return true;
  if (segs.some((s) => FORBIDDEN_BACKUP_SEGMENTS.has(s))) return true;
  const base = segs[segs.length - 1];
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env') || base === '.capture-token' || base === '.ds_store') return true;
  if (FORBIDDEN_BACKUP_EXT_RE.test(base)) return true;
  return false;
}

function walkDomain(dirPath, dataRoot, out = []) {
  if (!existsSync(dirPath)) return out;
  for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, ent.name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue; // never follow symlinks/junctions
    const rel = relative(dataRoot, full).split(sep).join('/');
    if (isExcludedFromUnifiedBackup(rel)) continue;
    if (st.isDirectory()) walkDomain(full, dataRoot, out);
    else if (st.isFile()) out.push({ rel, full, bytes: st.size });
  }
  return out;
}

function isSafeRelativePath(rel) {
  const norm = String(rel ?? '').replaceAll('\\', '/');
  if (!norm || norm.startsWith('/') || /^[a-zA-Z]:/.test(norm) || norm.includes('\0')) return false;
  const segs = norm.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return false;
  if (FORBIDDEN_CODE_TOP_DIRS.has(segs[0].toLowerCase())) return false;
  if (!BACKUP_DOMAINS.includes(segs[0].toLowerCase())) return false;
  if (isExcludedFromUnifiedBackup(norm)) return false;
  return true;
}

function copyAtomic(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  copyFileSync(src, tmp);
  for (let i = 0; i < 4; i++) {
    try { renameSync(tmp, dest); return; } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break;
    }
  }
  try { unlinkSync(tmp); } catch {}
  copyFileSync(src, dest);
}

/**
 * Create a SHA-256 verified unified backup snapshot.
 */
export function createUnifiedBackup({
  dataRoot = 'data',
  backupParentDir = join('data', 'backups'),
  label = 'manual',
} = {}) {
  const absData = resolve(dataRoot);
  const absParent = resolve(backupParentDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeLabel = String(label || 'manual').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 32);
  const backupDir = join(absParent, `roleveda-backup-${stamp}-${safeLabel}`);
  const payloadDir = join(backupDir, 'files');
  mkdirSync(payloadDir, { recursive: true });

  const entries = [];
  for (const domain of BACKUP_DOMAINS) {
    const files = walkDomain(join(absData, domain), absData);
    for (const f of files) {
      const dest = join(payloadDir, f.rel);
      copyAtomic(f.full, dest);
      entries.push({
        path: f.rel,
        bytes: f.bytes,
        sha256: sha256File(dest),
      });
    }
  }

  const manifest = {
    schema_version: 1,
    app: 'RoleVeda',
    app_version: '1.0.0',
    created_at: new Date().toISOString(),
    domains: [...BACKUP_DOMAINS],
    excluded_policy: 'browser-profile, tmp-imports, .env*, .capture-token, *.pem/*.key, transient locks & symlinks excluded',
    file_count: entries.length,
    total_bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    files: entries,
  };
  const manifestRaw = JSON.stringify(manifest, null, 2) + '\n';
  const manifestSha = createHash('sha256').update(manifestRaw, 'utf8').digest('hex');
  writeFileSync(join(backupDir, 'manifest.json'), manifestRaw, 'utf8');
  writeFileSync(join(backupDir, 'manifest.json.sha256'), `${manifestSha}\n`, 'utf8');

  return { backup_dir: backupDir, manifest_sha256: manifestSha, file_count: entries.length, total_bytes: manifest.total_bytes };
}

/**
 * Verify every checksum and safety constraint inside a backup directory.
 */
export function verifyUnifiedBackup(backupDir) {
  const absBackup = resolve(backupDir);
  const manifestPath = join(absBackup, 'manifest.json');
  const sidecarPath = join(absBackup, 'manifest.json.sha256');
  const payloadDir = join(absBackup, 'files');
  if (!existsSync(manifestPath)) throw new Error('Backup manifest.json missing.');
  const manifestRaw = readFileSync(manifestPath, 'utf8');
  if (existsSync(sidecarPath)) {
    const expected = readFileSync(sidecarPath, 'utf8').trim();
    const actual = createHash('sha256').update(manifestRaw, 'utf8').digest('hex');
    if (expected !== actual) throw new Error('Backup manifest.json checksum mismatch (tampered or corrupt).');
  }
  const manifest = JSON.parse(manifestRaw);
  const errors = [];
  for (const item of manifest.files ?? []) {
    if (!isSafeRelativePath(item.path)) {
      errors.push(`Unsafe backup path refused: ${item.path}`);
      continue;
    }
    const src = resolve(payloadDir, item.path);
    if (!src.startsWith(resolve(payloadDir) + sep)) {
      errors.push(`Backup path escapes payload directory: ${item.path}`);
      continue;
    }
    if (!existsSync(src) || lstatSync(src).isSymbolicLink()) {
      errors.push(`Missing or symlinked backup entry: ${item.path}`);
      continue;
    }
    const digest = sha256File(src);
    if (digest !== item.sha256) {
      errors.push(`Checksum mismatch for ${item.path}`);
    }
  }
  return { valid: errors.length === 0, errors, file_count: (manifest.files ?? []).length, manifest };
}

/**
 * Restore a verified backup into `targetDataRoot`.
 * Validates ALL checksums & paths BEFORE writing a single destination file.
 */
export function restoreUnifiedBackup({ backupDir, targetDataRoot }) {
  const check = verifyUnifiedBackup(backupDir);
  if (!check.valid) {
    throw new Error(`Backup verification failed — nothing restored: ${check.errors.join('; ')}`);
  }
  const absTarget = resolve(targetDataRoot);
  const payloadDir = join(resolve(backupDir), 'files');
  mkdirSync(absTarget, { recursive: true });
  if (lstatSync(absTarget).isSymbolicLink()) {
    throw new Error('Restore target directory must not be a symlink.');
  }

  let restored = 0;
  for (const item of check.manifest.files ?? []) {
    const dest = resolve(absTarget, item.path);
    if (!dest.startsWith(absTarget + sep)) {
      throw new Error(`Refusing restore write outside target root: ${item.path}`);
    }
    if (existsSync(dest) && lstatSync(dest).isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink during restore: ${item.path}`);
    }
    copyAtomic(join(payloadDir, item.path), dest);
    restored += 1;
  }
  return { restored_files: restored, target_data_root: absTarget };
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (cmd === 'create') {
    const res = createUnifiedBackup({});
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'verify' && args[1]) {
    const res = verifyUnifiedBackup(args[1]);
    console.log(JSON.stringify({ valid: res.valid, file_count: res.file_count, errors: res.errors }, null, 2));
    if (!res.valid) process.exit(1);
  } else if (cmd === 'restore' && args[1] && args[2]) {
    const res = restoreUnifiedBackup({ backupDir: args[1], targetDataRoot: args[2] });
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log('Usage:\n  node lib/unified-backup.mjs create\n  node lib/unified-backup.mjs verify <backup-dir>\n  node lib/unified-backup.mjs restore <backup-dir> <target-data-root>');
    process.exit(cmd ? 1 : 0);
  }
}
