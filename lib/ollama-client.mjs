/**
 * lib/ollama-client.mjs — Strict local-only Ollama HTTP client for Career Agent.
 *
 * Zero external dependencies (Node.js built-ins only).
 * Coexists alongside the legacy `ollama-eval.mjs` script without modifying it.
 *
 * Security & resource invariants:
 *   1. Defaults strictly to `http://127.0.0.1:11434` and `num_ctx: 8192`.
 *   2. Allows only exact loopback hosts (`127.0.0.1`, `localhost`, `[::1]`) over `http:`.
 *   3. Allows only exact Ollama endpoints (`/api/tags`, `/api/chat`, `/api/embed`);
 *      rejects query strings, fragments, embedded credentials, path traversal,
 *      `/v1/*`, and `/api/generate`.
 *   4. Sets `redirect: 'error'` on every fetch AND explicitly rejects 3xx responses.
 *   5. Enforces bounded response sizes (Content-Length + streaming byte counters)
 *      and per-record byte limits for NDJSON streams.
 *   6. Enforces single-flight serialization by default (`maxConcurrency: 1`) so
 *      only one request executes at a time on 8 GB VRAM / 16 GB RAM hardware.
 *   7. Supports optional explicit `think` boolean (`false` default for extraction;
 *      `true` selectable for deeper eligibility/evidence reasoning).
 *   8. Supports bounded retries ONLY on transient local failures (connection drops,
 *      HTTP 5xx, `llama-server` / CUDA crashes) for idempotent requests — NEVER
 *      retries security/config/missing-model errors and NEVER falls back to cloud.
 *   9. Supports optional local embeddings via `/api/embed` (for `nomic-embed-text`).
 *  10. Never reads `process.env`, cloud API keys, shell commands, CLIs, or tools.
 *  11. Rejects tool-call payloads (both outbound `tools` and inbound `tool_calls`).
 */

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
export const DEFAULT_OLLAMA_NUM_CTX = 8192;
export const DEFAULT_OLLAMA_TIMEOUT_MS = 300_000;
export const DEFAULT_TAGS_TIMEOUT_MS = 5_000;
export const DEFAULT_EMBED_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_MAX_RECORD_BYTES = 1 * 1024 * 1024;   // 1 MiB
export const DEFAULT_MAX_EMBED_INPUT_CHARS = 6_000;        // safe under 2,048-tok native ctx
export const DEFAULT_RETRY_DELAY_MS = 500;
export const MAX_ALLOWED_RETRIES = 2;
const MAX_ERROR_BODY_CHARS = 300;
const MAX_TIMER_MS = 2_147_483_647;

export const ALLOWED_OLLAMA_PATHS = Object.freeze({
  tags: '/api/tags',
  chat: '/api/chat',
  embed: '/api/embed',
});

const ALLOWED_PATH_SET = new Set(Object.values(ALLOWED_OLLAMA_PATHS));
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TRANSIENT_API_ERROR_RE = /llama-server process has terminated|cuda error|shared object initialization failed|temporarily unavailable|runner process/i;

export const OLLAMA_ERROR_CODES = Object.freeze({
  INVALID_CONFIG: 'OLLAMA_INVALID_CONFIG',
  NON_LOOPBACK_HOST: 'OLLAMA_NON_LOOPBACK_HOST',
  UNEXPECTED_SCHEME: 'OLLAMA_UNEXPECTED_SCHEME',
  UNEXPECTED_PATH: 'OLLAMA_UNEXPECTED_PATH',
  REDIRECT_BLOCKED: 'OLLAMA_REDIRECT_BLOCKED',
  CONNECTION_FAILED: 'OLLAMA_CONNECTION_FAILED',
  TIMEOUT: 'OLLAMA_TIMEOUT',
  HTTP_ERROR: 'OLLAMA_HTTP_ERROR',
  MODEL_NOT_FOUND: 'OLLAMA_MODEL_NOT_FOUND',
  API_ERROR: 'OLLAMA_API_ERROR',
  INVALID_JSON: 'OLLAMA_INVALID_JSON',
  SCHEMA_VALIDATION_ERROR: 'OLLAMA_SCHEMA_VALIDATION_ERROR',
  RESPONSE_TOO_LARGE: 'OLLAMA_RESPONSE_TOO_LARGE',
  UNSUPPORTED_TOOL_CALL: 'OLLAMA_UNSUPPORTED_TOOL_CALL',
  INCOMPLETE_RESPONSE: 'OLLAMA_INCOMPLETE_RESPONSE',
  EMPTY_RESPONSE: 'OLLAMA_EMPTY_RESPONSE',
  PRIVACY_BLOCKED: 'OLLAMA_PRIVACY_BLOCKED',
});

