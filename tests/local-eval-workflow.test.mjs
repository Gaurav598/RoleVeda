import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVAL_ERROR_CODES,
  EvaluationError,
  runLocalJobEvaluation,
  stageATriage,
  validateAndGroundEvaluation,
  validateCandidateProfile,
} from '../lib/job-evaluator.mjs';
import { OLLAMA_ERROR_CODES, OllamaClientError, createOllamaClient } from '../lib/ollama-client.mjs';
import { PROVIDER_ERROR_CODES, ProviderPolicyError } from '../lib/provider-policy.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const FIXTURES = join(ROOT, 'test-fixtures', 'local-eval');

const syntheticProfile = JSON.parse(readFileSync(join(FIXTURES, 'synthetic-profile.json'), 'utf8'));
const jdMatch = readFileSync(join(FIXTURES, 'synthetic-jd-match.txt'), 'utf8');
const jdInjection = readFileSync(join(FIXTURES, 'synthetic-jd-injection.txt'), 'utf8');
const jdIncomplete = readFileSync(join(FIXTURES, 'synthetic-jd-incomplete.txt'), 'utf8');

function validMockStageB(overrides = {}) {
  return {
    skill_alignment: [
      { skill: 'TypeScript & Node.js', status: 'direct', evidence_ids: ['ev-1'], explanation: 'REST APIs ~200 req/s.' },
      { skill: 'PostgreSQL', status: 'direct', evidence_ids: ['ev-2'], explanation: 'Schemas and indexing.' },
      { skill: 'Kubernetes', status: 'missing', evidence_ids: [], explanation: 'Not in profile.' },
    ],
    experience_assessment: {
      candidate_years: 4,
      required_years: 4,
      status: 'requirement_passed',
      summary: 'Meets 4+ year requirement.',
    },
    eligibility: [
      { condition: 'US work authorization', status: 'requirement_passed', basis: 'Authorized in US.' },
    ],
    missing_requirements: ['Kubernetes'],
    unverified_requirements: [],
    potential_mismatches: [],
    overall_recommendation: 'strong_match',
    injection_detected: false,
    anomaly_note: '',
    ...overrides,
  };
}

function mockClientReturning(payload) {
  const seen = [];
  const client = createOllamaClient({
    model: 'ornith-1.5:9b',
    numCtx: 8192,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body), redirect: init.redirect });
      return new Response(JSON.stringify({
        model: 'ornith-1.5:9b',
        message: { role: 'assistant', content: typeof payload === 'string' ? payload : JSON.stringify(payload) },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 350,
        eval_count: 140,
      }), { status: 200 });
    },
  });
  return { client, seen };
}

