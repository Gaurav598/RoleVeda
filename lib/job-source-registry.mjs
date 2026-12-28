// @ts-check
/**
 * lib/job-source-registry.mjs — Reviewed job source registry loader & state manager.
 *
 * Reads tracked `config/job-sources.yml` and merges runtime enable/disable
 * overrides + scan timestamps from `data/jobs/state/sources-state.json`.
 * Never enables a provider simply because its file exists in providers/.
 * Always refuses to enable blocked/retired/unsafe sources (e.g. local-parser,
 * career-ops-index, themuse, LinkedIn scraping).
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadYaml } from './yaml-document.mjs';
import { writeFileAtomic } from './candidate-kb.mjs';

export const DEFAULT_SOURCES_CONFIG = 'config/job-sources.yml';
export const DEFAULT_JOBS_DATA_DIR = join('data', 'jobs');
export const SOURCES_STATE_FILE = 'sources-state.json';

export class SourceRegistryError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'SourceRegistryError';
    this.code = code;
  }
}

export function resolveSourcesStatePath(dataDir = DEFAULT_JOBS_DATA_DIR) {
  return join(resolve(dataDir), 'state', SOURCES_STATE_FILE);
}

export function loadSourcesState(dataDir = DEFAULT_JOBS_DATA_DIR) {
  const path = resolveSourcesStatePath(dataDir);
  if (!existsSync(path)) return { schema_version: 1, overrides: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.overrides && typeof parsed.overrides === 'object') {
      return parsed;
    }
  } catch {
    // Corrupted state file fails conservatively to empty overrides rather than auto-enabling anything.
  }
  return { schema_version: 1, overrides: {} };
}

export function saveSourcesState(state, dataDir = DEFAULT_JOBS_DATA_DIR) {
  const path = resolveSourcesStatePath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify({ schema_version: 1, overrides: state.overrides ?? {} }, null, 2) + '\n');
  return path;
}

/**
 * Load and validate the source registry merged with runtime state.
 */
export function loadSourceRegistry({
  configPath = DEFAULT_SOURCES_CONFIG,
  dataDir = DEFAULT_JOBS_DATA_DIR,
} = {}) {
  const absConfig = resolve(configPath);
  if (!existsSync(absConfig)) {
    throw new SourceRegistryError('CONFIG_MISSING', `Job source registry not found: ${absConfig}`);
  }
  const parsed = loadYaml(readFileSync(absConfig, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sources)) {
    throw new SourceRegistryError('CONFIG_INVALID', 'config/job-sources.yml must define a sources array');
  }

  const blockedMap = new Map();
  for (const b of Array.isArray(parsed.blocked_sources) ? parsed.blocked_sources : []) {
    if (b?.id) blockedMap.set(String(b.id), String(b.reason || 'blocked by policy'));
  }

  const state = loadSourcesState(dataDir);
  const seenIds = new Set();
  const sources = [];

  for (const raw of parsed.sources) {
    const id = String(raw?.id ?? '').trim();
    if (!id) throw new SourceRegistryError('CONFIG_INVALID', 'Every source entry requires a non-empty id');
    if (seenIds.has(id)) throw new SourceRegistryError('CONFIG_INVALID', `Duplicate source id: ${id}`);
    seenIds.add(id);

    const provider = String(raw?.provider ?? '').trim();
    if (blockedMap.has(id) || blockedMap.has(provider)) {
      throw new SourceRegistryError('BLOCKED_SOURCE_IN_CONFIG', `Blocked source/provider "${id}"/"${provider}" cannot appear in active sources`);
    }

    const override = state.overrides?.[id] && typeof state.overrides[id] === 'object' ? state.overrides[id] : {};
    const mergedConfig = {
      ...(raw.config && typeof raw.config === 'object' ? raw.config : {}),
      ...(override.config && typeof override.config === 'object' ? override.config : {}),
    };
    const rawMinInterval = raw?.rate_limit?.min_interval_ms;
    const rateLimit = {
      requests_per_minute: Number.isFinite(Number(raw?.rate_limit?.requests_per_minute)) && Number(raw?.rate_limit?.requests_per_minute) > 0
        ? Number(raw.rate_limit.requests_per_minute) : 6,
      min_interval_ms: rawMinInterval !== undefined && rawMinInterval !== null && Number.isFinite(Number(rawMinInterval))
        ? Math.max(0, Number(rawMinInterval)) : 1500,
      max_pages: Math.max(1, Math.min(Number(raw?.rate_limit?.max_pages ?? 1) || 1, 10)),
    };

    sources.push({
      id,
      display_name: String(raw?.display_name ?? id),
      provider,
      source_type: String(raw?.source_type ?? 'unknown'),
      enabled: typeof override.enabled === 'boolean' ? override.enabled : Boolean(raw?.enabled === true),
      supported_locations: Array.isArray(raw?.supported_locations) ? raw.supported_locations.map(String) : [],
      supported_role_categories: Array.isArray(raw?.supported_role_categories) ? raw.supported_role_categories.map(String) : [],
      auth_required: Boolean(raw?.auth_required),
      rate_limit: rateLimit,
      respect_robots: raw?.respect_robots !== false,
      last_successful_scan: override.last_successful_scan ?? raw?.last_successful_scan ?? null,
      last_error: override.last_error ?? raw?.last_error ?? null,
      trust_status: String(raw?.trust_status ?? 'unreviewed'),
      config: mergedConfig,
      notes: String(raw?.notes ?? ''),
    });
  }

  return {
    schema_version: Number(parsed.schema_version ?? 1),
    global_policy: {
      max_concurrent_providers: Math.max(1, Math.min(Number(parsed?.global_policy?.max_concurrent_providers ?? 2), 2)),
      default_timeout_ms: Math.max(1000, Math.min(Number(parsed?.global_policy?.default_timeout_ms ?? 15000), 30000)),
      max_response_bytes: Math.max(1024, Math.min(Number(parsed?.global_policy?.max_response_bytes ?? 5 * 1024 * 1024), 10 * 1024 * 1024)),
      max_redirects: Math.max(0, Math.min(Number(parsed?.global_policy?.max_redirects ?? 5), 5)),
      https_only: parsed?.global_policy?.https_only !== false,
      respect_robots_txt: parsed?.global_policy?.respect_robots_txt !== false,
      allow_browser_scraping: false,
      allow_ai_extraction: false,
      allow_dns_cache_bypass: false,
    },
    sources,
    blocked: [...blockedMap.entries()].map(([id, reason]) => ({ id, reason })),
  };
}

