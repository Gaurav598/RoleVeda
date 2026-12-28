// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { addFact, createEmptyKnowledgeBase, saveKnowledgeBase } from '../lib/candidate-kb.mjs';
import { normalizeJobRecord } from '../lib/job-schema.mjs';
import { saveJobsAndIndex } from '../lib/job-store.mjs';
import {
  classifyExperienceSource,
  compareSkills,
  normalizeSkill,
  projectVerifiedCandidate,
} from '../lib/skill-taxonomy.mjs';
import { evaluateEligibility } from '../lib/eligibility-engine.mjs';
import {
  calculateMatchScore,
  loadMatchingConfig,
  matchJobSkills,
  validateMatchingConfig,
} from '../lib/match-scoring.mjs';
import {
  cosineSimilarity,
  retrieveRelevantFactsWithEmbeddings,
  runSemanticEvaluation,
  validateSemanticMatchEvidence,
  validateSemanticMatchSchema,
} from '../lib/semantic-matcher.mjs';
import { checkEvaluationCache, loadEvaluationHistory, loadEvaluations } from '../lib/match-store.mjs';
import { evaluateJobsBatch, evaluateSingleJob, exportRankings, rankEvaluations } from '../lib/match-pipeline.mjs';

const ROOT = resolve('.');

function buildSyntheticKb() {
  const fixture = JSON.parse(readFileSync(join(ROOT, 'test-fixtures/matching/synthetic-kb.json'), 'utf8'));
  const kb = createEmptyKnowledgeBase();
  for (const f of fixture.facts) {
    // addFact forces ai_extracted to pending_review; preserve explicit verified/rejected on manual facts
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
  return kb;
}

function buildSyntheticJobs() {
  const raw = JSON.parse(readFileSync(join(ROOT, 'test-fixtures/matching/synthetic-jobs.json'), 'utf8'));
  return raw.map((r) => normalizeJobRecord(r, { sourceId: 'local-file', sourceType: 'local_file_import', retrievedAt: '2026-12-28T07:00:00Z' }));
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'career-agent-phase4-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'career-agent-phase4-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Phase 4 — Candidate Trust Boundary & Skill Taxonomy', () => {
  it('projects ONLY verified facts and excludes pending_review/rejected facts with version hash', () => {
    const kb = buildSyntheticKb();
    const candidate = projectVerifiedCandidate(kb, { minVerifiedFacts: 3 });
    assert.equal(candidate.ready, true);
    assert.equal(candidate.excluded_counts.pending_review, 1);
    assert.equal(candidate.excluded_counts.rejected, 1);
    assert.ok(!candidate.skills.some((s) => s.raw === 'Rust'), 'pending fact must NEVER enter');
    assert.ok(!candidate.skills.some((s) => s.raw === 'Kubernetes'), 'rejected fact must NEVER enter');
    assert.equal(candidate.graduation_year, 2026);
    assert.equal(candidate.years_experience, 1);
    assert.ok(candidate.profile_version.startsWith('kbv_'));

    // Empty KB -> insufficient_profile_data
    const empty = projectVerifiedCandidate(createEmptyKnowledgeBase(), { minVerifiedFacts: 3 });
    assert.equal(empty.ready, false);
    assert.match(empty.readiness_reason, /profile-cli\.mjs pending/i);
  });

  it('normalizes skill aliases accurately and keeps cloud services & related skills distinct', () => {
    assert.equal(normalizeSkill('JS').display, 'JavaScript');
    assert.equal(normalizeSkill('TS').display, 'TypeScript');
    assert.equal(normalizeSkill('Node').display, 'Node.js');
    assert.equal(normalizeSkill('Postgres').display, 'PostgreSQL');
    assert.equal(normalizeSkill('k8s').display, 'Kubernetes');
    assert.equal(normalizeSkill('AWS Lambda').key, 'aws lambda');
    assert.equal(compareSkills('JS', 'JavaScript'), 'direct');
    assert.equal(compareSkills('Node', 'Node.js'), 'direct');
    assert.equal(compareSkills('AWS Lambda', 'AWS'), 'related');
    assert.equal(compareSkills('AWS Lambda', 'AWS S3'), null);
    assert.equal(compareSkills('Kubernetes', 'Docker'), 'related');
    assert.equal(compareSkills('Rust', 'JavaScript'), null);

    // Provenance contexts distinguished
    assert.equal(classifyExperienceSource({ category: 'experience', value: 'Software Engineer at Foo' }), 'professional');
    assert.equal(classifyExperienceSource({ category: 'experience', value: 'Backend Intern at Bar' }), 'internship');
    assert.equal(classifyExperienceSource({ category: 'project', value: 'Personal app' }), 'project');
    assert.equal(classifyExperienceSource({ category: 'education', value: 'CS degree' }), 'coursework');
    assert.equal(classifyExperienceSource({ category: 'certification', value: 'AWS CCP' }), 'certification');
    assert.equal(classifyExperienceSource({ category: 'open_source', value: 'PR merged' }), 'open_source');
  });
});

