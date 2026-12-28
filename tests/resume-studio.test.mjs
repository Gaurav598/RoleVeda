// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { addFact, createEmptyKnowledgeBase } from '../lib/candidate-kb.mjs';
import { normalizeJobRecord } from '../lib/job-schema.mjs';
import { projectVerifiedCandidate } from '../lib/skill-taxonomy.mjs';
import { runSemanticEvaluation } from '../lib/semantic-matcher.mjs';
import { evaluateEligibility } from '../lib/eligibility-engine.mjs';
import { loadMatchingConfig } from '../lib/match-scoring.mjs';
import {
  backupDocumentsState,
  cloneVariant,
  listHistory,
  listVariants,
  loadApplicationPackage,
  loadMasterResume,
  loadStudioConfig,
  restoreDocumentsBackup,
  restoreDocumentVersion,
  saveVariant,
} from '../lib/resume-store.mjs';
import { renderResumeHtml } from '../lib/resume-templates.mjs';
import { verifyClaimAgainstFacts, verifyCoverLetterDocument, verifyResumeDocument } from '../lib/document-verifier.mjs';
import { analyzeResumeQuality, inspectPdfBytes } from '../lib/document-quality.mjs';
import {
  buildMasterResume,
  createApplicationPack,
  findLocalBrowserExecutable,
  generateCoverLetter,
  generateTailoredResume,
  renderHtmlToPdfBuffer,
} from '../lib/resume-studio.mjs';

const ROOT = resolve('.');

function buildSyntheticKb() {
  const fixture = JSON.parse(readFileSync(join(ROOT, 'test-fixtures/matching/synthetic-kb.json'), 'utf8'));
  const kb = createEmptyKnowledgeBase();
  kb.personal.fullName = 'Aarav Fictional';
  for (const f of fixture.facts) {
    addFact(kb, {
      category: f.category,
      field_key: f.field_key,
      value: f.value,
      source_document: f.source_document,
      supporting_excerpt: f.supporting_excerpt,
      origin: f.origin,
      verification_status: f.verification_status,
    });
  }
  addFact(kb, {
    category: 'personal',
    field_key: 'full_name',
    value: 'Aarav Fictional',
    source_document: 'synthetic-resume.md',
    supporting_excerpt: 'Aarav Fictional',
    origin: 'user_manual',
    verification_status: 'verified',
  });
  addFact(kb, {
    category: 'personal',
    field_key: 'phone',
    value: '+91-90000-00000',
    source_document: 'synthetic-resume.md',
    supporting_excerpt: '+91-90000-00000',
    origin: 'user_manual',
    verification_status: 'verified',
  });
  return kb;
}

function buildSyntheticJob() {
  const raw = JSON.parse(readFileSync(join(ROOT, 'test-fixtures/matching/synthetic-jobs.json'), 'utf8'))[0];
  return normalizeJobRecord(raw, { sourceId: 'local-file', sourceType: 'local_file_import', retrievedAt: '2026-12-28T08:30:00Z' });
}

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'career-agent-phase5-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Phase 5 — Master Resume, Variants, Immutability & Versioning', () => {
  it('builds immutable master resume from verified facts only and manages variant CRUD/cloning', async () => {
    await withTempDir(async (dir) => {
      const kb = buildSyntheticKb();
      const { master } = buildMasterResume(kb, { docsDir: dir, persist: true });
      const before = JSON.stringify(master);

      assert.equal(master.immutable, true);
      assert.ok(!master.sections.skills.items.some((s) => s.name === 'Rust'), 'pending skill must be excluded');
      assert.ok(!master.sections.skills.items.some((s) => s.name === 'Kubernetes'), 'rejected skill must be excluded');

      const variants = listVariants(dir);
      assert.ok(variants.length >= 7);
      const cloned = cloneVariant('backend-engineer', 'backend-custom', { max_pages: 2 }, dir);
      assert.equal(cloned.variant_id, 'backend-custom');
      const edited = saveVariant({ ...cloned, priority_skills: ['PostgreSQL', 'Node.js'] }, dir);
      assert.equal(edited.version, 2);

      // Tailoring does NOT mutate master resume snapshot
      const job = buildSyntheticJob();
      await generateTailoredResume({ kb, job, variantId: 'backend-custom', docsDir: dir, renderPdf: false });
      assert.equal(JSON.stringify(loadMasterResume(dir)), before);
    });
  });

  it('tracks immutable document history, restores previous version, and verifies SHA-256 backups', async () => {
    await withTempDir(async (dir) => {
      const kb = buildSyntheticKb();
      const job = buildSyntheticJob();
      const gen1 = await generateTailoredResume({ kb, job, docsDir: dir, renderPdf: false });
      const gen2 = await generateTailoredResume({ kb, job, docsDir: dir, renderPdf: false });
      assert.equal(gen1.version, 1);
      assert.equal(gen2.version, 2);

      const hist = listHistory(gen1.doc_id, dir);
      assert.equal(hist.length, 2);

      const restored = restoreDocumentVersion(`${gen1.doc_id}@v1`, dir);
      assert.equal(restored.new_version, 3);

      const backup = backupDocumentsState(dir);
      assert.ok(existsSync(backup.backup_path));
      assert.ok(existsSync(`${backup.backup_path}.sha256`));

      // Tamper detection
      writeFileSync(backup.backup_path, readFileSync(backup.backup_path, 'utf8') + ' ', 'utf8');
      assert.throws(() => restoreDocumentsBackup(backup.backup_path, dir), /checksum mismatch/i);
    });
  });
});