export class OllamaClientError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ status?: number, cause?: unknown, retryable?: boolean }} [meta]
   */
  constructor(code, message, meta = {}) {
    super(message, meta.cause !== undefined ? { cause: meta.cause } : undefined);
    this.name = 'OllamaClientError';
    this.code = code;
    if (typeof meta.status === 'number') this.status = meta.status;
    this.retryable = Boolean(meta.retryable);
  }
}

function assertPositiveSafeInt(value, label, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_CONFIG,
      `Invalid ${label}: expected an integer between 1 and ${max}.`,
    );
  }
  return value;
}

function assertNonNegativeSafeInt(value, label, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_CONFIG,
      `Invalid ${label}: expected an integer between 0 and ${max}.`,
    );
  }
  return value;
}

function assertModelName(model) {
  if (typeof model !== 'string') {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_CONFIG,
      'Model name is required and must be a non-empty string.',
    );
  }
  const trimmed = model.trim();
  if (!trimmed || trimmed !== model || CONTROL_CHARS.test(trimmed) || /\s/.test(trimmed)) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_CONFIG,
      'Invalid model name: must be non-empty with no whitespace or control characters.',
    );
  }
  return trimmed;
}

function validateKeepAlive(keepAlive) {
  if (keepAlive === undefined) return undefined;
  if (typeof keepAlive === 'number' && Number.isFinite(keepAlive) && keepAlive >= 0) {
    return keepAlive;
  }
  if (typeof keepAlive === 'string' && /^\d+[smh]?$/.test(keepAlive.trim())) {
    return keepAlive.trim();
  }
  throw new OllamaClientError(
    OLLAMA_ERROR_CODES.INVALID_CONFIG,
    'keepAlive must be a non-negative number (seconds) or duration string like "5m" / "0".',
  );
}

/**
 * Validate and normalize a strict local-only Ollama base URL.
 */
