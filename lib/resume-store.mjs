// @ts-check
/**
 * lib/resume-store.mjs — Local-first versioned storage for Master Resume,
 * Resume Variants, Generated Documents, Application Packages, History & Backups.
 *
 * Layout (all under `data/documents/`, already ignored by `.gitignore` line 314):
 *   master/master-resume.json
 *   variants/<variant-id>.json
 *   generated/<doc-id>/...
 *   packages/<package-id>/...
 *   history/<doc-id>/v<N>.json
 *   reports/
 *   backups/
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { sha256Hex } from './candidate-kb.mjs';

export const DEFAULT_DOCUMENTS_DIR = join('data', 'documents');
export const DEFAULT_STUDIO_CONFIG_PATH = 'config/resume-studio.json';

function safeId(id, label = 'id') {
  const s = String(id ?? '').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!s || s === '.' || s === '..') throw new Error(`Invalid ${label}: "${id}"`);
  return s.slice(0, 96);
}

export function assertInsideDocuments(targetPath, rootDir = DEFAULT_DOCUMENTS_DIR) {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) {
    throw new Error(`Unsafe document path escapes root (${absRoot}): ${absTarget}`);
  }
  if (existsSync(absTarget) && lstatSync(absTarget).isSymbolicLink()) {
    throw new Error(`Refusing to touch symlink: ${absTarget}`);
  }
  return absTarget;
}

export function writeDocAtomic(filePath, content, rootDir = DEFAULT_DOCUMENTS_DIR) {
  const target = assertInsideDocuments(filePath, rootDir);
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

export function ensureDocumentsLayout(docsDir = DEFAULT_DOCUMENTS_DIR) {
  const root = resolve(docsDir);
  const dirs = {
    root,
    master: join(root, 'master'),
    variants: join(root, 'variants'),
    generated: join(root, 'generated'),
    packages: join(root, 'packages'),
    history: join(root, 'history'),
    reports: join(root, 'reports'),
    backups: join(root, 'backups'),
  };
  for (const d of Object.values(dirs)) {
    mkdirSync(d, { recursive: true });
    if (lstatSync(d).isSymbolicLink()) throw new Error(`Documents directory must not be a symlink: ${d}`);
  }
  return dirs;
}

export function loadStudioConfig(configPath = DEFAULT_STUDIO_CONFIG_PATH) {
  const abs = resolve(configPath);
  if (!existsSync(abs)) throw new Error(`Resume Studio config not found: ${abs}`);
  return JSON.parse(readFileSync(abs, 'utf8'));
}

// ---------------------------------------------------------------------------
// Master Resume (immutable snapshots derived from verified KB facts)
// ---------------------------------------------------------------------------
export function saveMasterResumeSnapshot(master, docsDir = DEFAULT_DOCUMENTS_DIR) {
  const dirs = ensureDocumentsLayout(docsDir);
  const file = join(dirs.master, 'master-resume.json');
  writeDocAtomic(file, JSON.stringify(master, null, 2) + '\n', dirs.root);
  return file;
}

export function loadMasterResume(docsDir = DEFAULT_DOCUMENTS_DIR) {
  const file = join(resolve(docsDir), 'master', 'master-resume.json');
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// Resume Variants
// ---------------------------------------------------------------------------
export function seedDefaultVariants(docsDir = DEFAULT_DOCUMENTS_DIR, config = loadStudioConfig()) {
  const dirs = ensureDocumentsLayout(docsDir);
  const created = [];
  for (const preset of config.default_variants ?? []) {
    const file = join(dirs.variants, `${safeId(preset.variant_id, 'variant_id')}.json`);
    if (!existsSync(file)) {
      writeDocAtomic(file, JSON.stringify({ ...preset, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }, null, 2) + '\n', dirs.root);
      created.push(preset.variant_id);
    }
  }
  return created;
}

export function listVariants(docsDir = DEFAULT_DOCUMENTS_DIR, config = loadStudioConfig()) {
  seedDefaultVariants(docsDir, config);
  const dir = join(resolve(docsDir), 'variants');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
}

export function loadVariant(variantId, docsDir = DEFAULT_DOCUMENTS_DIR, config = loadStudioConfig()) {
  seedDefaultVariants(docsDir, config);
  const file = join(resolve(docsDir), 'variants', `${safeId(variantId, 'variant_id')}.json`);
  if (!existsSync(file)) throw new Error(`Resume variant not found: "${variantId}"`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function saveVariant(variant, docsDir = DEFAULT_DOCUMENTS_DIR) {
  const dirs = ensureDocumentsLayout(docsDir);
  const id = safeId(variant.variant_id, 'variant_id');
  const file = join(dirs.variants, `${id}.json`);
  const existing = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const next = {
    ...variant,
    variant_id: id,
    version: existing ? (Number(existing.version ?? 1) + 1) : 1,
    created_at: existing?.created_at ?? new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  writeDocAtomic(file, JSON.stringify(next, null, 2) + '\n', dirs.root);
  return next;
}

export function cloneVariant(sourceId, newId, overrides = {}, docsDir = DEFAULT_DOCUMENTS_DIR, config = loadStudioConfig()) {
  const src = loadVariant(sourceId, docsDir, config);
  const targetId = safeId(newId, 'new variant_id');
  const targetFile = join(resolve(docsDir), 'variants', `${targetId}.json`);
  if (existsSync(targetFile)) throw new Error(`Variant already exists: "${targetId}"`);
  return saveVariant({ ...src, ...overrides, variant_id: targetId, cloned_from: sourceId }, docsDir);
}

// ---------------------------------------------------------------------------
// Generated Documents & Immutable Version History
// ---------------------------------------------------------------------------
export function nextDocumentVersion(docId, docsDir = DEFAULT_DOCUMENTS_DIR) {
  const histDir = join(resolve(docsDir), 'history', safeId(docId, 'doc_id'));
  if (!existsSync(histDir)) return 1;
  const nums = readdirSync(histDir)
    .map((f) => f.match(/^v(\d+)\.json$/)?.[1])
    .filter(Boolean)
    .map(Number);
  return nums.length ? Math.max(...nums) + 1 : 1;
}

export function saveGeneratedBundle(docId, bundle, docsDir = DEFAULT_DOCUMENTS_DIR) {
  const dirs = ensureDocumentsLayout(docsDir);
  const id = safeId(docId, 'doc_id');
  const docDir = join(dirs.generated, id);
  mkdirSync(docDir, { recursive: true });
  const version = nextDocumentVersion(id, docsDir);

  const written = {};
  for (const [filename, content] of Object.entries(bundle.files ?? {})) {
    const target = join(docDir, filename);
    if (Buffer.isBuffer(content)) {
      assertInsideDocuments(target, dirs.root);
      writeFileSync(target, content);
    } else {
      writeDocAtomic(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n', dirs.root);
    }
    written[filename] = target;
  }

  // Save immutable version snapshot (JSON metadata + document payload — never overwrites older versions)
  const histFile = join(dirs.history, id, `v${version}.json`);
  writeDocAtomic(histFile, JSON.stringify({
    doc_id: id,
    version,
    saved_at: new Date().toISOString(),
    kind: bundle.kind || 'resume',
    metadata: bundle.metadata ?? {},
    document: bundle.document ?? null,
    verification: bundle.verification ?? null,
  }, null, 2) + '\n', dirs.root);

  return { doc_id: id, version, doc_dir: docDir, history_file: histFile, files: written };
}

export function loadGeneratedDocument(docId, kind = 'resume', docsDir = DEFAULT_DOCUMENTS_DIR) {
  const id = safeId(docId, 'doc_id');
  const docDir = join(resolve(docsDir), 'generated', id);
  const jsonFile = join(docDir, kind === 'cover-letter' ? 'cover-letter.json' : 'resume.json');
  const htmlFile = join(docDir, kind === 'cover-letter' ? 'cover-letter.html' : 'resume.html');
  const pdfFile = join(docDir, kind === 'cover-letter' ? 'cover-letter.pdf' : 'resume.pdf');
  if (!existsSync(jsonFile)) throw new Error(`Document "${id}" (${kind}) not found at ${jsonFile}`);
  return {
    doc_id: id,
    doc_dir: docDir,
    document: JSON.parse(readFileSync(jsonFile, 'utf8')),
    html: existsSync(htmlFile) ? readFileSync(htmlFile, 'utf8') : null,
    pdf_path: existsSync(pdfFile) ? pdfFile : null,
    qa_report: existsSync(join(docDir, 'qa-report.json')) ? JSON.parse(readFileSync(join(docDir, 'qa-report.json'), 'utf8')) : null,
    ats_report: existsSync(join(docDir, 'ats-report.json')) ? JSON.parse(readFileSync(join(docDir, 'ats-report.json'), 'utf8')) : null,
    diff_report: existsSync(join(docDir, 'diff-report.json')) ? JSON.parse(readFileSync(join(docDir, 'diff-report.json'), 'utf8')) : null,
    evidence_manifest: existsSync(join(docDir, 'evidence-manifest.json')) ? JSON.parse(readFileSync(join(docDir, 'evidence-manifest.json'), 'utf8')) : null,
  };
}

export function listHistory(docId = null, docsDir = DEFAULT_DOCUMENTS_DIR) {
  const histRoot = join(resolve(docsDir), 'history');
  if (!existsSync(histRoot)) return [];
  const docDirs = docId ? [safeId(docId, 'doc_id')] : readdirSync(histRoot).sort();
  const entries = [];
  for (const d of docDirs) {
    const full = join(histRoot, d);
    if (!existsSync(full)) continue;
    for (const f of readdirSync(full).filter((x) => /^v\d+\.json$/.test(x)).sort()) {
      const snap = JSON.parse(readFileSync(join(full, f), 'utf8'));
      entries.push({
        doc_id: snap.doc_id,
        version: snap.version,
        ref: `${snap.doc_id}@v${snap.version}`,
        kind: snap.kind,
        saved_at: snap.saved_at,
        status: snap.verification?.status ?? snap.document?.status ?? 'unknown',
      });
    }
  }
  return entries;
}

export function restoreDocumentVersion(docRef, docsDir = DEFAULT_DOCUMENTS_DIR) {
  const match = String(docRef ?? '').match(/^([a-zA-Z0-9._-]+)@v(\d+)$/);
  if (!match) throw new Error(`Invalid version ref "${docRef}" (expected <doc-id>@v<N>)`);
  const [, rawId, verStr] = match;
  const id = safeId(rawId, 'doc_id');
  const snapFile = join(resolve(docsDir), 'history', id, `v${verStr}.json`);
  if (!existsSync(snapFile)) throw new Error(`Snapshot not found: ${docRef}`);
  const snap = JSON.parse(readFileSync(snapFile, 'utf8'));
  const kind = snap.kind || 'resume';
  const targetName = kind === 'cover-letter' ? 'cover-letter.json' : 'resume.json';
  const saved = saveGeneratedBundle(id, {
    kind,
    document: { ...snap.document, restored_from: docRef },
    metadata: { ...snap.metadata, restored_from: docRef },
    verification: snap.verification,
    files: { [targetName]: { ...snap.document, restored_from: docRef } },
  }, docsDir);
  return { restored_from: docRef, new_version: saved.version, doc_id: id, history_file: saved.history_file };
}

// ---------------------------------------------------------------------------
// Application Document Packages
// ---------------------------------------------------------------------------
export function saveApplicationPackage(packageId, manifest, files, docsDir = DEFAULT_DOCUMENTS_DIR) {
  const dirs = ensureDocumentsLayout(docsDir);
  const id = safeId(packageId, 'package_id');
  const pkgDir = join(dirs.packages, id);
  mkdirSync(pkgDir, { recursive: true });
  for (const [name, content] of Object.entries(files ?? {})) {
    const target = join(pkgDir, name);
    if (Buffer.isBuffer(content)) {
      assertInsideDocuments(target, dirs.root);
      writeFileSync(target, content);
    } else {
      writeDocAtomic(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n', dirs.root);
    }
  }
  const manifestPath = writeDocAtomic(join(pkgDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', dirs.root);
  return { package_id: id, package_dir: pkgDir, manifest_path: manifestPath };
}

export function loadApplicationPackage(packageId, docsDir = DEFAULT_DOCUMENTS_DIR) {
  const id = safeId(packageId, 'package_id');
  const pkgDir = join(resolve(docsDir), 'packages', id);
  const manifestPath = join(pkgDir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`Application package not found: ${id}`);
  return {
    package_id: id,
    package_dir: pkgDir,
    manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
    files: readdirSync(pkgDir).sort(),
  };
}

// ---------------------------------------------------------------------------
// SHA-256 Verified Backup & Recovery of Variants + History Metadata
// ---------------------------------------------------------------------------
export function backupDocumentsState(docsDir = DEFAULT_DOCUMENTS_DIR) {
  const dirs = ensureDocumentsLayout(docsDir);
  const master = loadMasterResume(docsDir);
  const variants = readdirSync(dirs.variants)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dirs.variants, f), 'utf8')));
  const historyRefs = listHistory(null, docsDir);
  const payload = JSON.stringify({
    schema_version: 1,
    created_at: new Date().toISOString(),
    master,
    variants,
    history_refs: historyRefs,
  }, null, 2) + '\n';
  const checksum = sha256Hex(payload);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = join(dirs.backups, `documents-backup-${stamp}.json`);
  writeDocAtomic(backupPath, payload, dirs.root);
  writeDocAtomic(`${backupPath}.sha256`, `${checksum}\n`, dirs.root);
  return { backup_path: backupPath, sha256: checksum };
}

export function restoreDocumentsBackup(backupPath, docsDir = DEFAULT_DOCUMENTS_DIR) {
  const abs = resolve(backupPath);
  if (!existsSync(abs)) throw new Error(`Backup not found: ${abs}`);
  const payload = readFileSync(abs, 'utf8');
  const sidecar = `${abs}.sha256`;
  if (existsSync(sidecar)) {
    const expected = readFileSync(sidecar, 'utf8').trim();
    const actual = sha256Hex(payload);
    if (expected !== actual) {
      throw new Error(`Documents backup checksum mismatch (expected ${expected}, got ${actual})`);
    }
  }
  const parsed = JSON.parse(payload);
  if (parsed.master) saveMasterResumeSnapshot(parsed.master, docsDir);
  for (const v of Array.isArray(parsed.variants) ? parsed.variants : []) {
    saveVariant(v, docsDir);
  }
  return { restored_master: Boolean(parsed.master), restored_variants: (parsed.variants ?? []).length };
}