export function getSource(registry, sourceId) {
  const id = String(sourceId ?? '').trim();
  const found = registry.sources.find((s) => s.id === id);
  if (found) return found;
  const blocked = registry.blocked.find((b) => b.id === id);
  if (blocked) {
    throw new SourceRegistryError('BLOCKED_SOURCE', `Source "${id}" is blocked by policy: ${blocked.reason}`);
  }
  throw new SourceRegistryError('UNKNOWN_SOURCE', `Unknown source id: "${id}"`);
}

export function setSourceEnabled(sourceId, enabled, {
  configPath = DEFAULT_SOURCES_CONFIG,
  dataDir = DEFAULT_JOBS_DATA_DIR,
  careersUrl = undefined,
} = {}) {
  const registry = loadSourceRegistry({ configPath, dataDir });
  const source = getSource(registry, sourceId);

  const state = loadSourcesState(dataDir);
  const current = state.overrides[source.id] ?? {};
  const nextConfig = { ...(current.config ?? {}) };
  if (careersUrl !== undefined) nextConfig.careers_url = String(careersUrl).trim();

  if (enabled && source.source_type.startsWith('company_ats_')) {
    const url = nextConfig.careers_url || source.config?.careers_url || '';
    if (!url) {
      throw new SourceRegistryError(
        'MISSING_COMPANY_URL',
        `Source "${source.id}" requires a company careers_url before enabling (pass --careers-url <https://...>).`,
      );
    }
  }

  state.overrides[source.id] = {
    ...current,
    enabled: Boolean(enabled),
    ...(Object.keys(nextConfig).length > 0 ? { config: nextConfig } : {}),
    updated_at: new Date().toISOString(),
  };
  saveSourcesState(state, dataDir);
  return getSource(loadSourceRegistry({ configPath, dataDir }), source.id);
}

export function recordSourceScanOutcome(sourceId, { ok, error = null, at = new Date().toISOString() }, {
  dataDir = DEFAULT_JOBS_DATA_DIR,
} = {}) {
  const state = loadSourcesState(dataDir);
  const current = state.overrides[sourceId] ?? {};
  state.overrides[sourceId] = {
    ...current,
    ...(ok ? { last_successful_scan: at, last_error: null } : { last_error: String(error || 'unknown error').slice(0, 500) }),
    last_attempt_at: at,
  };
  saveSourcesState(state, dataDir);
}
