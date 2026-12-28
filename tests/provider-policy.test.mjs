import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROVIDER_ERROR_CODES,
  ProviderPolicyError,
  assertModelAllowedOnHardware,
  assertNotCodingCliWorkflow,
  getProviderScopedEnv,
  listEnabledProviders,
  loadProviderPolicy,
  resolveActiveProvider,
  validateProviderPolicy,
} from '../lib/provider-policy.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

describe('AI provider policy invariants', () => {
  const policy = loadProviderPolicy();

  it('defaults strictly to local ollama with fallback and coding CLIs disabled', () => {
    assert.equal(policy.defaultProvider, 'ollama');
    assert.equal(policy.allowAutomaticFallback, false);
    assert.equal(policy.allowCodingCliWorkflows, false);
    assert.deepEqual(listEnabledProviders(policy, {}), ['ollama']);

    const resolved = resolveActiveProvider(undefined, { policy, env: {} });
    assert.equal(resolved.id, 'ollama');
    assert.equal(resolved.kind, 'local-http');
    assert.equal(resolved.baseUrl, 'http://127.0.0.1:11434');
    assert.equal(resolved.requiresCredential, false);
  });

  it('keeps openai, gemini, openrouter, and anthropic disabled even when API keys exist in env', () => {
    const fakeEnv = {
      OPENAI_API_KEY: 'dummy-openai-key',
      GEMINI_API_KEY: 'dummy-gemini-key',
      OPENROUTER_API_KEY: 'dummy-openrouter-key',
      ANTHROPIC_API_KEY: 'dummy-anthropic-key',
    };

    assert.deepEqual(listEnabledProviders(policy, fakeEnv), ['ollama']);

    for (const id of ['openai', 'gemini', 'openrouter', 'anthropic']) {
      assert.throws(
        () => resolveActiveProvider(id, { policy, env: fakeEnv }),
        (err) => err instanceof ProviderPolicyError && err.code === PROVIDER_ERROR_CODES.DISABLED_PROVIDER,
        `Expected DISABLED_PROVIDER for ${id} even when env key is set`,
      );
    }
  });

  it('requires BOTH explicit enablement AND provider-specific credential for remote providers', () => {
    const customPolicy = structuredClone(policy);
    customPolicy.providers.openai.enabled = true;

    // Enabled without credential -> fail explicitly (NO fallback to ollama!).
    assert.throws(
      () => resolveActiveProvider('openai', { policy: customPolicy, env: {} }),
      (err) => err instanceof ProviderPolicyError && err.code === PROVIDER_ERROR_CODES.MISSING_CREDENTIAL,
    );

    // Enabled with whitespace-only credential -> fail explicitly.
    assert.throws(
      () => resolveActiveProvider('openai', { policy: customPolicy, env: { OPENAI_API_KEY: '   ' } }),
      (err) => err instanceof ProviderPolicyError && err.code === PROVIDER_ERROR_CODES.MISSING_CREDENTIAL,
    );

    // Enabled with matching credential -> succeeds.
    const active = resolveActiveProvider('openai', {
      policy: customPolicy,
      env: { OPENAI_API_KEY: 'dummy-openai-only' },
    });
    assert.equal(active.id, 'openai');
    assert.equal(active.credentialEnv, 'OPENAI_API_KEY');
  });

  it('rejects unknown providers and refuses silent fallback', () => {
    assert.throws(
      () => resolveActiveProvider('bedrock', { policy, env: {} }),
      (err) => err instanceof ProviderPolicyError && err.code === PROVIDER_ERROR_CODES.UNKNOWN_PROVIDER,
    );

    const badPolicy = structuredClone(policy);
    badPolicy.allowAutomaticFallback = true;
    assert.throws(
      () => validateProviderPolicy(badPolicy),
      (err) => err instanceof ProviderPolicyError && err.code === PROVIDER_ERROR_CODES.FALLBACK_FORBIDDEN,
    );
  });

  it('isolates provider credentials so no other provider key is ever forwarded', () => {
    const customPolicy = structuredClone(policy);
    customPolicy.providers.openai.enabled = true;

    const fullEnv = {
      OPENAI_API_KEY: 'dummy-openai',
      OPENAI_MODEL: 'gpt-test',
      GEMINI_API_KEY: 'dummy-gemini',
      OPENROUTER_API_KEY: 'dummy-openrouter',
      ANTHROPIC_API_KEY: 'dummy-anthropic',
      UNRELATED_SECRET: 'do-not-leak',
    };

    const openaiEnv = getProviderScopedEnv('openai', fullEnv, { policy: customPolicy });
    assert.deepEqual(openaiEnv, {
      OPENAI_API_KEY: 'dummy-openai',
      OPENAI_MODEL: 'gpt-test',
    });

    const ollamaEnv = getProviderScopedEnv('ollama', fullEnv, { policy: customPolicy });
    assert.deepEqual(ollamaEnv, {});
  });

  it('blocks literal credentials embedded in policy config', () => {
    const badPolicy = structuredClone(policy);
    badPolicy.providers.openai.apiKey = 'should-not-be-here';
    assert.throws(
      () => validateProviderPolicy(badPolicy),
      (err) => err instanceof ProviderPolicyError && err.code === PROVIDER_ERROR_CODES.INVALID_POLICY,
    );
  });

  it('blocks general-purpose coding-agent CLIs from application workflows', () => {
    for (const cli of ['claude', 'codex', 'gemini', 'kimi', 'opencode', 'pi', 'copilot', 'qwen', 'antigravity', 'grok', 'hermes', 'omp']) {
      assert.throws(
        () => assertNotCodingCliWorkflow(cli, { policy }),
        (err) => err instanceof ProviderPolicyError && err.code === PROVIDER_ERROR_CODES.CODING_CLI_FORBIDDEN,
        `Expected CODING_CLI_FORBIDDEN for ${cli}`,
      );
    }
  });

  it('blocks excluded oversized models on current hardware policy', () => {
    assert.equal(assertModelAllowedOnHardware('ornith-1.5:9b', { policy }), 'ornith-1.5:9b');
    assert.throws(
      () => assertModelAllowedOnHardware('inkling-2-mini:latest', { policy }),
      (err) => err instanceof ProviderPolicyError && err.code === PROVIDER_ERROR_CODES.MODEL_EXCLUDED,
    );
  });

  it('preserves all existing provider source implementations on disk', () => {
    const preserved = [
      'ollama-eval.mjs',
      'lib/ollama-client.mjs',
      'openai-eval.mjs',
      'openai-tailor.mjs',
      'gemini-eval.mjs',
      'batch-evaluate-gemini.mjs',
      'openrouter-runner.mjs',
    ];
    for (const rel of preserved) {
      assert.equal(existsSync(join(ROOT, rel)), true, `Preserved provider module missing: ${rel}`);
    }
  });
});
