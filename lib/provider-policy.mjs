/**
 * lib/provider-policy.mjs — Explicit AI provider activation, fallback denial,
 * and per-provider credential-isolation policy for Career Agent.
 *
 * Pure Node.js built-ins (zero external dependencies).
 *
 * Policy invariants:
 *   1. Local `ollama` is the default and initially sole enabled provider.
 *   2. Existing OpenAI, Gemini, OpenRouter, and Anthropic implementations remain
 *      preserved on disk, disabled by default.
 *   3. Merely finding an API key in `env` NEVER activates a provider.
 *   4. Activation requires BOTH explicit `enabled: true` AND a non-empty
 *      provider-specific credential (when `requiresCredential: true`).
 *   5. Selecting a disabled or unconfigured provider fails explicitly — NEVER
 *      silently switches or falls back to another provider.
 *   6. Scoped credential views return ONLY the single provider's required
 *      credential variable (and optional non-secret config vars), preventing
 *      cross-provider key leakage.
 *   7. General-purpose coding-agent CLIs are NOT equivalent to HTTP API
 *      providers and remain blocked from application workflows by default.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROVIDER_CONFIG_PATH = join(__dirname, '..', 'config', 'ai-providers.json');

export const PROVIDER_ERROR_CODES = Object.freeze({
  UNKNOWN_PROVIDER: 'PROVIDER_UNKNOWN',
  DISABLED_PROVIDER: 'PROVIDER_DISABLED',
  MISSING_CREDENTIAL: 'PROVIDER_MISSING_CREDENTIAL',
  FALLBACK_FORBIDDEN: 'PROVIDER_FALLBACK_FORBIDDEN',
  CODING_CLI_FORBIDDEN: 'PROVIDER_CODING_CLI_FORBIDDEN',
  MODEL_EXCLUDED: 'PROVIDER_MODEL_EXCLUDED',
  INVALID_POLICY: 'PROVIDER_INVALID_POLICY',
});

export class ProviderPolicyError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {string} [providerId]
   */
  constructor(code, message, providerId) {
    super(message);
    this.name = 'ProviderPolicyError';
    this.code = code;
    if (providerId) this.providerId = providerId;
  }
}

/**
 * Load and validate `config/ai-providers.json`.
 *
 * @param {string} [configPath]
 */
export function loadProviderPolicy(configPath = DEFAULT_PROVIDER_CONFIG_PATH) {
  const raw = readFileSync(configPath, 'utf8');
  let policy;
  try {
    policy = JSON.parse(raw);
  } catch (err) {
    throw new ProviderPolicyError(
      PROVIDER_ERROR_CODES.INVALID_POLICY,
      `Invalid JSON in provider policy (${configPath}): ${err.message}`,
    );
  }
  return validateProviderPolicy(policy);
}

/**
 * Validate a provider policy object. Never accepts automatic fallback or
 * embedded literal credentials.
 *
 * @param {any} policy
 */
export function validateProviderPolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new ProviderPolicyError(PROVIDER_ERROR_CODES.INVALID_POLICY, 'Provider policy must be an object.');
  }
  if (policy.allowAutomaticFallback !== false) {
    throw new ProviderPolicyError(
      PROVIDER_ERROR_CODES.FALLBACK_FORBIDDEN,
      'allowAutomaticFallback must be explicitly false.',
    );
  }
  if (!policy.providers || typeof policy.providers !== 'object' || Array.isArray(policy.providers)) {
    throw new ProviderPolicyError(PROVIDER_ERROR_CODES.INVALID_POLICY, 'Provider policy missing providers map.');
  }
  const defaultId = policy.defaultProvider;
  if (typeof defaultId !== 'string' || !Object.hasOwn(policy.providers, defaultId)) {
    throw new ProviderPolicyError(
      PROVIDER_ERROR_CODES.INVALID_POLICY,
      `defaultProvider "${String(defaultId)}" is not declared in providers.`,
    );
  }

  for (const [id, entry] of Object.entries(policy.providers)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ProviderPolicyError(PROVIDER_ERROR_CODES.INVALID_POLICY, `Invalid config for provider "${id}".`, id);
    }
    if (typeof entry.enabled !== 'boolean') {
      throw new ProviderPolicyError(PROVIDER_ERROR_CODES.INVALID_POLICY, `Provider "${id}".enabled must be boolean.`, id);
    }
    // Reject embedded literal secrets inside the policy JSON.
    if (Object.hasOwn(entry, 'apiKey') || Object.hasOwn(entry, 'token') || Object.hasOwn(entry, 'secret')) {
      throw new ProviderPolicyError(
        PROVIDER_ERROR_CODES.INVALID_POLICY,
        `Provider "${id}" must not contain literal credentials in config.`,
        id,
      );
    }
  }
  return policy;
}

