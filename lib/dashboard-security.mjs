// @ts-check
/**
 * lib/dashboard-security.mjs — Phase 7 Local Web Server & API Security Layer.
 *
 * Security invariants:
 *   - Strict loopback bind host (`127.0.0.1` ONLY — rejects 0.0.0.0 / :: / LAN).
 *   - CSPRNG one-time short-lived bootstrap token -> HttpOnly SameSite=Strict session cookie.
 *   - Per-session CSRF token required on every state-changing API request.
 *   - Host / Origin / Sec-Fetch-Site checks defeat DNS rebinding and drive-by CSRF.
 *   - Zero CORS headers emitted (cross-origin access permanently blocked).
 *   - Strict CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, CORP/COOP.
 *   - Bounded streaming JSON body reader + rate limiter + safe ID validation.
 *   - Arbitrary filesystem path keys refused in API payloads.
 *   - Disabled legacy CLI/proxy/credential API routes explicitly fail closed (403).
 *   - Public error sanitization removes filesystem paths and secret-like strings.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isLoopbackHost, normalizeHost } from '../web/src/lib/origin-guard.mjs';

export const DASHBOARD_BIND_HOST = '127.0.0.1';
export const SESSION_COOKIE_NAME = 'rv_session';
export const CSRF_HEADER_NAME = 'x-roleveda-csrf';
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const BOOTSTRAP_TTL_MS = 120_000; // 2 minutes, one-time use
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,96}$/;

export const DISABLED_LEGACY_API_PREFIXES = Object.freeze([
  '/api/run',
  '/api/clis',
  '/api/clis/auth',
  '/api/logo',
  '/api/apply/drive',
  '/api/apply/fill',
  '/api/apply/prefill',
  '/api/apply/session',
  '/api/apply/close',
  '/api/scheduled-jobs',
  '/api/scheduler',
  '/api/assistant',
  '/api/portals/verify',
  '/api/cv-reveal',
  '/api/templates/file',
  '/api/templates/preview',
  '/api/explore/ai',
  '/api/share',
  '/api/update',
]);

const FORBIDDEN_PATH_PAYLOAD_KEYS = new Set([
  'file_path',
  'filepath',
  'raw_path',
  'rawpath',
  'backup_path',
  'backuppath',
  'output_path',
  'outputpath',
  'executable_path',
  'executablepath',
  'profile_dir',
  'profiledir',
  'data_dir',
  'datadir',
  'kb_dir',
  'jobs_dir',
  'docs_dir',
  'apps_dir',
  'cwd',
  'shell',
  'command',
  'cmd',
]);

const SECRET_SCRUB_RE = /\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g;
const WIN_PATH_SCRUB_RE = /[A-Za-z]:\\(?:[^\s"'<>|:*?]+\\)*[^\s"'<>|:*?]*/g;
const POSIX_HOME_SCRUB_RE = /\/(?:Users|home|etc|var|root|opt)\/[^\s"'<>]+/g;

export function assertStrictLoopbackBind(host) {
  const h = String(host ?? '').trim().toLowerCase();
  if (h !== '127.0.0.1') {
    throw new Error(`Dashboard server MUST bind strictly to 127.0.0.1 (refused "${host}").`);
  }
  return '127.0.0.1';
}

export function isDisabledLegacyRoute(pathname) {
  const p = String(pathname ?? '');
  return DISABLED_LEGACY_API_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
}

export function assertSafeRecordId(id, label = 'id') {
  const s = String(id ?? '').trim();
  if (!SAFE_ID_RE.test(s) || s === '.' || s === '..' || s.includes('..')) {
    const err = new Error(`Invalid ${label}.`);
    // @ts-ignore
    err.status = 400;
    throw err;
  }
  return s;
}

export function rejectArbitraryPathKeys(value, depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) rejectArbitraryPathKeys(item, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_PATH_PAYLOAD_KEYS.has(k.toLowerCase())) {
      const err = new Error(`Forbidden request field "${k}". Arbitrary filesystem paths and commands are rejected.`);
      // @ts-ignore
      err.status = 400;
      throw err;
    }
    rejectArbitraryPathKeys(v, depth + 1);
  }
}