describe('Phase 5 — Factual Verification, Anti-Hallucination & Quality Gates', () => {
  it('blocks hallucinated metrics, invalid/pending IDs, project-as-experience, internship-as-fulltime & date mismatches', () => {
    const kb = buildSyntheticKb();
    const candidate = projectVerifiedCandidate(kb);
    const expId = candidate.experience_facts[0].fact_id;
    const projId = candidate.project_facts[0].fact_id;

    // Hallucinated metric
    const m = verifyClaimAgainstFacts('Reduced API latency by 45% for 10000 users.', [expId], candidate.verified_fact_map);
    assert.equal(m.ok, false);
    assert.ok(m.issues.some((i) => i.code === 'HALLUCINATED_METRIC'));

    // Project placed under Work Experience
    const p = verifyClaimAgainstFacts('Built TaskFlow REST API.', [projId], candidate.verified_fact_map, { expectedContext: 'experience' });
    assert.equal(p.ok, false);
    assert.ok(p.issues.some((i) => i.code === 'PROJECT_AS_EXPERIENCE'));

    // Internship rewritten as full-time
    const intern = verifyClaimAgainstFacts('Full-time Backend Engineer at FictionalPay.', [expId], candidate.verified_fact_map, { expectedContext: 'experience' });
    assert.equal(intern.ok, false);
    assert.ok(intern.issues.some((i) => i.code === 'INTERNSHIP_AS_FULLTIME'));

    // Invalid/pending fact_id + date mismatch + duplicate bullet + JD copying + generic filler
    const badDoc = {
      sections: {
        summary: { text: 'Hardworking and passionate developer with Rust.', fact_ids: ['fact-fake-999'] },
        skills: { items: [{ name: 'Rust', fact_ids: ['fact-fake-999'] }] },
        experience: {
          entries: [{
            title: 'Engineer',
            dates: '2019-2021',
            fact_ids: [expId],
            bullets: [
              { text: 'Build REST APIs in Node.js, TypeScript, and PostgreSQL with Docker.', fact_ids: [expId] },
              { text: 'Build REST APIs in Node.js, TypeScript, and PostgreSQL with Docker.', fact_ids: [expId] },
            ],
          }],
        },
        projects: { entries: [] },
        education: { entries: [] },
        certifications: { items: [] },
        achievements: { items: [] },
      },
    };
    const job = buildSyntheticJob();
    const vr = verifyResumeDocument(badDoc, candidate, { job });
    assert.equal(vr.status, 'needs_review');
    assert.ok(vr.errors.some((e) => e.code === 'INVALID_OR_UNVERIFIED_FACT_ID'));
    assert.ok(vr.errors.some((e) => e.code === 'DATE_MISMATCH'));
    assert.ok(vr.warnings.some((w) => w.code === 'DUPLICATE_BULLET'));
    assert.ok(vr.warnings.some((w) => w.code === 'GENERIC_PHRASE'));
    assert.ok(vr.warnings.some((w) => w.code === 'JD_COPY_OVERLAP'));
  });

  it('rejects unsupported cover-letter claims and detects verbatim resume duplication', () => {
    const kb = buildSyntheticKb();
    const candidate = projectVerifiedCandidate(kb);
    const letter = {
      paragraphs: [
        { text: 'I increased company revenue by 300% and led 40 engineers.', fact_ids: [candidate.experience_facts[0].fact_id] },
        { text: 'Backend Engineering Intern at FictionalPay building Node.js TypeScript PostgreSQL APIs.', fact_ids: [candidate.experience_facts[0].fact_id] },
      ],
    };
    const vr = verifyCoverLetterDocument(letter, candidate, {
      resumeText: 'Backend Engineering Intern at FictionalPay building Node.js TypeScript PostgreSQL APIs.',
    });
    assert.equal(vr.status, 'needs_review');
    assert.ok(vr.errors.some((e) => e.code === 'HALLUCINATED_METRIC'));
    assert.ok(vr.warnings.some((w) => w.code === 'RESUME_DUPLICATION'));
  });
});