/**
 * Return the list of provider IDs that are currently explicitly enabled
 * (and, if `env` is supplied, also satisfy their credential requirement).
 *
 * @param {any} policy
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function listEnabledProviders(policy, env = {}) {
  validateProviderPolicy(policy);
  return Object.entries(policy.providers)
    .filter(([, cfg]) => {
      if (cfg.enabled !== true) return false;
      if (cfg.requiresCredential) {
        const val = cfg.credentialEnv ? env[cfg.credentialEnv] : undefined;
        return typeof val === 'string' && val.trim().length > 0;
      }
      return true;
    })
    .map(([id]) => id);
}

/**
 * Resolve and authorize a single requested provider.
 * NEVER falls back to another provider. NEVER auto-enables on env API keys.
 *
 * @param {string | undefined} requestedId
 * @param {{ policy?: any, env?: Record<string, string | undefined> }} [opts]
 */
export function resolveActiveProvider(requestedId, opts = {}) {
  const policy = opts.policy ? validateProviderPolicy(opts.policy) : loadProviderPolicy();
  const env = opts.env ?? {};
  const id = requestedId ?? policy.defaultProvider;

  if (typeof id !== 'string' || !Object.hasOwn(policy.providers, id)) {
    throw new ProviderPolicyError(
      PROVIDER_ERROR_CODES.UNKNOWN_PROVIDER,
      `Unknown AI provider "${String(id)}". No fallback performed.`,
      String(id),
    );
  }

  const cfg = policy.providers[id];
  if (cfg.enabled !== true) {
    throw new ProviderPolicyError(
      PROVIDER_ERROR_CODES.DISABLED_PROVIDER,
      `AI provider "${id}" is disabled by policy. Explicit enablement is required; no fallback performed.`,
      id,
    );
  }

  if (cfg.requiresCredential) {
    const keyName = cfg.credentialEnv;
    const rawVal = keyName ? env[keyName] : undefined;
    if (typeof rawVal !== 'string' || !rawVal.trim()) {
      throw new ProviderPolicyError(
        PROVIDER_ERROR_CODES.MISSING_CREDENTIAL,
        `AI provider "${id}" requires credential env var "${keyName}". No fallback performed.`,
        id,
      );
    }
  }

  return Object.freeze({
    id,
    kind: cfg.kind,
    baseUrl: cfg.baseUrl ?? null,
    requiresCredential: Boolean(cfg.requiresCredential),
    credentialEnv: cfg.credentialEnv ?? null,
  });
}

/**
 * Build a strictly scoped environment slice containing ONLY the selected
 * provider's own credential variable (and declared optional config vars).
 * Guarantees other providers' keys are NEVER forwarded.
 *
 * @param {string} providerId
 * @param {Record<string, string | undefined>} sourceEnv
 * @param {{ policy?: any }} [opts]
 * @returns {Readonly<Record<string, string>>}
 */
export function getProviderScopedEnv(providerId, sourceEnv = {}, opts = {}) {
  const policy = opts.policy ? validateProviderPolicy(opts.policy) : loadProviderPolicy();
  resolveActiveProvider(providerId, { policy, env: sourceEnv });

  const cfg = policy.providers[providerId];
  /** @type {Record<string, string>} */
  const scoped = {};

  if (cfg.credentialEnv) {
    const v = sourceEnv[cfg.credentialEnv];
    if (typeof v === 'string' && v.trim()) scoped[cfg.credentialEnv] = v.trim();
  }
  if (Array.isArray(cfg.optionalConfigEnv)) {
    for (const varName of cfg.optionalConfigEnv) {
      const v = sourceEnv[varName];
      if (typeof v === 'string' && v.trim()) scoped[varName] = v.trim();
    }
  }
  return Object.freeze(scoped);
}

/**
 * Block general-purpose coding-agent CLIs from application workflows.
 *
 * @param {string} name
 * @param {{ policy?: any }} [opts]
 */
export function assertNotCodingCliWorkflow(name, opts = {}) {
  const policy = opts.policy ? validateProviderPolicy(opts.policy) : loadProviderPolicy();
  if (policy.allowCodingCliWorkflows === true) return;
  const blocked = Array.isArray(policy.restrictedCodingClis) ? policy.restrictedCodingClis : [];
  if (blocked.includes(String(name).toLowerCase())) {
    throw new ProviderPolicyError(
      PROVIDER_ERROR_CODES.CODING_CLI_FORBIDDEN,
      `Coding-agent CLI "${name}" is forbidden in application workflows by provider policy.`,
      String(name),
    );
  }
}

/**
 * Block local models explicitly excluded for current host hardware
 * (e.g., `inkling-2-mini:latest` — 17.71 GB > 8 GB VRAM / 15.3 GB RAM).
 *
 * @param {string} modelName
 * @param {{ policy?: any }} [opts]
 */
export function assertModelAllowedOnHardware(modelName, opts = {}) {
  const policy = opts.policy ? validateProviderPolicy(opts.policy) : loadProviderPolicy();
  const excluded = Array.isArray(policy.localHardwareDefaults?.excludedModels)
    ? policy.localHardwareDefaults.excludedModels
    : [];
  const normalized = String(modelName ?? '').trim().toLowerCase();
  if (excluded.some((m) => normalized === String(m).trim().toLowerCase())) {
    throw new ProviderPolicyError(
      PROVIDER_ERROR_CODES.MODEL_EXCLUDED,
      `Model "${modelName}" is excluded on this hardware by policy (insufficient VRAM/RAM).`,
      normalized,
    );
  }
  return modelName;
}
