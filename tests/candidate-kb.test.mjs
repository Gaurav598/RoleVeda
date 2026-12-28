import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CandidateKbError,
  addFact,
  backupKnowledgeBase,
  checkCompleteness,
  createEmptyKnowledgeBase,
  exportProfile,
  loadKnowledgeBase,
  migrateV1ToV2,
  restoreKnowledgeBaseBackup,
  reviewFact,
  saveKnowledgeBase,
  semanticSearchFacts,
  toEvaluatorProfile,
  validateKnowledgeBase,
} from '../lib/candidate-kb.mjs';
import {
  IngestionError,
  chunkSegments,
  extractFactsWithOllama,
  ingestDocumentIntoKb,
  validateSourcePath,
} from '../lib/profile-ingestion.mjs';
import { OLLAMA_ERROR_CODES, OllamaClientError, createOllamaClient } from '../lib/ollama-client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const FIXTURES = join(ROOT, 'test-fixtures', 'local-eval');

/**
 * Build a minimal, valid, single-page PDF containing selectable ASCII text.
 * Pure JS, zero external tools.
 */
function buildMinimalPdf(lineText) {
  const escaped = lineText.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream\nendobj\n`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += o;
  }
  const xrefPos = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'career-agent-kb-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('Candidate Knowledge Base — Schema, Verification, Migration & Persistence', () => {
  it('validates clean empty schema and rejects sensitive keys (government IDs, passwords, tokens)', () => {
    const kb = createEmptyKnowledgeBase();
    assert.deepEqual(validateKnowledgeBase(kb), []);

    for (const badKey of ['ssn', 'aadhaar', 'password', 'apiKey']) {
      const bad = createEmptyKnowledgeBase();
      bad.personal[badKey] = 'never-store';
      const errs = validateKnowledgeBase(bad);
      assert.ok(errs.some((e) => e.includes('forbidden')), `Expected sensitive field rejection for ${badKey}`);
    }
  });

  it('tracks provenance, enforces pending->verified->rejected transitions, records history, and excludes rejected from export', () => {
    const kb = createEmptyKnowledgeBase();
    const { fact } = addFact(kb, {
      category: 'skill',
      field_key: 'skill.typescript',
      value: 'TypeScript',
      source_document: 'synthetic-resume.md',
      source_location: 'line 18',
      supporting_excerpt: 'TypeScript, Node.js, PostgreSQL',
      confidence: 0.99,
      origin: 'ai_extracted',
      verification_status: 'verified', // MUST be ignored because origin is ai_extracted!
    });

    assert.equal(fact.verification_status, 'pending_review');
    assert.equal(exportProfile(kb).facts.length, 0); // verified-only by default

    reviewFact(kb, fact.fact_id, { status: 'verified', value: 'TypeScript (ES2024)', note: 'Confirmed by user' });
    assert.equal(fact.history.length, 2);
    assert.equal(kb.skills.length, 1);
    assert.equal(exportProfile(kb).facts.length, 1);

    const evalProj = toEvaluatorProfile(kb, { yearsExperience: 4, excludedSkills: ['Kubernetes'] });
    assert.equal(evalProj.skills.length, 1);
    assert.equal(evalProj.skills[0].name, 'TypeScript (ES2024)');

    reviewFact(kb, fact.fact_id, { status: 'rejected', note: 'Outdated claim' });
    assert.equal(kb.skills.length, 0);
    assert.equal(exportProfile(kb, { includePending: true }).facts.length, 0); // rejected NEVER exported!
  });

  it('detects contradictory singular facts across documents and creates review warnings', async () => {
    await withTempDir(async () => {
      const kb = createEmptyKnowledgeBase();
      await ingestDocumentIntoKb(kb, join(FIXTURES, 'synthetic-resume.md'));
      const second = await ingestDocumentIntoKb(kb, join(FIXTURES, 'synthetic-resume-conflict.txt'));

      assert.ok(second.contradictions.length >= 1);
      assert.ok(kb.warnings.some((w) => w.kind === 'contradiction' && w.field_key === 'education.cgpa'));
      const comp = checkCompleteness(kb);
      assert.ok(comp.open_warnings >= 1);
    });
  });

  it('writes atomically, backs up with SHA-256 checksum, detects tampering, and restores cleanly', async () => {
    await withTempDir(async (dir) => {
      const kb = createEmptyKnowledgeBase();
      addFact(kb, {
        category: 'personal',
        field_key: 'personal.fullName',
        value: 'Alex Morgan',
        source_document: 'manual',
        source_location: 'cli',
        supporting_excerpt: 'Alex Morgan',
        origin: 'user_manual',
        verification_status: 'verified',
      });
      const saved = saveKnowledgeBase(kb, dir);
      assert.ok(existsSync(saved));
      assert.equal(readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0);

      const { backupPath, checksumPath } = backupKnowledgeBase(dir);
      assert.ok(existsSync(backupPath));
      assert.ok(existsSync(checksumPath));

      // Tamper backup -> restore MUST fail with checksum mismatch!
      writeFileSync(backupPath, readFileSync(backupPath, 'utf8').replace('Alex Morgan', 'Mallory Eve'), 'utf8');
      assert.throws(
        () => restoreKnowledgeBaseBackup(backupPath, dir),
        (err) => err instanceof CandidateKbError && err.code === 'KB_BACKUP_CHECKSUM_MISMATCH',
      );

      // Fresh valid backup -> modify live KB -> restore succeeds!
      const fresh = backupKnowledgeBase(dir);
      const modified = loadKnowledgeBase(dir);
      modified.personal.fullName = 'Changed';
      saveKnowledgeBase(modified, dir);
      restoreKnowledgeBaseBackup(fresh.backupPath, dir);
      const restored = loadKnowledgeBase(dir);
      assert.equal(restored.facts[0].value, 'Alex Morgan');
    });
  });

  it('migrates v1 career-profile.yml shape into v2 Knowledge Base preserving review status', () => {
    const v1 = {
      schema_version: 1,
      candidate: { name: 'Alex Morgan', email: 'alex@example.com' },
      skills: [
        { id: 's1', text: 'PostgreSQL', review_status: 'verified', evidence: { source: 'cv.md', line: 10, quote: 'PostgreSQL indexing' } },
        { id: 's2', text: 'Docker', review_status: 'needs_review', evidence: { source: 'cv.md', line: 11, quote: 'Docker builds' } },
      ],
      certifications: [],
      experiences: [],
      projects: [],
      education: [],
    };
    const v2 = migrateV1ToV2(v1);
    assert.equal(v2.schema_version, 2);
    assert.deepEqual(validateKnowledgeBase(v2), []);
    assert.ok(v2.facts.some((f) => f.value === 'PostgreSQL' && f.verification_status === 'verified'));
    assert.ok(v2.facts.some((f) => f.value === 'Docker' && f.verification_status === 'pending_review'));
  });
});

describe('Document Ingestion, Security Guards, AI Grounding & Semantic Retrieval', () => {
  it('ingests Markdown, JSON, YAML, and detects duplicate SHA-256 imports without deleting sources', async () => {
    const kb = createEmptyKnowledgeBase();
    const mdPath = join(FIXTURES, 'synthetic-resume.md');
    const first = await ingestDocumentIntoKb(kb, mdPath);
    assert.equal(first.skipped, false);
    assert.ok(first.addedFacts >= 5);
    assert.equal(existsSync(mdPath), true);

    const dup = await ingestDocumentIntoKb(kb, mdPath);
    assert.equal(dup.skipped, true);

    const jsonRes = await ingestDocumentIntoKb(kb, join(FIXTURES, 'synthetic-profile.json'));
    assert.ok(jsonRes.addedFacts >= 4);

    const yamlRes = await ingestDocumentIntoKb(kb, join(ROOT, 'config', 'profile.example.yml'));
    assert.ok(yamlRes.addedFacts >= 3);
  });

  it('extracts selectable text from a PDF with page-level provenance using pure-JS pdfjs-dist', async () => {
    await withTempDir(async (dir) => {
      const pdfPath = join(dir, 'synthetic-cv.pdf');
      writeFileSync(pdfPath, buildMinimalPdf('Alex Morgan - Email: alex.morgan@example.com - CGPA: 3.9/4.0'));
      const kb = createEmptyKnowledgeBase();
      const res = await ingestDocumentIntoKb(kb, pdfPath);
      assert.equal(res.pageCount, 1);
      assert.ok(res.addedFacts >= 1);
      assert.ok(kb.facts.every((f) => f.source_location.startsWith('page 1')));
      assert.ok(kb.facts.some((f) => f.field_key === 'education.cgpa' && f.value === '3.9/4.0'));
    });
  });

  it('rejects path traversal, symlinks, oversized files, and unsupported extensions (.docx/.exe)', async () => {
    await withTempDir(async (dir) => {
      const txtPath = join(dir, 'ok.txt');
      writeFileSync(txtPath, 'hello world');

      assert.throws(
        () => validateSourcePath('../secret.txt', { allowedRoot: dir }),
        (err) => err instanceof IngestionError && err.code === 'INGEST_PATH_TRAVERSAL',
      );

      const bigPath = join(dir, 'big.txt');
      writeFileSync(bigPath, 'a'.repeat(200));
      assert.throws(
        () => validateSourcePath(bigPath, { maxBytes: 50 }),
        (err) => err instanceof IngestionError && err.code === 'INGEST_FILE_TOO_LARGE',
      );

      const docxPath = join(dir, 'resume.docx');
      writeFileSync(docxPath, 'fake docx');
      assert.throws(
        () => validateSourcePath(docxPath),
        (err) => err instanceof IngestionError && err.code === 'INGEST_UNSUPPORTED_TYPE',
      );

      const linkPath = join(dir, 'link.txt');
      try {
        symlinkSync(txtPath, linkPath);
        assert.throws(
          () => validateSourcePath(linkPath),
          (err) => err instanceof IngestionError && err.code === 'INGEST_SYMLINK_REFUSED',
        );
      } catch (err) {
        // Windows without Developer Mode / admin may disallow creating symlinks.
        if (err.code !== 'EPERM') throw err;
      }
    });
  });

  it('chunks large documents cleanly within bounded size limits', () => {
    const segs = Array.from({ length: 10 }, (_, i) => ({ location: `page ${i + 1}`, text: 'A'.repeat(1200) }));
    const chunks = chunkSegments(segs, { maxChunkChars: 3000 });
    assert.ok(chunks.length >= 4);
    assert.ok(chunks.every((c) => c.text.length <= 3000));
  });

  it('drops AI-hallucinated facts whose excerpts are absent from the source chunk and rejects invalid AI JSON', async () => {
    const chunks = [{ location: 'line 1 - 5', text: 'Built TypeScript APIs handling 200 req/s at Northstar Logistics.' }];
    const hallucinatingClient = createOllamaClient({
      model: 'ornith-1.5:9b',
      fetchImpl: async () => new Response(JSON.stringify({
        message: {
          content: JSON.stringify({
            facts: [
              { category: 'skill', field_key: 'skill.ts', value: 'TypeScript', supporting_excerpt: 'Built TypeScript APIs', confidence: 0.9 },
              { category: 'skill', field_key: 'skill.k8s', value: 'Kubernetes Expert', supporting_excerpt: 'Led Kubernetes cluster migration', confidence: 0.99 },
            ],
          }),
        },
        done: true,
        done_reason: 'stop',
      }), { status: 200 }),
    });
    const res = await extractFactsWithOllama(chunks, 'resume.md', { client: hallucinatingClient });
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].value, 'TypeScript');
    assert.equal(res.accepted[0].verification_status, 'pending_review');
    assert.equal(res.rejectedHallucinations.length, 1);
    assert.equal(res.rejectedHallucinations[0].value, 'Kubernetes Expert');

    const badJsonClient = createOllamaClient({
      model: 'ornith-1.5:9b',
      fetchImpl: async () => new Response(JSON.stringify({
        message: { content: '{not json' },
        done: true,
        done_reason: 'stop',
      }), { status: 200 }),
    });
    await assert.rejects(
      () => extractFactsWithOllama(chunks, 'resume.md', { client: badJsonClient }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_JSON,
    );
  });

  it('ranks verified facts semantically using mocked nomic-embed-text embeddings', async () => {
    const kb = createEmptyKnowledgeBase();
    addFact(kb, { category: 'skill', field_key: 'skill.pg', value: 'PostgreSQL indexing', source_document: 'cv.md', source_location: 'line 1', supporting_excerpt: 'PostgreSQL', origin: 'user_manual', verification_status: 'verified' });
    addFact(kb, { category: 'skill', field_key: 'skill.bake', value: 'Sourdough baking', source_document: 'cv.md', source_location: 'line 2', supporting_excerpt: 'Baking', origin: 'user_manual', verification_status: 'verified' });

    const embedClient = createOllamaClient({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        const vecs = inputs.map((t) => (String(t).toLowerCase().includes('postgres') ? [1, 0, 0] : [0, 1, 0]));
        return new Response(JSON.stringify({ model: body.model, embeddings: vecs, prompt_eval_count: 10 }), { status: 200 });
      },
    });
    const hits = await semanticSearchFacts(kb, 'database postgres query', { client: embedClient, topK: 2 });
    assert.equal(hits[0].value, 'PostgreSQL indexing');
    assert.equal(hits[0].score, 1);
  });

  it('keeps private knowledge base, imported documents, and .env ignored by .gitignore', () => {
    const ignoredPaths = [
      'data/knowledge-base/profile.json',
      'data/knowledge-base/backups/profile-backup.json',
      'documents/cv/my-real-resume.pdf',
      '.env',
      '.career-ops.env',
    ];
    for (const rel of ignoredPaths) {
      let ignored = false;
      try {
        execFileSync('git', ['check-ignore', '-q', rel], { cwd: ROOT });
        ignored = true;
      } catch {
        ignored = false;
      }
      assert.equal(ignored, true, `Expected "${rel}" to be ignored by .gitignore`);
    }
  });
});