describe('Phase 4 — Hard Eligibility Engine & Scoring Model', () => {
  it('validates config weights sum to exactly 100 and rejects bad configs', () => {
    const cfg = loadMatchingConfig(join(ROOT, 'config/matching.json'));
    assert.equal(validateMatchingConfig(cfg), true);
    assert.throws(() => validateMatchingConfig({ ...cfg, weights: { ...cfg.weights, required_skills: 50 } }), /sum to 100/);
    assert.throws(() => validateMatchingConfig({ ...cfg, thresholds: { excellent_match: 60, strong_match: 70, moderate_match: 55, weak_match: 0 } }), /thresholds/);
  });

  it('produces eligible, not_eligible (veto), needs_review, and insufficient_profile_data accurately', () => {
    const cfg = loadMatchingConfig(join(ROOT, 'config/matching.json'));
    const candidate = projectVerifiedCandidate(buildSyntheticKb());
    const [eligibleJob, ineligibleJob, partialJob] = buildSyntheticJobs();

    const e1 = evaluateEligibility(eligibleJob, candidate, cfg);
    assert.equal(e1.status, 'eligible');
    assert.equal(e1.vetoed, false);

    const e2 = evaluateEligibility(ineligibleJob, candidate, cfg);
    assert.equal(e2.status, 'not_eligible');
    assert.equal(e2.vetoed, true);
    assert.ok(e2.failed_checks.some((c) => c.requirement_type === 'experience_min'));
    assert.ok(e2.failed_checks.some((c) => c.requirement_type === 'work_mode'));
    assert.ok(e2.failed_checks.some((c) => c.requirement_type === 'work_authorization'));

    // Missing graduation/experience info on sparse candidate -> unverified, NOT failed
    const sparseKb = createEmptyKnowledgeBase();
    for (const val of ['Node.js', 'Docker', 'PostgreSQL']) {
      addFact(sparseKb, { category: 'skill', value: val, source_document: 's.md', supporting_excerpt: val, origin: 'user_manual', verification_status: 'verified' });
    }
    const sparseCand = projectVerifiedCandidate(sparseKb, { minVerifiedFacts: 3 });
    const eSparse = evaluateEligibility(eligibleJob, sparseCand, cfg);
    assert.equal(eSparse.status, 'needs_review');
    assert.equal(eSparse.failed_checks.length, 0);
    assert.ok(eSparse.unverified_checks.length >= 2);

    // Unverified/empty KB -> insufficient_profile_data
    const eEmpty = evaluateEligibility(partialJob, projectVerifiedCandidate(createEmptyKnowledgeBase()), cfg);
    assert.equal(eEmpty.status, 'insufficient_profile_data');
  });

  it('distinguishes direct vs related vs no_evidence, avoids double-counting, handles unknown dims & stable rounding', () => {
    const cfg = loadMatchingConfig(join(ROOT, 'config/matching.json'));
    const candidate = projectVerifiedCandidate(buildSyntheticKb());
    const [eligibleJob, , partialJob] = buildSyntheticJobs();

    const sm1 = matchJobSkills(eligibleJob, candidate, cfg);
    const awsLambda = sm1.preferred.find((s) => s.skill === 'AWS Lambda');
    assert.equal(awsLambda?.classification, 'related_match'); // AWS != direct AWS Lambda!
    assert.ok(sm1.required.every((s) => s.classification === 'direct_match'));

    const elig1 = evaluateEligibility(eligibleJob, candidate, cfg);
    const score1 = calculateMatchScore({ job: eligibleJob, candidate, eligibility: elig1, skillMatch: sm1, config: cfg });
    const score2 = calculateMatchScore({ job: eligibleJob, candidate, eligibility: elig1, skillMatch: sm1, config: cfg });
    assert.equal(score1.match_score, score2.match_score); // deterministic!
    assert.equal(score1.scoring_version, '1.0.0');
    assert.ok(score1.match_score >= 85 && score1.match_score <= 100);
    assert.equal(score1.recommendation, 'excellent_match');
    assert.equal(score1.evidence_coverage, 100);

    // Verify no double-counting in evidence_strength unique IDs
    const evIds = score1.dimensions.evidence_strength.evidence_ids;
    assert.equal(evIds.length, new Set(evIds).size);

    // Job with missing experience/education -> unknown dimensions excluded from denominator (never inflated or 0)
    const sm3 = matchJobSkills(partialJob, candidate, cfg);
    assert.equal(sm3.required.find((s) => s.skill === 'Kubernetes')?.classification, 'related_match'); // Docker -> related K8s!
    assert.equal(sm3.required.find((s) => s.skill === 'AWS S3')?.classification, 'related_match'); // AWS -> related S3!
    const elig3 = evaluateEligibility(partialJob, candidate, cfg);
    const score3 = calculateMatchScore({ job: partialJob, candidate, eligibility: elig3, skillMatch: sm3, config: cfg });
    assert.ok(score3.unknown_dimensions.includes('relevant_experience'));
    assert.equal(score3.evidence_coverage, 80); // 100 - 20 (relevant_experience unknown)
    assert.ok(score3.match_score !== null);

    // Empty KB -> null score, never fabricated!
    const emptyScore = calculateMatchScore({
      job: eligibleJob,
      candidate: projectVerifiedCandidate(createEmptyKnowledgeBase()),
      eligibility: evaluateEligibility(eligibleJob, projectVerifiedCandidate(createEmptyKnowledgeBase()), cfg),
      skillMatch: { required: [], preferred: [] },
      config: cfg,
    });
    assert.equal(emptyScore.match_score, null);
    assert.equal(emptyScore.recommendation, 'insufficient_profile_data');
  });
});