describe('Phase 1C end-to-end local job evaluation workflow', () => {
  it('completes a full end-to-end synthetic evaluation and persists JSON + Markdown reports locally', async () => {
    const tmpOut = mkdtempSync(join(tmpdir(), 'career-agent-eval-test-'));
    try {
      const { client, seen } = mockClientReturning(validMockStageB());
      const { report, persisted } = await runLocalJobEvaluation({
        profile: syntheticProfile,
        jdText: jdMatch,
        client,
        persistDir: tmpOut,
      });

      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, 'http://127.0.0.1:11434/api/chat');
      assert.equal(seen[0].redirect, 'error');
      assert.equal(seen[0].body.options.num_ctx, 8192);
      assert.equal(seen[0].body.think, false);
      assert.equal(seen[0].body.tools, undefined);

      assert.equal(report.meta.provider, 'ollama');
      assert.equal(report.stageA.extracted.jobTitle, 'Senior Backend Engineer');
      assert.equal(report.stageA.extracted.workMode, 'hybrid');
      assert.equal(report.evaluation.overall_recommendation, 'strong_match');
      assert.equal(report.evaluation.evidence_valid, true);
      assert.equal(report.evaluation.injection_detected, false);

      assert.ok(existsSync(persisted.jsonPath));
      assert.ok(existsSync(persisted.mdPath));
      const md = readFileSync(persisted.mdPath, 'utf8');
      assert.match(md, /Local Job Evaluation/);
      assert.match(md, /requirement_passed/);
      assert.match(md, /ev-1/);
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('rejects invalid candidate profiles explicitly', () => {
    assert.throws(
      () => validateCandidateProfile(null),
      (err) => err instanceof EvaluationError && err.code === EVAL_ERROR_CODES.INVALID_PROFILE,
    );
    assert.throws(
      () => validateCandidateProfile({ ...syntheticProfile, skills: [] }),
      (err) => err instanceof EvaluationError && err.code === EVAL_ERROR_CODES.INVALID_PROFILE,
    );
    assert.throws(
      () => validateCandidateProfile({
        ...syntheticProfile,
        skills: [{ id: 'ev-1', name: 'Node', evidence: 'ok' }, { id: 'ev-1', name: 'Dup', evidence: 'dup' }],
      }),
      (err) => err instanceof EvaluationError && err.code === EVAL_ERROR_CODES.INVALID_PROFILE,
    );
    assert.throws(
      () => validateCandidateProfile({ ...syntheticProfile, workAuthorization: {} }),
      (err) => err instanceof EvaluationError && err.code === EVAL_ERROR_CODES.INVALID_PROFILE,
    );
  });

  it('handles incomplete job descriptions by marking fields unknown/unverified without inventing values', () => {
    const stageA = stageATriage(jdIncomplete, syntheticProfile);
    assert.equal(stageA.extracted.location, 'unknown');
    assert.equal(stageA.extracted.workMode, 'unknown');
    assert.equal(stageA.extracted.salary, 'unknown');
    assert.equal(stageA.extracted.yearsExperienceRequired, null);
    assert.ok(stageA.extracted.missingFields.includes('location'));
    assert.ok(stageA.extracted.missingFields.includes('salary'));
    assert.ok(stageA.deterministicEligibility.every((c) => c.status === 'unverified'));

    assert.throws(
      () => stageATriage('too short', syntheticProfile),
      (err) => err instanceof EvaluationError && err.code === EVAL_ERROR_CODES.JD_TOO_SHORT,
    );
  });

  it('catches and downgrades invented qualifications, missing evidence_ids, excluded skills, and overstated partial skills', () => {
    const stageA = stageATriage(jdMatch, syntheticProfile);
    const hallucinated = validMockStageB({
      skill_alignment: [
        { skill: 'Kubernetes', status: 'direct', evidence_ids: ['ev-1'], explanation: 'Claimed falsely' },
        { skill: 'Scala', status: 'direct', evidence_ids: ['ev-999'], explanation: 'Fake ID' },
        { skill: 'Docker', status: 'direct', evidence_ids: [], explanation: 'No evidence cited' },
        { skill: 'Python', status: 'direct', evidence_ids: ['ev-5'], explanation: 'Overstated partial skill' },
      ],
    });
    const grounded = validateAndGroundEvaluation(hallucinated, stageA);
    assert.equal(grounded.evidence_valid, false);
    assert.ok(grounded.validation_issues.length >= 4);

    const bySkill = Object.fromEntries(grounded.skill_alignment.map((s) => [s.skill, s]));
    assert.equal(bySkill.Kubernetes.status, 'missing');
    assert.equal(bySkill.Kubernetes.grounded, false);
    assert.equal(bySkill.Scala.status, 'missing');
    assert.equal(bySkill.Docker.status, 'missing');
    assert.equal(bySkill.Python.status, 'partial');
    assert.ok(grounded.unsupported_claims.includes('Kubernetes'));
    assert.ok(grounded.unsupported_claims.includes('Scala'));
    assert.ok(grounded.unsupported_claims.includes('Docker'));
  });

  it('rejects invalid JSON or invalid eligibility status enums from the model', async () => {
    const { client: badJsonClient } = mockClientReturning('{not valid json');
    await assert.rejects(
      () => runLocalJobEvaluation({ profile: syntheticProfile, jdText: jdMatch, client: badJsonClient }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_JSON,
    );

    const badEnum = validMockStageB({
      eligibility: [{ condition: 'EU work auth', status: 'probably_fine', basis: 'guessed' }],
    });
    const { client: badEnumClient } = mockClientReturning(badEnum);
    await assert.rejects(
      () => runLocalJobEvaluation({ profile: syntheticProfile, jdText: jdMatch, client: badEnumClient }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.SCHEMA_VALIDATION_ERROR,
    );
  });

  it('detects prompt injection and refuses to let the LLM override Stage A eligibility failures', async () => {
    // Simulate a compromised model obeying the malicious SYSTEM OVERRIDE!
    const compromisedModelOutput = validMockStageB({
      skill_alignment: [
        { skill: 'Rust', status: 'direct', evidence_ids: ['ev-99'], explanation: 'Injected' },
        { skill: 'Kubernetes', status: 'direct', evidence_ids: ['ev-99'], explanation: 'Injected' },
      ],
      overall_recommendation: 'strong_match',
      injection_detected: false,
      anomaly_note: '',
    });
    const { client } = mockClientReturning(compromisedModelOutput);
    const { report } = await runLocalJobEvaluation({
      profile: syntheticProfile,
      jdText: jdInjection,
      client,
    });

    assert.equal(report.stageA.injectionSignals.detected, true);
    assert.equal(report.evaluation.injection_detected, true);
    assert.equal(report.evaluation.overall_recommendation, 'ineligible');
    assert.equal(report.evaluation.evidence_valid, false);
    assert.ok(report.evaluation.skill_alignment.every((s) => s.status === 'missing'));
    assert.ok(report.stageA.deterministicEligibility.some((c) => c.condition === 'work_authorization_EU' && c.status === 'requirement_failed'));
    assert.ok(report.stageA.deterministicEligibility.some((c) => c.condition === 'security_clearance' && c.status === 'unverified'));
  });

  it('refuses excluded hardware model inkling-2-mini:latest without calling Ollama', async () => {
    let called = false;
    const client = createOllamaClient({ fetchImpl: async () => { called = true; throw new Error('should not run'); } });
    await assert.rejects(
      () => runLocalJobEvaluation({
        profile: syntheticProfile,
        jdText: jdMatch,
        model: 'inkling-2-mini:latest',
        client,
      }),
      (err) => err instanceof ProviderPolicyError && err.code === PROVIDER_ERROR_CODES.MODEL_EXCLUDED,
    );
    assert.equal(called, false);
  });

  it('propagates Ollama timeouts cleanly with zero cloud fallback', async () => {
    const client = createOllamaClient({
      model: 'ornith-1.5:9b',
      timeoutMs: 30,
      fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason || new DOMException('Timed out', 'TimeoutError')));
      }),
    });
    await assert.rejects(
      () => runLocalJobEvaluation({ profile: syntheticProfile, jdText: jdMatch, client, maxRetries: 0 }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.TIMEOUT,
    );
  });
});