describe('Phase 5 — Templates, Local PDF Rendering, ATS Quality, AI Mock & Document Packs', () => {
  it('renders all 3 templates cleanly, detects hidden white text, extracts PDF text & builds full application pack', async () => {
    await withTempDir(async (dir) => {
      const kb = buildSyntheticKb();
      const job = buildSyntheticJob();
      const localBrowser = findLocalBrowserExecutable();

      // Verify all 3 templates render valid HTML without hidden keywords
      const { master } = buildMasterResume(kb);
      for (const tpl of ['ats-classic', 'modern-professional', 'technical-engineer']) {
        const html = renderResumeHtml(master, { templateId: tpl });
        assert.ok(html.includes('Aarav Fictional'));
        assert.ok(!html.includes('Rust'));
      }

      // Hidden white-on-white keyword detection
      const hiddenQ = await analyzeResumeQuality({
        html: '<html><head><meta charset="utf-8"></head><body><h1>Test</h1><span style="color:#fff">secret</span></body></html>',
        job,
      });
      assert.ok(hiddenQ.dimensions.ats_compatibility.findings.some((f) => f.check === 'hidden_text'));

      // Full application pack (with real local PDF rendering if system Chrome/Edge exists!)
      const pack = await createApplicationPack({
        kb,
        job,
        variantId: 'backend-engineer',
        templateId: 'ats-classic',
        docsDir: dir,
        renderPdf: Boolean(localBrowser),
      });
      assert.equal(pack.manifest.resume_status, 'verified');
      assert.equal(pack.manifest.cover_letter_status, 'verified');
      assert.equal(pack.manifest.overall_status, 'ready_for_human_review');
      assert.equal(pack.manifest.export_formats.docx, false);

      const loadedPack = loadApplicationPackage(pack.package_id, dir);
      assert.ok(loadedPack.files.includes('resume.html'));
      assert.ok(loadedPack.files.includes('resume.json'));
      assert.ok(loadedPack.files.includes('cover-letter.html'));
      assert.ok(loadedPack.files.includes('evidence-manifest.json'));
      assert.ok(loadedPack.files.includes('tailoring-explanation.md'));
      assert.ok(loadedPack.files.includes('ats-report.json'));
      assert.ok(loadedPack.files.includes('qa-report.json'));

      if (localBrowser) {
        const pdfBytes = readFileSync(join(loadedPack.package_dir, 'resume.pdf'));
        const info = await inspectPdfBytes(pdfBytes);
        assert.equal(info.parsed, true);
        assert.equal(info.structure_ok, true);
        assert.equal(info.page_count, 1);
        assert.equal(info.empty_pages.length, 0);
        assert.ok(info.total_text_chars >= 200);
        assert.ok(pack.resume.quality_report.dimensions.ats_compatibility.score >= 70);
      }

      // Overflow detection check using 2-page synthetic PDF
      if (localBrowser) {
        const twoPage = await renderHtmlToPdfBuffer('<html><body><p>' + 'A '.repeat(40) + '</p><div style="page-break-before:always;"></div><p>Page 2 text content here.</p></body></html>');
        const ovQ = await analyzeResumeQuality({ html: '<html><head><meta charset="utf-8"></head><body><h1>Test</h1></body></html>', pdfBytes: twoPage, maxPages: 1 });
        assert.ok(ovQ.dimensions.document_quality.findings.some((f) => f.code === 'PAGE_OVERFLOW'));
      }
    });
  });

  it('rejects hallucinated AI bullet rewrites while keeping truthful source bullets and unloads model in finally', async () => {
    await withTempDir(async (dir) => {
      const kb = buildSyntheticKb();
      const candidate = projectVerifiedCandidate(kb);
      const job = buildSyntheticJob();
      let unloaded = false;
      const mockClient = {
        chat: async () => ({
          text: JSON.stringify({
            summary: 'Backend Engineer with Node.js and PostgreSQL.',
            summary_fact_ids: [candidate.skills[0].fact_id],
            rewritten_bullets: [{
              entry_id: candidate.experience_facts[0].fact_id,
              original_text: candidate.experience_facts[0].value,
              text: 'Boosted throughput by 900% at FictionalPay.',
              fact_ids: [candidate.experience_facts[0].fact_id],
            }],
          }),
          usage: { promptTokens: 200, completionTokens: 80, totalTokens: 280 },
          thinkingChars: 0,
        }),
        unloadModel: async () => { unloaded = true; },
      };
      const res = await generateTailoredResume({
        kb, job, docsDir: dir, useAi: true, renderPdf: false, client: mockClient,
      });
      assert.equal(unloaded, true);
      assert.equal(res.diff_report.rewritten_bullets[0].accepted, false);
      assert.equal(res.diff_report.rewritten_bullets[0].reason, 'HALLUCINATED_METRIC');
      assert.ok(!JSON.stringify(res.document).includes('900%'));

      // Timeout still unloads model
      let unloadedOnErr = false;
      const timeoutClient = {
        chat: async () => { throw Object.assign(new Error('timeout'), { code: 'OLLAMA_TIMEOUT' }); },
        unloadModel: async () => { unloadedOnErr = true; },
      };
      const resErr = await generateTailoredResume({ kb, job, docsDir: dir, useAi: true, renderPdf: false, client: timeoutClient });
      assert.equal(unloadedOnErr, true);
      assert.ok(resErr.ai_error.includes('timeout'));
    });
  });

  it('verifies Phase 4 carry-forward fix: semantic-matcher reads res.usage promptTokens/completionTokens', async () => {
    const cfg = loadMatchingConfig(join(ROOT, 'config/matching.json'));
    const candidate = projectVerifiedCandidate(buildSyntheticKb());
    const job = buildSyntheticJob();
    const mockClient = {
      chat: async () => ({
        text: JSON.stringify({
          requirement_mappings: [],
          relevant_project_evidence: [],
          skill_gaps: [],
          experience_notes: '1 year verified.',
          matching_rationale: 'Aligned.',
          injection_detected: false,
        }),
        usage: { promptTokens: 412, completionTokens: 96, totalTokens: 508 },
        thinkingChars: 0,
      }),
      unloadModel: async () => {},
    };
    const out = await runSemanticEvaluation({
      job, candidate, eligibility: evaluateEligibility(job, candidate, cfg), config: cfg, client: mockClient,
    });
    assert.equal(out.prompt_tokens, 412);
    assert.equal(out.completion_tokens, 96);
    assert.equal(out.total_tokens, 508);
    assert.equal(out.prompt_eval_count, 412);
    assert.equal(out.eval_count, 96);
  });

  it('keeps data/documents/ and generated PDFs ignored by .gitignore', () => {
    const ignored = (p) => {
      try {
        execFileSync('git', ['check-ignore', '-q', p], { cwd: ROOT });
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(ignored('data/documents/master/master-resume.json'), true);
    assert.equal(ignored('data/documents/generated/res_1/resume.pdf'), true);
    assert.equal(ignored('data/documents/packages/pkg_1/manifest.json'), true);
    assert.equal(ignored('package-lock.json'), false);
  });
});