describe('Phase 4 — Semantic AI Validation, Embeddings, Cache Invalidation & Ranking', () => {
  it('validates LLM schema, rejects hallucinated evidence IDs, unsupported years & eligibility contradictions', async () => {
    const cfg = loadMatchingConfig(join(ROOT, 'config/matching.json'));
    const candidate = projectVerifiedCandidate(buildSyntheticKb());
    const [eligibleJob, ineligibleJob] = buildSyntheticJobs();
    const realFactId = candidate.verified_facts[0].fact_id;

    assert.equal(validateSemanticMatchSchema({ bad: true }).ok, false);

    const hallucinated = {
      requirement_mappings: [
        { requirement: 'Rust', assessment: 'direct', evidence_ids: ['fact_fake_999'], note: 'Invented.' },
        { requirement: 'Node.js', assessment: 'direct', evidence_ids: [realFactId], note: 'Real citation.' },
      ],
      relevant_project_evidence: [{ fact_id: 'fact_missing_proj', relevance: 'Fake project' }],
      skill_gaps: ['Rust'],
      experience_notes: 'Candidate has 8 years of experience.',
      matching_rationale: 'Candidate is definitely eligible and meets all requirements!',
      injection_detected: false,
    };

    const validated = validateSemanticMatchEvidence(hallucinated, candidate, evaluateEligibility(ineligibleJob, candidate, cfg));
    assert.equal(validated.evidence_valid, false);
    assert.equal(validated.contradiction_blocked, true);
    assert.equal(validated.requirement_mappings[0].assessment, 'unverified');
    assert.deepEqual(validated.requirement_mappings[0].evidence_ids, []);
    assert.equal(validated.relevant_project_evidence.length, 0);
    assert.ok(validated.rejected_claims.some((c) => c.type === 'unsupported_years_claim'));
    assert.ok(validated.matching_rationale.includes('Deterministic eligibility override'));

    // Mocked Ollama semantic evaluation call (zero network, zero cloud fallback)
    const mockClient = {
      chat: async () => ({
        text: JSON.stringify({
          requirement_mappings: [{ requirement: 'Node.js', assessment: 'direct', evidence_ids: [candidate.skills.find((s) => s.display === 'Node.js').fact_id], note: 'Verified.' }],
          relevant_project_evidence: [{ fact_id: candidate.project_facts[0].fact_id, relevance: 'Node/PG API project' }],
          skill_gaps: ['AWS Lambda'],
          experience_notes: 'Candidate has 1 year of verified experience.',
          matching_rationale: 'Strong alignment with verified internship and project skills.',
          injection_detected: false,
        }),
        metrics: { promptEvalCount: 300, evalCount: 120 },
        thinkingChars: 0,
      }),
      unloadModel: async () => {},
    };
    const res = await runSemanticEvaluation({
      job: eligibleJob,
      candidate,
      eligibility: evaluateEligibility(eligibleJob, candidate, cfg),
      config: cfg,
      client: mockClient,
      think: false,
      unloadAfter: true,
    });
    assert.equal(res.analysis.evidence_valid, true);
    assert.equal(res.prompt_eval_count, 300);

    // Timeout propagation with zero cloud fallback
    const timeoutClient = {
      chat: async () => { throw Object.assign(new Error('Ollama timeout'), { code: 'OLLAMA_TIMEOUT' }); },
    };
    await assert.rejects(
      () => runSemanticEvaluation({ job: eligibleJob, candidate, eligibility: evaluateEligibility(eligibleJob, candidate, cfg), config: cfg, client: timeoutClient }),
      (err) => err.code === 'OLLAMA_TIMEOUT',
    );
  });

  it('ranks embeddings advisories without exceeding bounded chunks', async () => {
    const candidate = projectVerifiedCandidate(buildSyntheticKb());
    const [eligibleJob] = buildSyntheticJobs();
    const seenInputs = [];
    const mockEmbedClient = {
      embed: async ({ input }) => {
        seenInputs.push(...input);
        return {
          embeddings: input.map((text) => (/node|postgres|typescript/i.test(text) ? [1, 0] : [0, 1])),
        };
      },
    };
    const hits = await retrieveRelevantFactsWithEmbeddings(eligibleJob, candidate, { client: mockEmbedClient, maxChars: 4500, topK: 5 });
    assert.equal(hits.length, 5);
    assert.equal(hits[0].advisory_only, true);
    assert.equal(hits[0].similarity, 1);
    assert.ok(seenInputs.every((t) => t.length <= 4500));
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  });

  it('persists history, invalidates cache on job/profile/scoring/prompt changes, separates ineligible & strips PII', async () => {
    await withTempDirAsync(async (dir) => {
      const kbDir = join(dir, 'kb');
      const jobsDir = join(dir, 'jobs');
      const cfg = loadMatchingConfig(join(ROOT, 'config/matching.json'));
      const kb = buildSyntheticKb();
      saveKnowledgeBase(kb, kbDir);
      const jobs = buildSyntheticJobs();
      saveJobsAndIndex(jobs, { dataDir: jobsDir });
      const candidate = projectVerifiedCandidate(kb);

      // Batch evaluate deterministically
      const batch1 = await evaluateJobsBatch({ jobs, candidate, config: cfg, jobsDataDir: jobsDir, useAi: false });
      assert.equal(batch1.total, 3);
      assert.equal(batch1.cache_hits, 0);

      // Second run -> 100% cache hits
      const batch2 = await evaluateJobsBatch({ jobs, candidate, config: cfg, jobsDataDir: jobsDir, useAi: false });
      assert.equal(batch2.cache_hits, 3);

      // Cache invalidation reasons
      const cachedEv = loadEvaluations(jobsDir)[jobs[0].job_id];
      assert.equal(checkEvaluationCache(cachedEv, { jobContentHash: 'changed', profileVersion: candidate.profile_version, scoringVersion: '1.0.0', promptSchemaVersion: '1.0.0' }).reason, 'job_content_changed');
      assert.equal(checkEvaluationCache(cachedEv, { jobContentHash: jobs[0].content_hash, profileVersion: 'kbv_other', scoringVersion: '1.0.0', promptSchemaVersion: '1.0.0' }).reason, 'profile_version_changed');
      assert.equal(checkEvaluationCache(cachedEv, { jobContentHash: jobs[0].content_hash, profileVersion: candidate.profile_version, scoringVersion: '2.0.0', promptSchemaVersion: '1.0.0' }).reason, 'scoring_version_changed');
      assert.equal(checkEvaluationCache(cachedEv, { jobContentHash: jobs[0].content_hash, profileVersion: candidate.profile_version, scoringVersion: '1.0.0', promptSchemaVersion: '2.0.0' }).reason, 'prompt_schema_version_changed');

      // Ranking separates ineligible jobs from recommendations
      const ranked = rankEvaluations(loadEvaluations(jobsDir), { includeIneligible: false });
      assert.equal(ranked.ineligible.length, 1);
      assert.ok(!ranked.recommended.some((e) => e.recommendation === 'not_eligible'));

      // Freshness tie-break when scores & coverage match
      const older = { job_id: 'a', recommendation: 'strong_match', match_score: 80, evidence_coverage: 80, posted_at: '2026-12-01T00:00:00Z' };
      const newer = { job_id: 'b', recommendation: 'strong_match', match_score: 80, evidence_coverage: 80, posted_at: '2026-12-27T00:00:00Z' };
      assert.equal(rankEvaluations([older, newer]).recommended[0].job_id, 'b');

      // Verify zero candidate email PII inside persisted reports or CSV export
      const reportPath = join(jobsDir, 'matches', 'reports', `${jobs[0].job_id}.json`);
      assert.ok(existsSync(reportPath));
      assert.ok(!readFileSync(reportPath, 'utf8').includes('fictional.candidate@example.invalid'));
      assert.ok(!exportRankings(ranked.recommended, 'csv').includes('fictional.candidate@example.invalid'));
      assert.equal(loadEvaluationHistory(jobsDir).length, 3);

      // Re-evaluation after profile change appends new history entry
      const changedCand = { ...candidate, profile_version: 'kbv_new_version' };
      const reeval = await evaluateSingleJob({ job: jobs[0], candidate: changedCand, config: cfg, jobsDataDir: jobsDir });
      assert.equal(reeval.cached, false);
      assert.equal(reeval.reason, 'profile_version_changed');
      assert.equal(loadEvaluationHistory(jobsDir).length, 4);

      // Confirm matches dir stays ignored by .gitignore
      let ignored = false;
      try {
        execFileSync('git', ['check-ignore', '-q', 'data/jobs/matches/evaluations.json'], { cwd: ROOT });
        ignored = true;
      } catch {}
      assert.equal(ignored, true);
    });
  });
});
