// @ts-check
/**
 * lib/job-source-http.mjs — Hardened discovery HTTP transport & provider ctx.
 *
 * Layered over RoleVeda's shared SSRF/DNS/HTTP modules:
 *   - providers/_dns-cache.mjs (CO-MED-1 fixed: SSRF lookup guard always active)
 *   - providers/_ip-guard.mjs (isBlockedAddress)
 *   - providers/_public-host.mjs (isPublicNamedHost)
 *   - providers/_http.mjs (fetchResponse, retry/CF helpers)
 *   - robots-check.mjs (fail-closed RFC 9309 robots.txt checks)
 *   - url-key.mjs (normalizeUrl, aggregatorPostingId)
 *
 * Security guarantees:
 *   - HTTPS-only by default (rejects http:// and HTTPS->HTTP redirect downgrades).
 *   - Rejects localhost, loopback, RFC1918, link-local, metadata, multicast, CGNAT,
 *     IPv4-mapped/NAT64/6to4/Teredo/ISATAP addresses via literal + DNS + connect-time checks.
 *   - Blocks prohibited scraping hosts (LinkedIn, Glassdoor, Indeed, Naukri).
 *   - Strips cookies/auth/PII headers via strict outbound allowlist.
 *   - Manual redirects (max 5 hops) re-validating URL, DNS, blocked hosts & robots.txt.
 *   - Bounded concurrency (default 2), per-source rate limiting, timeouts & byte caps.
 *   - Bounded retries strictly for transient 429/5xx/network errors (never CF/CAPTCHA/SSRF).
 */

import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { dnsLookupPatched } from '../providers/_dns-cache.mjs';
import { isBlockedAddress, blockedAddressError } from '../providers/_ip-guard.mjs';
import { isPublicNamedHost } from '../providers/_public-host.mjs';
import {
  fetchResponse,
  isCloudflareChallenge,
  isRetryableError,
  parseRetryAfterMs,
} from '../providers/_http.mjs';
import { robotsAllows } from '../robots-check.mjs';
import { DEFAULT_USER_AGENT } from '../user-agent.mjs';
import { normalizeUrl, aggregatorPostingId } from '../url-key.mjs';

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
export const MAX_DISCOVERY_TIMEOUT_MS = 30_000;
export const DEFAULT_DISCOVERY_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_DISCOVERY_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_DISCOVERY_REDIRECTS = 5;
export const MAX_DISCOVERY_CONCURRENCY = 2;

export const BLOCKED_DISCOVERY_HOSTS = Object.freeze([
  'linkedin.com',
  'glassdoor.com',
  'glassdoor.co.in',
  'indeed.com',
  'indeed.co.in',
  'naukri.com',
  'mcp.career-ops.org',
  'www.themuse.com',
  'themuse.com',
]);

const OUTBOUND_HEADER_ALLOWLIST = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'user-agent',
]);

export class DiscoveryHttpError extends Error {
  /** @param {string} code @param {string} message @param {object} [meta] */
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'DiscoveryHttpError';
    this.code = code;
    Object.assign(this, meta);
  }
}

export function isBlockedDiscoveryHost(hostname) {
  const h = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  return BLOCKED_DISCOVERY_HOSTS.some((blocked) => h === blocked || h.endsWith(`.${blocked}`));
}

/**
 * Validate an external job-discovery URL before DNS lookup or network I/O.
 */
export function assertSafeExternalUrl(rawUrl, { httpsOnly = true, previousProtocol = null } = {}) {
  const text = String(rawUrl ?? '').trim();
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new DiscoveryHttpError('INVALID_URL', `Invalid discovery URL: ${text}`);
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new DiscoveryHttpError('INVALID_URL', `Malformed discovery URL: ${text}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new DiscoveryHttpError('UNSUPPORTED_SCHEME', `Unsupported URL scheme: ${parsed.protocol}`);
  }
  if (previousProtocol === 'https:' && parsed.protocol === 'http:') {
    throw new DiscoveryHttpError('HTTPS_DOWNGRADE_BLOCKED', `Refusing HTTPS->HTTP redirect downgrade to ${parsed.href}`);
  }
  if (httpsOnly && parsed.protocol !== 'https:') {
    throw new DiscoveryHttpError('HTTPS_REQUIRED', `Discovery requires HTTPS: ${parsed.href}`);
  }
  if (parsed.username || parsed.password) {
    throw new DiscoveryHttpError('CREDENTIALS_IN_URL', `Refusing URL containing embedded credentials: ${parsed.origin}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host) {
    throw new DiscoveryHttpError('INVALID_URL', 'URL is missing a hostname');
  }
  if (isIP(host) && isBlockedAddress(host)) {
    throw new DiscoveryHttpError('SSRF_BLOCKED_IP', blockedAddressError(host, host).message, { hostname: host, address: host });
  }
  if (isIP(host) && !isBlockedAddress(host)) {
    // Reject bare public IPs too — job sources must use public DNS names.
    throw new DiscoveryHttpError('RAW_IP_BLOCKED', `Refusing raw IP host in discovery URL: ${host}`);
  }
  if (!isPublicNamedHost(host)) {
    throw new DiscoveryHttpError('NON_PUBLIC_HOST', `Refusing non-public hostname: ${host}`, { hostname: host });
  }
  if (isBlockedDiscoveryHost(host)) {
    throw new DiscoveryHttpError(
      'BLOCKED_HOST',
      `Direct scraping of "${host}" is blocked by policy (use manual links or permitted exports).`,
      { hostname: host },
    );
  }
  return parsed;
}