export function sanitizePublicError(err, fallback = 'Request failed.') {
  const raw = typeof err === 'string' ? err : String(err?.message ?? fallback);
  return raw
    .replace(SECRET_SCRUB_RE, '[redacted]')
    .replace(WIN_PATH_SCRUB_RE, '[local-path]')
    .replace(POSIX_HOME_SCRUB_RE, '[local-path]')
    .slice(0, 320);
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

export function parseCookies(cookieHeader) {
  const out = {};
  const raw = String(cookieHeader ?? '');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

/**
 * In-memory CSPRNG bootstrap + session + CSRF manager.
 * Zero secrets written to disk, localStorage, or application logs.
 */
export function createSessionManager({
  bootstrapTtlMs = BOOTSTRAP_TTL_MS,
  sessionTtlMs = SESSION_TTL_MS,
  now = () => Date.now(),
} = {}) {
  let bootstrap = {
    token: randomBytes(32).toString('hex'),
    expiresAt: now() + bootstrapTtlMs,
    consumed: false,
  };
  /** @type {Map<string, { csrfToken: string, createdAt: number, expiresAt: number }>} */
  const sessions = new Map();

  function sweep() {
    const t = now();
    for (const [sid, rec] of sessions) {
      if (rec.expiresAt <= t) sessions.delete(sid);
    }
  }

  return {
    /** Issue a fresh one-time bootstrap token (never log this to persistent files!). */
    getBootstrapToken() {
      return bootstrap.token;
    },
    /** Test/launcher helper: mint a new one-time bootstrap token. */
    rotateBootstrapToken() {
      bootstrap = {
        token: randomBytes(32).toString('hex'),
        expiresAt: now() + bootstrapTtlMs,
        consumed: false,
      };
      return bootstrap.token;
    },
    /** Mint a session for explicit opt-in single-user loopback Docker mode. */
    issueLocalSession() {
      sweep();
      const sessionId = randomBytes(32).toString('hex');
      const csrfToken = randomBytes(32).toString('hex');
      const t = now();
      sessions.set(sessionId, { csrfToken, createdAt: t, expiresAt: t + sessionTtlMs });
      return { sessionId, csrfToken, maxAgeSec: Math.floor(sessionTtlMs / 1000) };
    },
    /** Consume the one-time bootstrap token and issue a fresh authenticated session. */
    exchangeBootstrapToken(candidateToken) {
      sweep();
      if (bootstrap.consumed || bootstrap.expiresAt <= now()) return null;
      if (!safeEqualHex(candidateToken, bootstrap.token)) return null;
      bootstrap.consumed = true;
      bootstrap.token = ''; // clear immediately from memory
      const sessionId = randomBytes(32).toString('hex');
      const csrfToken = randomBytes(32).toString('hex');
      const t = now();
      sessions.set(sessionId, { csrfToken, createdAt: t, expiresAt: t + sessionTtlMs });
      return { sessionId, csrfToken, maxAgeSec: Math.floor(sessionTtlMs / 1000) };
    },
    /** Look up and extend a valid authenticated session from cookie header. */
    verifySessionCookie(cookieHeader) {
      sweep();
      const cookies = parseCookies(cookieHeader);
      const sid = cookies[SESSION_COOKIE_NAME];
      if (!sid) return null;
      // Constant-time scan over active session IDs (small count: single user desktop app)
      for (const [activeId, rec] of sessions) {
        if (safeEqualHex(sid, activeId)) {
          rec.expiresAt = now() + sessionTtlMs;
          return { sessionId: activeId, csrfToken: rec.csrfToken };
        }
      }
      return null;
    },
    /** Verify CSRF header matches the authenticated session's CSRF token. */
    verifyCsrf(session, reqHeaders) {
      if (!session) return false;
      const provided = String(reqHeaders?.[CSRF_HEADER_NAME] ?? '').trim();
      return safeEqualHex(provided, session.csrfToken);
    },
    revokeSession(sessionId) {
      if (sessionId) sessions.delete(sessionId);
    },
    sessionCount() {
      sweep();
      return sessions.size;
    },
    formatSetCookie(sessionId, maxAgeSec) {
      return `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
    },
    formatClearCookie() {
      return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
    },
  };
}

/**
 * Validate Host, Origin, and Sec-Fetch-Site strictly against loopback.
 * Defeats DNS rebinding and drive-by cross-origin requests.
 */
export function checkLoopbackRequestHeaders(headers, expectedPort = null) {
  const rawHost = String(headers?.host ?? '').trim();
  if (!rawHost || !isLoopbackHost(rawHost)) {
    return { ok: false, status: 403, reason: 'Forbidden Host header (loopback only).' };
  }
  if (expectedPort !== null && rawHost.includes(':')) {
    const portPart = rawHost.startsWith('[')
      ? rawHost.slice(rawHost.lastIndexOf(']') + 2)
      : rawHost.slice(rawHost.lastIndexOf(':') + 1);
    if (portPart && portPart !== String(expectedPort)) {
      return { ok: false, status: 403, reason: 'Host port mismatch.' };
    }
  }

  const sfs = String(headers?.['sec-fetch-site'] ?? '').trim().toLowerCase();
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
    return { ok: false, status: 403, reason: 'Cross-site request blocked by Fetch Metadata policy.' };
  }

  const rawOrigin = String(headers?.origin ?? '').trim();
  if (rawOrigin) {
    try {
      const originUrl = new URL(rawOrigin);
      if (originUrl.protocol !== 'http:') {
        return { ok: false, status: 403, reason: 'Origin scheme rejected.' };
      }
      if (!isLoopbackHost(originUrl.hostname)) {
        return { ok: false, status: 403, reason: 'Cross-origin request rejected.' };
      }
      // Also require exact normalized host + port match against Host header
      const reqHostNorm = normalizeHost(rawHost);
      const originHostNorm = normalizeHost(originUrl.hostname);
      if (reqHostNorm !== originHostNorm) {
        return { ok: false, status: 403, reason: 'Origin host does not match Host header.' };
      }
      if (expectedPort !== null && (originUrl.port || '80') !== String(expectedPort)) {
        return { ok: false, status: 403, reason: 'Origin port does not match server port.' };
      }
    } catch {
      return { ok: false, status: 403, reason: 'Malformed Origin header.' };
    }
  }

  return { ok: true, status: 200, reason: null };
}

export function buildSecurityHeaders({ isApi = false, isSandboxFrame = false } = {}) {
  const csp = isSandboxFrame
    ? "default-src 'none'; style-src 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; frame-ancestors 'self'; sandbox;"
    : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none';";
  return {
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': isSandboxFrame ? 'SAMEORIGIN' : 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    ...(isApi ? { 'Cache-Control': 'no-store, private' } : { 'Cache-Control': 'no-cache' }),
  };
}

/**
 * Simple sliding-window in-memory rate limiter for sensitive dashboard actions.
 */
export function createRateLimiter({ now = () => Date.now() } = {}) {
  /** @type {Map<string, number[]>} */
  const hits = new Map();
  return {
    allow(key, { max = 60, windowMs = 60_000 } = {}) {
      const t = now();
      const arr = (hits.get(key) ?? []).filter((ts) => t - ts < windowMs);
      if (arr.length >= max) {
        hits.set(key, arr);
        return false;
      }
      arr.push(t);
      hits.set(key, arr);
      return true;
    },
  };
}

/**
 * Read a bounded JSON object body from an IncomingMessage stream.
 */
export async function readBoundedJson(req, { maxBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  const contentLength = req.headers?.['content-length'];
  if (contentLength !== undefined && /^\d+$/.test(String(contentLength)) && Number(contentLength) > maxBytes) {
    const err = new Error(`Request body exceeds ${maxBytes} bytes.`);
    // @ts-ignore
    err.status = 413;
    throw err;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      const err = new Error(`Request body exceeds ${maxBytes} bytes.`);
      // @ts-ignore
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error('Malformed JSON request body.');
    // @ts-ignore
    err.status = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('JSON request body must be an object.');
    // @ts-ignore
    err.status = 400;
    throw err;
  }
  rejectArbitraryPathKeys(parsed);
  return parsed;
}