export function validateOllamaBaseUrl(rawBaseUrl = DEFAULT_OLLAMA_BASE_URL) {
  if (typeof rawBaseUrl !== 'string') {
    throw new OllamaClientError(OLLAMA_ERROR_CODES.INVALID_CONFIG, 'Ollama baseUrl must be a string.');
  }
  const trimmed = rawBaseUrl.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_CONFIG,
      'Ollama baseUrl must be a non-empty URL without control characters.',
    );
  }
  if (trimmed.includes('\\') || trimmed.includes('%') || trimmed.includes('..')) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
      'Ollama baseUrl must not contain backslashes, percent-encoding, or traversal segments.',
    );
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new OllamaClientError(OLLAMA_ERROR_CODES.INVALID_CONFIG, `Invalid Ollama baseUrl: ${trimmed}`, { cause });
  }

  if (parsed.protocol !== 'http:') {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.UNEXPECTED_SCHEME,
      `Refusing non-http scheme "${parsed.protocol}" for local Ollama endpoint.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_CONFIG,
      'Refusing Ollama baseUrl with embedded credentials.',
    );
  }
  if (parsed.search || parsed.hash) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
      'Refusing Ollama baseUrl with query string or fragment.',
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.NON_LOOPBACK_HOST,
      `Refusing non-loopback Ollama host "${hostname}". Only 127.0.0.1, localhost, and [::1] are permitted.`,
    );
  }

  if (parsed.pathname !== '/') {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
      `Refusing unexpected path "${parsed.pathname}" in Ollama baseUrl. Base URL must be an origin only.`,
    );
  }

  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new OllamaClientError(OLLAMA_ERROR_CODES.INVALID_CONFIG, `Invalid Ollama port in baseUrl: ${parsed.port}`);
  }

  return parsed.origin;
}

export function assertAllowedOllamaPath(pathname) {
  if (typeof pathname !== 'string' || !ALLOWED_PATH_SET.has(pathname)) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
      `Refusing unexpected Ollama path "${String(pathname)}". Allowed paths: ${[...ALLOWED_PATH_SET].join(', ')}.`,
    );
  }
  return pathname;
}

export function buildOllamaEndpoint(baseUrl, pathname) {
  const origin = validateOllamaBaseUrl(baseUrl);
  const safePath = assertAllowedOllamaPath(pathname);
  return `${origin}${safePath}`;
}

function validateMessages(messages, { allowEmpty = false } = {}) {
  if (!Array.isArray(messages) || (!allowEmpty && messages.length === 0)) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_CONFIG,
      'chat() requires a non-empty messages array.',
    );
  }
  return messages.map((msg, i) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      throw new OllamaClientError(OLLAMA_ERROR_CODES.INVALID_CONFIG, `messages[${i}] must be an object.`);
    }
    if (msg.tool_calls !== undefined || msg.tool_call_id !== undefined) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.UNSUPPORTED_TOOL_CALL,
        'Tool messages are disabled in the local-only Ollama client.',
      );
    }
    if (!ALLOWED_ROLES.has(msg.role)) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.INVALID_CONFIG,
        `messages[${i}].role must be one of system, user, or assistant.`,
      );
    }
    if (typeof msg.content !== 'string') {
      throw new OllamaClientError(OLLAMA_ERROR_CODES.INVALID_CONFIG, `messages[${i}].content must be a string.`);
    }
    return { role: msg.role, content: msg.content };
  });
}

function validateFormat(format) {
  if (format === undefined || format === null) return undefined;
  if (format === 'json') return 'json';
  if (typeof format === 'object' && !Array.isArray(format)) {
    try {
      JSON.parse(JSON.stringify(format));
    } catch (cause) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.INVALID_CONFIG,
        'format schema must be a plain JSON-serializable object.',
        { cause },
      );
    }
    return format;
  }
  throw new OllamaClientError(
    OLLAMA_ERROR_CODES.INVALID_CONFIG,
    'format must be "json" or a JSON Schema object.',
  );
}

function isTimeoutError(err) {
  return err?.name === 'TimeoutError'
    || err?.name === 'AbortError'
    || err?.code === 'UND_ERR_HEADERS_TIMEOUT'
    || err?.code === 'UND_ERR_BODY_TIMEOUT';
}

function isRedirectError(err) {
  const msg = String(err?.message || '').toLowerCase();
  const causeMsg = String(err?.cause?.message || '').toLowerCase();
  return msg.includes('redirect') || causeMsg.includes('redirect');
}

function classifyFetchError(err, endpoint, timeoutMs) {
  if (err instanceof OllamaClientError) return err;
  if (isTimeoutError(err)) {
    return new OllamaClientError(
      OLLAMA_ERROR_CODES.TIMEOUT,
      `Ollama request to ${endpoint} timed out after ${timeoutMs}ms.`,
      { cause: err, retryable: false },
    );
  }
  if (isRedirectError(err)) {
    return new OllamaClientError(
      OLLAMA_ERROR_CODES.REDIRECT_BLOCKED,
      `Ollama request to ${endpoint} attempted a redirect, which is forbidden.`,
      { cause: err, retryable: false },
    );
  }
  return new OllamaClientError(
    OLLAMA_ERROR_CODES.CONNECTION_FAILED,
    `Failed to connect to local Ollama at ${endpoint}: ${err?.message || String(err)}`,
    { cause: err, retryable: true },
  );
}

function assertNotRedirectResponse(res, endpoint) {
  if (res.status >= 300 && res.status <= 399) {
    res.body?.cancel?.().catch(() => {});
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.REDIRECT_BLOCKED,
      `Ollama endpoint ${endpoint} returned HTTP ${res.status} redirect, which is forbidden.`,
      { status: res.status, retryable: false },
    );
  }
}

function checkDeclaredContentLength(res, maxBytes) {
  const raw = res.headers?.get?.('content-length');
  if (!raw) return;
  const declared = Number(raw);
  if (Number.isFinite(declared) && declared > maxBytes) {
    res.body?.cancel?.().catch(() => {});
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.RESPONSE_TOO_LARGE,
      `Ollama response Content-Length (${declared} bytes) exceeds limit (${maxBytes} bytes).`,
      { retryable: false },
    );
  }
}

function toUint8Array(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new OllamaClientError(
    OLLAMA_ERROR_CODES.INVALID_JSON,
    'Unexpected non-byte chunk received from Ollama response stream.',
  );
}

async function readBoundedText(res, maxBytes, endpoint, timeoutMs) {
  checkDeclaredContentLength(res, maxBytes);

  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = typeof res.text === 'function' ? await res.text() : '';
    const byteLen = new TextEncoder().encode(text).byteLength;
    if (byteLen > maxBytes) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.RESPONSE_TOO_LARGE,
        `Ollama response (${byteLen} bytes) exceeds limit (${maxBytes} bytes).`,
      );
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value === null) continue;
      const bytes = toUint8Array(value);
      total += bytes.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.RESPONSE_TOO_LARGE,
          `Ollama response exceeded ${maxBytes} bytes.`,
        );
      }
      chunks.push(bytes);
    }
  } catch (err) {
    throw classifyFetchError(err, endpoint, timeoutMs);
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }

  const joined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    joined.set(c, offset);
    offset += c.byteLength;
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(joined);
  } catch (cause) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_JSON,
      'Ollama response contained invalid UTF-8 bytes.',
      { cause },
    );
  }
}

function parseUsage(obj) {
  if (
    Number.isFinite(obj?.prompt_eval_count) && obj.prompt_eval_count >= 0 &&
    Number.isFinite(obj?.eval_count) && obj.eval_count >= 0
  ) {
    return {
      promptTokens: obj.prompt_eval_count,
      completionTokens: obj.eval_count,
      totalTokens: obj.prompt_eval_count + obj.eval_count,
    };
  }
  return null;
}

function parseJsonStrict(text, contextLabel) {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_JSON,
      `Invalid JSON in ${contextLabel}: ${cause.message}`,
      { cause },
    );
  }
}

function assertNoErrorField(obj, modelName) {
  if (obj && obj.error) {
    const msg = String(obj.error).slice(0, MAX_ERROR_BODY_CHARS);
    if (/model\b.*not found/i.test(msg)) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.MODEL_NOT_FOUND,
        `Ollama model "${modelName}" is not available locally: ${msg}`,
        { retryable: false },
      );
    }
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.API_ERROR,
      `Ollama returned error: ${msg}`,
      { retryable: TRANSIENT_API_ERROR_RE.test(msg) },
    );
  }
}

async function consumeNdjsonChatStream(res, { endpoint, modelName, timeoutMs, maxResponseBytes, maxRecordBytes }) {
  checkDeclaredContentLength(res, maxResponseBytes);

  if (!res.body || typeof res.body.getReader !== 'function') {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_JSON,
      'Expected a readable stream body from Ollama /api/chat.',
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let totalBytes = 0;
  let lineChunks = [];
  let lineBytes = 0;
  let textAcc = '';
  let thinkingChars = 0;
  let completed = false;
  let doneReason = null;
  let usage = null;

  const flushLine = (rawBytes) => {
    let decoded;
    try {
      decoded = decoder.decode(rawBytes, { stream: false });
    } catch (cause) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.INVALID_JSON,
        'Ollama stream contained invalid UTF-8 bytes.',
        { cause },
      );
    }
    if (!decoded.trim()) return;

    const obj = parseJsonStrict(decoded, 'Ollama NDJSON stream');
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.INVALID_JSON,
        'Ollama NDJSON record must be a JSON object.',
      );
    }
    assertNoErrorField(obj, modelName);
    if (completed) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.INCOMPLETE_RESPONSE,
        'Unexpected trailing NDJSON record after done:true.',
      );
    }
    if (Array.isArray(obj.message?.tool_calls) && obj.message.tool_calls.length > 0) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.UNSUPPORTED_TOOL_CALL,
        'Ollama returned unsupported tool_calls; tool execution is disabled.',
      );
    }
    if (typeof obj.message?.thinking === 'string') {
      thinkingChars += obj.message.thinking.length;
    }
    if (typeof obj.message?.content === 'string') {
      textAcc += obj.message.content;
    }
    if (obj.done === true) {
      doneReason = typeof obj.done_reason === 'string' ? obj.done_reason : null;
      if (doneReason && doneReason !== 'stop') {
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.INCOMPLETE_RESPONSE,
          `Ollama response did not finish cleanly (done_reason="${doneReason}").`,
        );
      }
      completed = true;
      usage = parseUsage(obj);
    }
  };

  const joinLineChunks = () => {
    const out = new Uint8Array(lineBytes);
    let offset = 0;
    for (const part of lineChunks) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    lineChunks = [];
    lineBytes = 0;
    return out;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value === null) continue;
      const bytes = toUint8Array(value);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxResponseBytes) {
        await reader.cancel().catch(() => {});
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.RESPONSE_TOO_LARGE,
          `Ollama stream exceeded ${maxResponseBytes} bytes.`,
        );
      }

      let start = 0;
      for (;;) {
        const nl = bytes.indexOf(0x0a, start);
        if (nl === -1) {
          const slice = bytes.subarray(start);
          if (slice.byteLength > 0) {
            lineBytes += slice.byteLength;
            if (lineBytes > maxRecordBytes) {
              await reader.cancel().catch(() => {});
              throw new OllamaClientError(
                OLLAMA_ERROR_CODES.RESPONSE_TOO_LARGE,
                `Ollama NDJSON record exceeded ${maxRecordBytes} bytes.`,
              );
            }
            lineChunks.push(slice.slice());
          }
          break;
        }
        const slice = bytes.subarray(start, nl);
        lineBytes += slice.byteLength;
        if (lineBytes > maxRecordBytes) {
          await reader.cancel().catch(() => {});
          throw new OllamaClientError(
            OLLAMA_ERROR_CODES.RESPONSE_TOO_LARGE,
            `Ollama NDJSON record exceeded ${maxRecordBytes} bytes.`,
          );
        }
        if (slice.byteLength > 0) lineChunks.push(slice.slice());
        flushLine(joinLineChunks());
        start = nl + 1;
      }
    }
  } catch (err) {
    if (err instanceof OllamaClientError) throw err;
    throw classifyFetchError(err, endpoint, timeoutMs);
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }

  if (lineBytes > 0) flushLine(joinLineChunks());

  if (!completed) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INCOMPLETE_RESPONSE,
      'Ollama stream ended before done:true.',
    );
  }

  return { text: textAcc, thinkingChars, doneReason, usage };
}

async function consumeNonStreamingChat(res, { endpoint, modelName, timeoutMs, maxResponseBytes }) {
  const rawText = await readBoundedText(res, maxResponseBytes, endpoint, timeoutMs);
  const obj = parseJsonStrict(rawText, 'Ollama /api/chat response');
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INVALID_JSON,
      'Ollama /api/chat response must be a JSON object.',
    );
  }
  assertNoErrorField(obj, modelName);
  if (Array.isArray(obj.message?.tool_calls) && obj.message.tool_calls.length > 0) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.UNSUPPORTED_TOOL_CALL,
      'Ollama returned unsupported tool_calls; tool execution is disabled.',
    );
  }
  if (obj.done !== true) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INCOMPLETE_RESPONSE,
      'Ollama non-streaming response missing done:true.',
    );
  }
  const doneReason = typeof obj.done_reason === 'string' ? obj.done_reason : null;
  if (doneReason && doneReason !== 'stop') {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.INCOMPLETE_RESPONSE,
      `Ollama response did not finish cleanly (done_reason="${doneReason}").`,
    );
  }
  const content = typeof obj.message?.content === 'string' ? obj.message.content : '';
  const thinkingChars = typeof obj.message?.thinking === 'string' ? obj.message.thinking.length : 0;
  return { text: content, thinkingChars, doneReason, usage: parseUsage(obj) };
}

async function handleHttpError(res, endpoint, modelName, timeoutMs) {
  let snippet = '';
  try {
    const body = await readBoundedText(res, 64 * 1024, endpoint, timeoutMs);
    snippet = body.slice(0, MAX_ERROR_BODY_CHARS).replace(CONTROL_CHARS, ' ');
  } catch {
    snippet = '';
  }

  if (res.status === 404 && modelName) {
    throw new OllamaClientError(
      OLLAMA_ERROR_CODES.MODEL_NOT_FOUND,
      `Ollama model "${modelName}" not found (HTTP 404).${snippet ? ` ${snippet}` : ''}`,
      { status: 404, retryable: false },
    );
  }
  const retryable = res.status >= 500 || TRANSIENT_API_ERROR_RE.test(snippet);
  throw new OllamaClientError(
    OLLAMA_ERROR_CODES.HTTP_ERROR,
    `Ollama returned HTTP ${res.status}.${snippet ? ` ${snippet}` : ''}`,
    { status: res.status, retryable },
  );
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Simple single-flight mutex keeping concurrent local inference strictly bounded.
 */
function createSemaphore(limit) {
  let active = 0;
  const queue = [];
  return async (fn) => {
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
 * Create a strict local-only Ollama client instance.
 *
 * @param {{
 *   baseUrl?: string,
 *   model?: string,
 *   numCtx?: number,
 *   timeoutMs?: number,
 *   tagsTimeoutMs?: number,
 *   embedTimeoutMs?: number,
 *   maxResponseBytes?: number,
 *   maxRecordBytes?: number,
 *   maxConcurrency?: number,
 *   retryDelayMs?: number,
 *   fetchImpl?: typeof fetch,
 *   assertAllowed?: (endpoint: string, serializedBody: string) => void,
 * }} [config]
 */
export function createOllamaClient(config = {}) {
  const baseUrl = validateOllamaBaseUrl(config.baseUrl ?? DEFAULT_OLLAMA_BASE_URL);
  const defaultModel = config.model !== undefined ? assertModelName(config.model) : null;
  const defaultNumCtx = assertPositiveSafeInt(config.numCtx ?? DEFAULT_OLLAMA_NUM_CTX, 'numCtx');
  const defaultTimeoutMs = assertPositiveSafeInt(
    config.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS,
    'timeoutMs',
    MAX_TIMER_MS,
  );
  const defaultTagsTimeoutMs = assertPositiveSafeInt(
    config.tagsTimeoutMs ?? DEFAULT_TAGS_TIMEOUT_MS,
    'tagsTimeoutMs',
    MAX_TIMER_MS,
  );
  const defaultEmbedTimeoutMs = assertPositiveSafeInt(
    config.embedTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS,
    'embedTimeoutMs',
    MAX_TIMER_MS,
  );
  const defaultMaxResponseBytes = assertPositiveSafeInt(
    config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    'maxResponseBytes',
  );
  const defaultMaxRecordBytes = assertPositiveSafeInt(
    config.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES,
    'maxRecordBytes',
  );
  const maxConcurrency = assertPositiveSafeInt(config.maxConcurrency ?? 1, 'maxConcurrency', 4);
  const retryDelayMs = assertNonNegativeSafeInt(config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS, 'retryDelayMs', 10_000);
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new OllamaClientError(OLLAMA_ERROR_CODES.INVALID_CONFIG, 'A fetch implementation is required.');
  }
  const assertAllowed = config.assertAllowed ?? null;
  if (assertAllowed !== null && typeof assertAllowed !== 'function') {
    throw new OllamaClientError(OLLAMA_ERROR_CODES.INVALID_CONFIG, 'assertAllowed must be a function when provided.');
  }

  const runExclusive = createSemaphore(maxConcurrency);

  async function withBoundedRetry(fn, { maxRetries = 0, allowRetry = false }) {
    const capped = assertNonNegativeSafeInt(maxRetries, 'maxRetries', MAX_ALLOWED_RETRIES);
    const limit = allowRetry ? capped : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn(attempt);
      } catch (err) {
        const retryable = err instanceof OllamaClientError && err.retryable === true;
        if (!retryable || attempt >= limit) throw err;
        if (retryDelayMs > 0) await sleepMs(retryDelayMs * (attempt + 1));
      }
    }
  }

  /**
   * Fetch installed local models from `GET /api/tags`.
   */
  async function listModels(opts = {}) {
    const timeoutMs = assertPositiveSafeInt(opts.timeoutMs ?? defaultTagsTimeoutMs, 'timeoutMs', MAX_TIMER_MS);
    const maxResponseBytes = assertPositiveSafeInt(opts.maxResponseBytes ?? defaultMaxResponseBytes, 'maxResponseBytes');
    const maxRetries = opts.maxRetries ?? 1;
    const endpoint = buildOllamaEndpoint(baseUrl, opts.path ?? ALLOWED_OLLAMA_PATHS.tags);

    return runExclusive(() => withBoundedRetry(async () => {
      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw classifyFetchError(err, endpoint, timeoutMs);
      }

      assertNotRedirectResponse(res, endpoint);
      if (!res.ok) await handleHttpError(res, endpoint, null, timeoutMs);

      const rawText = await readBoundedText(res, maxResponseBytes, endpoint, timeoutMs);
      const obj = parseJsonStrict(rawText, 'Ollama /api/tags response');
      if (!obj || typeof obj !== 'object' || !Array.isArray(obj.models)) {
        throw new OllamaClientError(OLLAMA_ERROR_CODES.INVALID_JSON, 'Ollama /api/tags response missing models array.');
      }

      const models = obj.models
        .filter((m) => m && typeof m.name === 'string')
        .map((m) => ({
          name: m.name,
          size: Number.isFinite(m.size) ? m.size : null,
          modifiedAt: typeof m.modified_at === 'string' ? m.modified_at : null,
        }));

      return { models, endpoint };
    }, { maxRetries, allowRetry: true }));
  }

  /**
   * Check whether a specific model is present on the local Ollama server.
   */
  async function checkModel(model = defaultModel, opts = {}) {
    const modelName = assertModelName(model);
    const { models, endpoint } = await listModels(opts);
    const names = models.map((m) => m.name);
    const exact = names.find((n) => n === modelName);
    const latestFallback = !modelName.includes(':')
      ? names.find((n) => n === `${modelName}:latest`)
      : undefined;
    const matchedName = exact ?? latestFallback ?? null;
    return {
      available: matchedName !== null,
      requestedModel: modelName,
      matchedName,
      availableModels: names,
      endpoint,
    };
  }

  /**
   * Send a chat completion request to `POST /api/chat`.
   * Zero tools, zero cloud fallback, zero shell execution.
   */
  async function chat(opts = {}) {
    if (opts.tools !== undefined || opts.tool_choice !== undefined || opts.functions !== undefined) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.UNSUPPORTED_TOOL_CALL,
        'Tool calling is disabled in the local-only Ollama client.',
      );
    }
    if (opts.think !== undefined && typeof opts.think !== 'boolean') {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.INVALID_CONFIG,
        'think must be a boolean when provided.',
      );
    }

    const modelName = assertModelName(opts.model ?? defaultModel);
    const numCtx = assertPositiveSafeInt(opts.numCtx ?? defaultNumCtx, 'numCtx');
    const timeoutMs = assertPositiveSafeInt(opts.timeoutMs ?? defaultTimeoutMs, 'timeoutMs', MAX_TIMER_MS);
    const maxResponseBytes = assertPositiveSafeInt(opts.maxResponseBytes ?? defaultMaxResponseBytes, 'maxResponseBytes');
    const maxRecordBytes = assertPositiveSafeInt(opts.maxRecordBytes ?? defaultMaxRecordBytes, 'maxRecordBytes');
    const messages = validateMessages(opts.messages);
    const format = validateFormat(opts.format);
    const stream = opts.stream !== false;
    const keepAlive = validateKeepAlive(opts.keepAlive);
    const endpoint = buildOllamaEndpoint(baseUrl, opts.path ?? ALLOWED_OLLAMA_PATHS.chat);

    const generationOptions = { num_ctx: numCtx };
    if (opts.temperature !== undefined) {
      if (typeof opts.temperature !== 'number' || !Number.isFinite(opts.temperature) || opts.temperature < 0 || opts.temperature > 2) {
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.INVALID_CONFIG,
          'temperature must be a finite number between 0 and 2.',
        );
      }
      generationOptions.temperature = opts.temperature;
    }
    if (opts.maxTokens !== undefined) {
      generationOptions.num_predict = assertPositiveSafeInt(opts.maxTokens, 'maxTokens');
    }

    const payload = {
      model: modelName,
      messages,
      stream,
      options: generationOptions,
      ...(opts.think !== undefined ? { think: opts.think } : {}),
      ...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}),
      ...(format !== undefined ? { format } : {}),
    };
    const serializedBody = JSON.stringify(payload);

    if (assertAllowed) {
      try {
        assertAllowed(endpoint, serializedBody);
      } catch (cause) {
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.PRIVACY_BLOCKED,
          `Privacy guard blocked outbound local Ollama request: ${cause?.message || String(cause)}`,
          { cause },
        );
      }
    }

    // Retry ONLY when explicitly marked idempotent (or deterministic temperature===0) AND maxRetries > 0.
    const allowRetry = opts.idempotent === true || opts.temperature === 0;
    const maxRetries = opts.maxRetries ?? 0;

    return runExclusive(() => withBoundedRetry(async (attempt) => {
      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: serializedBody,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw classifyFetchError(err, endpoint, timeoutMs);
      }

      assertNotRedirectResponse(res, endpoint);
      if (!res.ok) await handleHttpError(res, endpoint, modelName, timeoutMs);

      const result = stream
        ? await consumeNdjsonChatStream(res, { endpoint, modelName, timeoutMs, maxResponseBytes, maxRecordBytes })
        : await consumeNonStreamingChat(res, { endpoint, modelName, timeoutMs, maxResponseBytes });

      const text = result.text.trim();
      if (!text) {
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.EMPTY_RESPONSE,
          `Ollama model "${modelName}" returned an empty response.`,
        );
      }

      let parsed = null;
      if (format !== undefined) {
        parsed = parseJsonStrict(text, 'structured Ollama JSON output');
        if (typeof opts.validateJson === 'function') {
          const check = opts.validateJson(parsed);
          if (check === false || (check && typeof check === 'object' && check.ok === false)) {
            const reason = (check && typeof check === 'object' && check.error) ? `: ${check.error}` : '';
            throw new OllamaClientError(
              OLLAMA_ERROR_CODES.SCHEMA_VALIDATION_ERROR,
              `Structured Ollama output failed validation${reason}`,
            );
          }
        }
      }

      return {
        model: modelName,
        text,
        parsed,
        thinkingChars: result.thinkingChars,
        usage: result.usage,
        doneReason: result.doneReason,
        attempts: attempt + 1,
        endpoint,
      };
    }, { maxRetries, allowRetry }));
  }

  /**
   * Generate local embeddings via `POST /api/embed` (e.g., `nomic-embed-text:latest`).
   */
  async function embed(opts = {}) {
    const modelName = assertModelName(opts.model ?? defaultModel);
    const timeoutMs = assertPositiveSafeInt(opts.timeoutMs ?? defaultEmbedTimeoutMs, 'timeoutMs', MAX_TIMER_MS);
    const maxResponseBytes = assertPositiveSafeInt(opts.maxResponseBytes ?? defaultMaxResponseBytes, 'maxResponseBytes');
    const maxInputChars = assertPositiveSafeInt(opts.maxInputChars ?? DEFAULT_MAX_EMBED_INPUT_CHARS, 'maxInputChars');
    const keepAlive = validateKeepAlive(opts.keepAlive);
    const endpoint = buildOllamaEndpoint(baseUrl, opts.path ?? ALLOWED_OLLAMA_PATHS.embed);

    const inputs = Array.isArray(opts.input) ? opts.input : [opts.input];
    if (inputs.length === 0 || inputs.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new OllamaClientError(
        OLLAMA_ERROR_CODES.INVALID_CONFIG,
        'embed() requires a non-empty string or array of non-empty strings.',
      );
    }
    for (let i = 0; i < inputs.length; i++) {
      if (inputs[i].length > maxInputChars) {
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.INVALID_CONFIG,
          `embed() input[${i}] length (${inputs[i].length}) exceeds maxInputChars (${maxInputChars}). Chunk input first.`,
        );
      }
    }

    const payload = {
      model: modelName,
      input: Array.isArray(opts.input) ? inputs : inputs[0],
      ...(opts.truncate !== undefined ? { truncate: Boolean(opts.truncate) } : {}),
      ...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}),
    };
    const serializedBody = JSON.stringify(payload);

    if (assertAllowed) {
      try {
        assertAllowed(endpoint, serializedBody);
      } catch (cause) {
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.PRIVACY_BLOCKED,
          `Privacy guard blocked outbound local Ollama embed request: ${cause?.message || String(cause)}`,
          { cause },
        );
      }
    }

    return runExclusive(() => withBoundedRetry(async (attempt) => {
      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: serializedBody,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw classifyFetchError(err, endpoint, timeoutMs);
      }

      assertNotRedirectResponse(res, endpoint);
      if (!res.ok) await handleHttpError(res, endpoint, modelName, timeoutMs);

      const rawText = await readBoundedText(res, maxResponseBytes, endpoint, timeoutMs);
      const obj = parseJsonStrict(rawText, 'Ollama /api/embed response');
      assertNoErrorField(obj, modelName);

      if (!Array.isArray(obj?.embeddings) || obj.embeddings.length !== inputs.length) {
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.INVALID_JSON,
          'Ollama /api/embed response missing matching embeddings array.',
        );
      }
      const dims = obj.embeddings[0]?.length;
      if (!Number.isInteger(dims) || dims <= 0 || !obj.embeddings.every((v) => Array.isArray(v) && v.length === dims)) {
        throw new OllamaClientError(
          OLLAMA_ERROR_CODES.INVALID_JSON,
          'Ollama /api/embed returned inconsistent or empty embedding vectors.',
        );
      }

      return {
        model: modelName,
        embeddings: obj.embeddings,
        dimensions: dims,
        promptTokens: Number.isFinite(obj.prompt_eval_count) ? obj.prompt_eval_count : null,
        attempts: attempt + 1,
        endpoint,
      };
    }, { maxRetries: opts.maxRetries ?? 1, allowRetry: true }));
  }

  /**
   * Explicitly ask Ollama to unload a model from VRAM/RAM (`keep_alive: 0`).
   * Best-effort cleanup helper to keep memory usage bounded on 8 GB VRAM laptops.
   */
  async function unloadModel(model = defaultModel) {
    const modelName = assertModelName(model);
    const endpoint = buildOllamaEndpoint(baseUrl, ALLOWED_OLLAMA_PATHS.chat);
    return runExclusive(async () => {
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ model: modelName, messages: [], keep_alive: 0, stream: false }),
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        });
        await res.text().catch(() => {});
        return res.ok;
      } catch {
        return false;
      }
    });
  }

  return Object.freeze({
    baseUrl,
    defaultModel,
    defaultNumCtx,
    defaultTimeoutMs,
    maxConcurrency,
    listModels,
    checkModel,
    chat,
    embed,
    unloadModel,
  });
}