/**
 * Default DNS resolver using dns/promises (bypasses dns-cache memoization so
 * pre-flight check verifies live resolution alongside the connect-time guard).
 */
export async function defaultPublicResolver(hostname) {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

/**
 * Verify all resolved addresses for `hostname` are public.
 */
export async function assertPublicDns(hostname, resolver = defaultPublicResolver) {
  let addresses;
  try {
    addresses = await resolver(hostname);
  } catch (err) {
    throw new DiscoveryHttpError(
      'DNS_RESOLUTION_FAILED',
      `DNS lookup failed for ${hostname}: ${err?.message || err}`,
      { hostname, cause: err },
    );
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new DiscoveryHttpError('DNS_EMPTY', `DNS lookup returned no addresses for ${hostname}`, { hostname });
  }
  for (const addr of addresses) {
    if (isBlockedAddress(addr)) {
      throw new DiscoveryHttpError(
        'SSRF_BLOCKED_DNS',
        blockedAddressError(hostname, addr, addresses).message,
        { hostname, address: addr },
      );
    }
  }
  return addresses;
}

/**
 * Strip non-allowlisted headers (never send cookies, auth tokens, or candidate PII).
 */
export function sanitizeOutboundHeaders(headers = {}) {
  const out = new Headers();
  const input = new Headers(headers);
  for (const [key, value] of input.entries()) {
    if (OUTBOUND_HEADER_ALLOWLIST.has(key.toLowerCase())) {
      out.set(key, value);
    }
  }
  if (!out.has('user-agent')) out.set('user-agent', DEFAULT_USER_AGENT);
  if (!out.has('accept-encoding')) out.set('accept-encoding', 'gzip, deflate, br');
  return out;
}

/**
 * Simple FIFO concurrency limiter (hard-capped at MAX_DISCOVERY_CONCURRENCY = 2).
 */
export function createConcurrencyLimiter(maxConcurrent = MAX_DISCOVERY_CONCURRENCY) {
  const limit = Math.max(1, Math.min(Number(maxConcurrent) || MAX_DISCOVERY_CONCURRENCY, MAX_DISCOVERY_CONCURRENCY));
  let active = 0;
  /** @type {Array<() => void>} */
  const queue = [];
  return async function run(fn) {
    if (active >= limit) {
      await new Promise((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const next = queue.shift();
      if (next) next();
    }
  };
}

/**
 * Per-source rate limiter enforcing minimum inter-request spacing and RPM cap.
 */
export function createRateLimiter({ minIntervalMs = 1500, requestsPerMinute = 10, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const rpmInterval = requestsPerMinute > 0 ? Math.ceil(60_000 / requestsPerMinute) : 0;
  const baseSpacing = Math.max(0, Number(minIntervalMs) || 0, rpmInterval);
  let lastRequestAt = 0;
  let dynamicDelayMs = baseSpacing;
  let chain = Promise.resolve();

  return {
    get minIntervalMs() {
      return dynamicDelayMs;
    },
    setCrawlDelaySeconds(seconds) {
      if (Number.isFinite(seconds) && seconds > 0) {
        dynamicDelayMs = Math.max(dynamicDelayMs, Math.min(Math.ceil(seconds * 1000), 10_000));
      }
    },
    async waitTurn(signal) {
      const myTurn = chain.then(async () => {
        if (signal?.aborted) throw new DiscoveryHttpError('ABORTED', 'Discovery request cancelled');
        const elapsed = now() - lastRequestAt;
        const wait = lastRequestAt > 0 ? Math.max(0, dynamicDelayMs - elapsed) : 0;
        if (wait > 0) {
          await sleep(wait);
          if (signal?.aborted) throw new DiscoveryHttpError('ABORTED', 'Discovery request cancelled');
        }
        lastRequestAt = now();
      });
      chain = myTurn.catch(() => {});
      return myTurn;
    },
  };
}

async function readResponseBytesCapped(res, maxBytes) {
  const contentLength = res.headers?.get?.('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new DiscoveryHttpError('RESPONSE_TOO_LARGE', `Response Content-Length ${declared} exceeds cap ${maxBytes} bytes`);
    }
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      throw new DiscoveryHttpError('RESPONSE_TOO_LARGE', `Response body (${bytes} bytes) exceeds cap ${maxBytes} bytes`);
    }
    return text;
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new DiscoveryHttpError('RESPONSE_TOO_LARGE', `Response exceeded cap ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(chunk));
    }
  } catch (err) {
    if (err instanceof DiscoveryHttpError) throw err;
    throw err;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Create a hardened, testable discovery HTTP client.
 */
export function createDiscoveryHttpClient({
  httpsOnly = true,
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
  maxBytes = DEFAULT_DISCOVERY_MAX_BYTES,
  maxRedirects = MAX_DISCOVERY_REDIRECTS,
  maxRetries = 2,
  respectRobots = true,
  fetchImpl = null,
  resolver = defaultPublicResolver,
  robotsCheck = robotsAllows,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxConcurrent = MAX_DISCOVERY_CONCURRENCY,
} = {}) {
  const safeTimeout = Math.max(1000, Math.min(Number(timeoutMs) || DEFAULT_DISCOVERY_TIMEOUT_MS, MAX_DISCOVERY_TIMEOUT_MS));
  const safeMaxBytes = Math.max(1024, Math.min(Number(maxBytes) || DEFAULT_DISCOVERY_MAX_BYTES, MAX_DISCOVERY_MAX_BYTES));
  const safeMaxRedirects = Math.max(0, Math.min(Number(maxRedirects ?? MAX_DISCOVERY_REDIRECTS), MAX_DISCOVERY_REDIRECTS));
  const safeMaxRetries = Math.max(0, Math.min(Number(maxRetries ?? 2), 2));
  const runLimited = createConcurrencyLimiter(maxConcurrent);
  const sourceLimiters = new Map();
  let requestCount = 0;

  function limiterFor(sourceKey, rateLimit = {}) {
    if (!sourceLimiters.has(sourceKey)) {
      sourceLimiters.set(sourceKey, createRateLimiter({
        minIntervalMs: rateLimit.min_interval_ms ?? 1500,
        requestsPerMinute: rateLimit.requests_per_minute ?? 10,
        now,
        sleep,
      }));
    }
    return sourceLimiters.get(sourceKey);
  }

  async function executeSingle(url, opts = {}) {
    if (!dnsLookupPatched()) {
      throw new DiscoveryHttpError('DNS_GUARD_INACTIVE', 'Refusing outbound request: connect-time DNS SSRF guard is not active');
    }
    if (/^(1|true)$/i.test(process.env.NODE_USE_ENV_PROXY ?? '') && process.env.CAREER_OPS_TRUST_PROXY_EGRESS !== '1') {
      throw new DiscoveryHttpError('UNTRUSTED_PROXY', 'Refusing outbound request: NODE_USE_ENV_PROXY is set without CAREER_OPS_TRUST_PROXY_EGRESS=1');
    }

    const reqTimeout = Math.max(1000, Math.min(Number(opts.timeoutMs) || safeTimeout, MAX_DISCOVERY_TIMEOUT_MS));
    const reqMaxBytes = Math.max(1024, Math.min(Number(opts.maxBytes) || safeMaxBytes, MAX_DISCOVERY_MAX_BYTES));
    const reqRespectRobots = opts.respectRobots ?? respectRobots;
    const limiter = opts.sourceId ? limiterFor(opts.sourceId, opts.rateLimit) : null;
    const method = String(opts.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      throw new DiscoveryHttpError('METHOD_BLOCKED', `Discovery HTTP client permits only GET/HEAD (got ${method})`);
    }

    const headers = sanitizeOutboundHeaders(opts.headers);
    let currentUrl = url;
    let prevProto = null;

    for (let hop = 0; hop <= safeMaxRedirects; hop++) {
      if (opts.signal?.aborted) throw new DiscoveryHttpError('ABORTED', 'Discovery request cancelled');
      const parsed = assertSafeExternalUrl(currentUrl, { httpsOnly, previousProtocol: prevProto });
      await assertPublicDns(parsed.hostname, resolver);

      if (reqRespectRobots && robotsCheck) {
        const verdict = await robotsCheck(parsed.href, {
          timeoutMs: Math.min(reqTimeout, 10_000),
          resolver,
          ...(fetchImpl ? { fetchImpl } : {}),
        });
        if (!verdict || verdict.allowed !== true) {
          throw new DiscoveryHttpError(
            'ROBOTS_DISALLOWED',
            `robots.txt blocked ${parsed.href}: ${verdict?.code || 'denied'} (${verdict?.reason || 'disallowed'})`,
            { url: parsed.href, robotsCode: verdict?.code },
          );
        }
        if (limiter && verdict.crawlDelay) limiter.setCrawlDelaySeconds(verdict.crawlDelay);
      }

      if (limiter) await limiter.waitTurn(opts.signal);

      requestCount++;
      let res;
      if (fetchImpl) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new DiscoveryHttpError('TIMEOUT', `Request timed out after ${reqTimeout}ms`)), reqTimeout);
        const combined = opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
        try {
          res = await fetchImpl(parsed.href, {
            method,
            headers,
            redirect: 'manual',
            signal: combined,
          });
        } catch (err) {
          if (opts.signal?.aborted) throw new DiscoveryHttpError('ABORTED', 'Discovery request cancelled', { cause: err });
          if (err?.name === 'AbortError' || controller.signal.aborted) {
            throw new DiscoveryHttpError('TIMEOUT', `Discovery request timed out after ${reqTimeout}ms for ${parsed.href}`, { cause: err });
          }
          throw new DiscoveryHttpError('NETWORK_ERROR', `Fetch failed for ${parsed.href}: ${err?.message || err}`, { cause: err });
        } finally {
          clearTimeout(timer);
        }
      } else {
        try {
          res = await fetchResponse(parsed.href, {
            method,
            headers: Object.fromEntries(headers.entries()),
            redirect: 'manual',
            timeoutMs: reqTimeout,
            maxBytes: reqMaxBytes,
          });
        } catch (err) {
          if (err?.code === 'response_too_large') {
            throw new DiscoveryHttpError('RESPONSE_TOO_LARGE', err.message, { cause: err });
          }
          if (err?.code === 'ECAREEROPS_BLOCKED_ADDRESS') {
            throw new DiscoveryHttpError('SSRF_BLOCKED_DNS', err.message, { cause: err });
          }
          if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
            throw new DiscoveryHttpError('TIMEOUT', `Discovery request timed out after ${reqTimeout}ms for ${parsed.href}`, { cause: err });
          }
          if (typeof err?.status === 'number') {
            const cf = isCloudflareChallenge(err);
            const wrapped = new DiscoveryHttpError(
              cf ? 'CLOUDFLARE_CHALLENGE' : 'HTTP_ERROR',
              cf
                ? `Cloudflare challenge refused on ${parsed.href} (HTTP ${err.status}); anti-bot bypass is disabled.`
                : `HTTP ${err.status} for ${parsed.href}`,
              { status: err.status, retryAfter: err.retryAfter ?? null, body: err.body ?? '', cfMitigated: cf ? 'challenge' : null, cause: err },
            );
            throw wrapped;
          }
          throw new DiscoveryHttpError('NETWORK_ERROR', `Fetch failed for ${parsed.href}: ${err?.message || err}`, { cause: err });
        }
      }

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location');
        await res.body?.cancel?.().catch(() => {});
        if (!location) {
          throw new DiscoveryHttpError('REDIRECT_INVALID', `HTTP ${res.status} without Location header from ${parsed.href}`);
        }
        if (opts.redirect === 'error') {
          throw new DiscoveryHttpError('REDIRECT_BLOCKED', `Refusing redirect (HTTP ${res.status}) from ${parsed.href}`);
        }
        if (hop >= safeMaxRedirects) {
          throw new DiscoveryHttpError('TOO_MANY_REDIRECTS', `Exceeded max ${safeMaxRedirects} redirects from ${url}`);
        }
        prevProto = parsed.protocol;
        try {
          currentUrl = new URL(location, parsed.href).href;
        } catch {
          throw new DiscoveryHttpError('REDIRECT_INVALID', `Invalid redirect Location: ${location}`);
        }
        continue;
      }

      if (res.status >= 400) {
        const cfHeader = res.headers?.get?.('cf-mitigated') ?? '';
        const cf = /\bchallenge\b/i.test(cfHeader);
        const body = await readResponseBytesCapped(res, Math.min(reqMaxBytes, 64 * 1024)).catch(() => '');
        throw new DiscoveryHttpError(
          cf ? 'CLOUDFLARE_CHALLENGE' : 'HTTP_ERROR',
          cf
            ? `Cloudflare challenge refused on ${parsed.href} (HTTP ${res.status}); anti-bot bypass is disabled.`
            : `HTTP ${res.status} for ${parsed.href}`,
          {
            status: res.status,
            retryAfter: res.headers?.get?.('retry-after') ?? null,
            body,
            cfMitigated: cf ? 'challenge' : null,
          },
        );
      }

      const text = await readResponseBytesCapped(res, reqMaxBytes);
      return {
        status: res.status,
        url: parsed.href,
        headers: res.headers,
        text,
      };
    }
    throw new DiscoveryHttpError('TOO_MANY_REDIRECTS', `Exceeded max ${safeMaxRedirects} redirects from ${url}`);
  }

  async function requestWithRetry(url, opts = {}) {
    return runLimited(async () => {
      let attempt = 0;
      while (true) {
        try {
          return await executeSingle(url, opts);
        } catch (err) {
          const nonRetryable = [
            'INVALID_URL', 'UNSUPPORTED_SCHEME', 'HTTPS_REQUIRED', 'HTTPS_DOWNGRADE_BLOCKED',
            'CREDENTIALS_IN_URL', 'SSRF_BLOCKED_IP', 'SSRF_BLOCKED_DNS', 'RAW_IP_BLOCKED',
            'NON_PUBLIC_HOST', 'BLOCKED_HOST', 'ROBOTS_DISALLOWED', 'REDIRECT_BLOCKED',
            'REDIRECT_INVALID', 'TOO_MANY_REDIRECTS', 'RESPONSE_TOO_LARGE', 'CLOUDFLARE_CHALLENGE',
            'METHOD_BLOCKED', 'ABORTED', 'DNS_GUARD_INACTIVE', 'UNTRUSTED_PROXY',
          ];
          const canRetry = !nonRetryable.includes(err?.code)
            && (err?.code === 'TIMEOUT' || err?.code === 'NETWORK_ERROR' || isRetryableError(err))
            && attempt < safeMaxRetries
            && !opts.signal?.aborted;
          if (!canRetry) throw err;
          attempt++;
          const retryAfter = parseRetryAfterMs(err?.retryAfter);
          const backoff = retryAfter ?? Math.min(4000, 500 * (2 ** (attempt - 1)));
          await sleep(backoff);
        }
      }
    });
  }

  async function fetchText(url, opts = {}) {
    const res = await requestWithRetry(url, opts);
    return res.text;
  }

  async function fetchJson(url, opts = {}) {
    const res = await requestWithRetry(url, opts);
    const cleaned = res.text.replace(/^\uFEFF/, '');
    try {
      return JSON.parse(cleaned);
    } catch (err) {
      throw new DiscoveryHttpError('INVALID_JSON', `Invalid JSON returned from ${res.url}: ${err?.message || err}`, { cause: err });
    }
  }

  function makeProviderCtx(source, { maxPages, signal } = {}) {
    const baseOpts = {
      sourceId: source.id,
      rateLimit: source.rate_limit,
      respectRobots: source.respect_robots !== false,
      signal,
    };
    return {
      transport: 'http',
      maxPages: maxPages ?? source.rate_limit?.max_pages ?? 1,
      signal,
      sleep: (ms) => sleep(Math.min(ms, 5000)),
      normalizePostingUrl: normalizeUrl,
      aggregatorPostingId,
      fetchJson: (url, opts = {}) => fetchJson(url, { ...baseOpts, ...opts }),
      fetchText: (url, opts = {}) => fetchText(url, { ...baseOpts, ...opts }),
      fetchResponse: async (url, opts = {}) => {
        const r = await requestWithRetry(url, { ...baseOpts, ...opts });
        return new Response(r.text, { status: r.status, headers: r.headers });
      },
    };
  }

  return {
    fetchText,
    fetchJson,
    fetchDetailed: requestWithRetry,
    makeProviderCtx,
    get requestCount() {
      return requestCount;
    },
  };
}
