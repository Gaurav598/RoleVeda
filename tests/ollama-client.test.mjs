import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  ALLOWED_OLLAMA_PATHS,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OLLAMA_NUM_CTX,
  OLLAMA_ERROR_CODES,
  OllamaClientError,
  assertAllowedOllamaPath,
  buildOllamaEndpoint,
  createOllamaClient,
  validateOllamaBaseUrl,
} from '../lib/ollama-client.mjs';

/**
 * Helper: spin up a temporary loopback mock server on 127.0.0.1:0.
 */
async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, port, server });
  } finally {
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
}

/**
 * Helper: build a ReadableStream from string chunks.
 */
function streamFromStrings(parts) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(enc.encode(p));
      controller.close();
    },
  });
}

describe('validateOllamaBaseUrl & endpoint guards', () => {
  it('defaults strictly to http://127.0.0.1:11434', () => {
    assert.equal(DEFAULT_OLLAMA_BASE_URL, 'http://127.0.0.1:11434');
    assert.equal(validateOllamaBaseUrl(), 'http://127.0.0.1:11434');
    assert.equal(validateOllamaBaseUrl('http://localhost:11434'), 'http://localhost:11434');
    assert.equal(validateOllamaBaseUrl('http://[::1]:11434'), 'http://[::1]:11434');
  });

  it('rejects remote hosts, IP tricks, and 0.0.0.0', () => {
    const badHosts = [
      'http://api.openai.com',
      'http://example.com:11434',
      'http://192.168.1.10:11434',
      'http://10.0.0.1:11434',
      'http://169.254.169.254:11434',
      'http://0.0.0.0:11434',
      'http://127.0.0.2:11434',
      'http://localhost.:11434',
      'http://localhost.evil.com:11434',
      'http://[::ffff:127.0.0.1]:11434',
    ];
    for (const url of badHosts) {
      assert.throws(
        () => validateOllamaBaseUrl(url),
        (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.NON_LOOPBACK_HOST,
        `Expected NON_LOOPBACK_HOST for ${url}`,
      );
    }
  });

  it('rejects non-http schemes, embedded credentials, query strings, fragments, and base paths', () => {
    assert.throws(
      () => validateOllamaBaseUrl('https://127.0.0.1:11434'),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNEXPECTED_SCHEME,
    );
    assert.throws(
      () => validateOllamaBaseUrl('file:///etc/passwd'),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNEXPECTED_SCHEME,
    );
    assert.throws(
      () => validateOllamaBaseUrl('http://user:pass@127.0.0.1:11434'),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_CONFIG,
    );
    assert.throws(
      () => validateOllamaBaseUrl('http://127.0.0.1:11434/v1'),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
    );
    assert.throws(
      () => validateOllamaBaseUrl('http://127.0.0.1:11434?x=1'),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
    );
    assert.throws(
      () => validateOllamaBaseUrl('http://127.0.0.1:11434#frag'),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
    );
    assert.throws(
      () => validateOllamaBaseUrl('http://127.0.0.1:11434/api/../api'),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
    );
    assert.throws(
      () => validateOllamaBaseUrl('http://127.0.0.1:11434/%2e%2e'),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
    );
  });

  it('rejects unexpected API paths strictly', () => {
    assert.equal(assertAllowedOllamaPath(ALLOWED_OLLAMA_PATHS.tags), '/api/tags');
    assert.equal(assertAllowedOllamaPath(ALLOWED_OLLAMA_PATHS.chat), '/api/chat');
    assert.equal(assertAllowedOllamaPath(ALLOWED_OLLAMA_PATHS.embed), '/api/embed');
    for (const bad of ['/v1/chat/completions', '/api/generate', '/api/pull', '/api/delete', '/api/chat?x=1', '/api/../tags', '']) {
      assert.throws(
        () => buildOllamaEndpoint(DEFAULT_OLLAMA_BASE_URL, bad),
        (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNEXPECTED_PATH,
        `Expected UNEXPECTED_PATH for ${bad}`,
      );
    }
  });
});

describe('createOllamaClient — valid local requests', () => {
  it('lists local models and checks availability via /api/tags', async () => {
    await withMockServer((req, res) => {
      assert.equal(req.method, 'GET');
      assert.equal(req.url, '/api/tags');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          { name: 'qwen2.5:14b', size: 9_000_000_000, modified_at: '2026-12-01T00:00:00Z' },
          { name: 'llama3.3:latest', size: 40_000_000_000, modified_at: '2026-12-02T00:00:00Z' },
        ],
      }));
    }, async ({ baseUrl }) => {
      const client = createOllamaClient({ baseUrl, model: 'qwen2.5:14b' });
      const listed = await client.listModels();
      assert.equal(listed.models.length, 2);
      assert.equal(listed.models[0].name, 'qwen2.5:14b');

      const exact = await client.checkModel('qwen2.5:14b');
      assert.equal(exact.available, true);
      assert.equal(exact.matchedName, 'qwen2.5:14b');

      const latest = await client.checkModel('llama3.3');
      assert.equal(latest.available, true);
      assert.equal(latest.matchedName, 'llama3.3:latest');

      const missing = await client.checkModel('nonexistent:7b');
      assert.equal(missing.available, false);
      assert.equal(missing.matchedName, null);
    });
  });

  it('sends streaming NDJSON /api/chat with configurable model, num_ctx, and multi-byte safety', async () => {
    let seenBody = null;
    await withMockServer(async (req, res) => {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/api/chat');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      seenBody = JSON.parse(Buffer.concat(chunks).toString('utf-8'));

      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const line1 = Buffer.from(JSON.stringify({ message: { role: 'assistant', content: 'Hello ' }, done: false }) + '\n', 'utf-8');
      const line2 = Buffer.from(JSON.stringify({ message: { role: 'assistant', content: '🌍!' }, done: false }) + '\n', 'utf-8');
      const line3 = Buffer.from(JSON.stringify({
        message: { role: 'assistant', content: '' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 42,
        eval_count: 7,
      }) + '\n', 'utf-8');
      // Split right inside the 4-byte emoji UTF-8 sequence.
      const combined = Buffer.concat([line1, line2, line3]);
      const emojiByte = combined.indexOf(0xf0);
      res.write(combined.subarray(0, emojiByte + 2));
      setTimeout(() => res.end(combined.subarray(emojiByte + 2)), 5);
    }, async ({ baseUrl }) => {
      const client = createOllamaClient({ baseUrl, model: 'qwen2.5:14b', numCtx: 16384 });
      const res = await client.chat({
        messages: [
          { role: 'system', content: 'Evaluate locally.' },
          { role: 'user', content: 'Test prompt.' },
        ],
        temperature: 0.2,
        maxTokens: 512,
      });

      assert.equal(seenBody.model, 'qwen2.5:14b');
      assert.equal(seenBody.stream, true);
      assert.equal(seenBody.options.num_ctx, 16384);
      assert.equal(seenBody.options.temperature, 0.2);
      assert.equal(seenBody.options.num_predict, 512);
      assert.equal(seenBody.tools, undefined);

      assert.equal(res.text, 'Hello 🌍!');
      assert.equal(res.doneReason, 'stop');
      assert.deepEqual(res.usage, { promptTokens: 42, completionTokens: 7, totalTokens: 49 });
      assert.equal(res.parsed, null);
    });
  });

  it('supports non-streaming structured JSON schema responses with optional validator', async () => {
    const schema = {
      type: 'object',
      required: ['score', 'fit'],
      properties: {
        score: { type: 'number' },
        fit: { type: 'string' },
      },
    };
    let seenFormat = null;
    await withMockServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      seenFormat = JSON.parse(Buffer.concat(chunks).toString('utf-8')).format;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        message: { role: 'assistant', content: JSON.stringify({ score: 4.5, fit: 'strong' }) },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 100,
        eval_count: 12,
      }));
    }, async ({ baseUrl }) => {
      const client = createOllamaClient({ baseUrl, model: 'llama3.3' });
      const res = await client.chat({
        stream: false,
        format: schema,
        messages: [{ role: 'user', content: 'Score role.' }],
        validateJson: (obj) => typeof obj.score === 'number' && typeof obj.fit === 'string',
      });
      assert.deepEqual(seenFormat, schema);
      assert.deepEqual(res.parsed, { score: 4.5, fit: 'strong' });

      await assert.rejects(
        () => client.chat({
          stream: false,
          format: 'json',
          messages: [{ role: 'user', content: 'Score role.' }],
          validateJson: () => ({ ok: false, error: 'missing rationale' }),
        }),
        (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.SCHEMA_VALIDATION_ERROR,
      );
    });
  });

  it('calls optional assertAllowed privacy hook before sending', async () => {
    let fetchCalled = false;
    const client = createOllamaClient({
      model: 'qwen2.5:14b',
      fetchImpl: async () => { fetchCalled = true; throw new Error('should not be reached'); },
      assertAllowed: () => { throw new Error('blocked email PII'); },
    });
    await assert.rejects(
      () => client.chat({ messages: [{ role: 'user', content: 'my secret email' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.PRIVACY_BLOCKED,
    );
    assert.equal(fetchCalled, false);
  });
});

describe('createOllamaClient — error, redirect, timeout, and size handling', () => {
  it('blocks HTTP redirects both via redirect:"error" and explicit 3xx status guard', async () => {
    let seenRedirectOption = null;
    await withMockServer((_req, res) => {
      res.writeHead(302, { Location: 'https://api.openai.com/v1/chat/completions' });
      res.end();
    }, async ({ baseUrl }) => {
      const client = createOllamaClient({
        baseUrl,
        model: 'qwen2.5:14b',
        fetchImpl: async (url, init) => {
          seenRedirectOption = init.redirect;
          return globalThis.fetch(url, init);
        },
      });
      await assert.rejects(
        () => client.chat({ messages: [{ role: 'user', content: 'hi' }] }),
        (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.REDIRECT_BLOCKED,
      );
      assert.equal(seenRedirectOption, 'error');
    });

    // Also guard if a custom fetchImpl returns a 3xx Response directly without throwing.
    const mockRedirectClient = createOllamaClient({
      model: 'qwen2.5:14b',
      fetchImpl: async () => new Response('', { status: 307, headers: { Location: 'http://evil.example/' } }),
    });
    await assert.rejects(
      () => mockRedirectClient.listModels(),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.REDIRECT_BLOCKED,
    );
  });

  it('handles request timeouts explicitly', async () => {
    await withMockServer((_req, res) => {
      // Intentionally stall beyond client timeout.
      const timer = setTimeout(() => { res.writeHead(200); res.end('{}'); }, 2_000);
      res.on('close', () => clearTimeout(timer));
    }, async ({ baseUrl }) => {
      const client = createOllamaClient({ baseUrl, model: 'qwen2.5:14b', timeoutMs: 80 });
      await assert.rejects(
        () => client.chat({ messages: [{ role: 'user', content: 'slow' }] }),
        (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.TIMEOUT,
      );
    });
  });

  it('handles connection failure when local Ollama is unreachable', async () => {
    const server = http.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));

    const client = createOllamaClient({ baseUrl: `http://127.0.0.1:${port}`, model: 'qwen2.5:14b', timeoutMs: 2_000 });
    await assert.rejects(
      () => client.listModels(),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.CONNECTION_FAILED,
    );
  });

  it('rejects invalid JSON in both /api/tags and streaming/non-streaming /api/chat', async () => {
    const tagsClient = createOllamaClient({
      model: 'qwen2.5:14b',
      fetchImpl: async () => new Response('{not-json', { status: 200 }),
    });
    await assert.rejects(
      () => tagsClient.listModels(),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_JSON,
    );

    const streamClient = createOllamaClient({
      model: 'qwen2.5:14b',
      fetchImpl: async () => new Response(streamFromStrings(['{"message":{"content":"ok"},"done":false}\n', '{bad\n']), { status: 200 }),
    });
    await assert.rejects(
      () => streamClient.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_JSON,
    );

    const badStructured = createOllamaClient({
      model: 'qwen2.5:14b',
      fetchImpl: async () => new Response(JSON.stringify({
        message: { content: 'not valid json' },
        done: true,
        done_reason: 'stop',
      }), { status: 200 }),
    });
    await assert.rejects(
      () => badStructured.chat({ stream: false, format: 'json', messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_JSON,
    );
  });

  it('enforces oversized response byte caps and per-record caps', async () => {
    const bigHeaderClient = createOllamaClient({
      model: 'qwen2.5:14b',
      maxResponseBytes: 128,
      fetchImpl: async () => new Response('x', { status: 200, headers: { 'Content-Length': '9999' } }),
    });
    await assert.rejects(
      () => bigHeaderClient.listModels(),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.RESPONSE_TOO_LARGE,
    );

    const bigStreamClient = createOllamaClient({
      model: 'qwen2.5:14b',
      maxResponseBytes: 64,
      fetchImpl: async () => new Response(streamFromStrings(['a'.repeat(40), 'b'.repeat(40)]), { status: 200 }),
    });
    await assert.rejects(
      () => bigStreamClient.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.RESPONSE_TOO_LARGE,
    );

    const bigRecordClient = createOllamaClient({
      model: 'qwen2.5:14b',
      maxResponseBytes: 4096,
      maxRecordBytes: 50,
      fetchImpl: async () => new Response(streamFromStrings([JSON.stringify({ message: { content: 'z'.repeat(80) }, done: true }) + '\n']), { status: 200 }),
    });
    await assert.rejects(
      () => bigRecordClient.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.RESPONSE_TOO_LARGE,
    );
  });

  it('reports missing models, API errors, HTTP errors, and incomplete streams explicitly', async () => {
    const missingModelClient = createOllamaClient({
      model: 'missing-model:99b',
      fetchImpl: async () => new Response(JSON.stringify({ error: "model 'missing-model:99b' not found" }), { status: 404 }),
    });
    await assert.rejects(
      () => missingModelClient.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.MODEL_NOT_FOUND && err.status === 404,
    );

    const http500Client = createOllamaClient({
      model: 'qwen2.5:14b',
      fetchImpl: async () => new Response('internal failure', { status: 500 }),
    });
    await assert.rejects(
      () => http500Client.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.HTTP_ERROR && err.status === 500,
    );

    const apiErrorInStream = createOllamaClient({
      model: 'qwen2.5:14b',
      fetchImpl: async () => new Response(streamFromStrings(['{"error":"out of memory"}\n']), { status: 200 }),
    });
    await assert.rejects(
      () => apiErrorInStream.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.API_ERROR,
    );

    const truncatedStream = createOllamaClient({
      model: 'qwen2.5:14b',
      fetchImpl: async () => new Response(streamFromStrings(['{"message":{"content":"half"},"done":false}\n']), { status: 200 }),
    });
    await assert.rejects(
      () => truncatedStream.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INCOMPLETE_RESPONSE,
    );

    const lengthStop = createOllamaClient({
      model: 'qwen2.5:14b',
      fetchImpl: async () => new Response(streamFromStrings(['{"message":{"content":"cut"},"done":true,"done_reason":"length"}\n']), { status: 200 }),
    });
    await assert.rejects(
      () => lengthStop.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INCOMPLETE_RESPONSE,
    );
  });

  it('rejects tool calls (outbound & inbound) and never falls back to cloud APIs even with keys set', async () => {
    const saved = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    };
    process.env.OPENAI_API_KEY = 'sk-dummy-test-value-not-real';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-dummy-test-value-not-real';
    process.env.GEMINI_API_KEY = 'gemini-dummy-test-value-not-real';
    process.env.OPENROUTER_API_KEY = 'sk-or-dummy-test-value-not-real';

    const calls = [];
    try {
      const client = createOllamaClient({
        model: 'missing-local-model',
        fetchImpl: async (url) => {
          calls.push(String(url));
          return new Response(JSON.stringify({ error: 'model not found' }), { status: 404 });
        },
      });

      await assert.rejects(
        () => client.chat({ messages: [{ role: 'user', content: 'hi' }] }),
        (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.MODEL_NOT_FOUND,
      );
      assert.deepEqual(calls, ['http://127.0.0.1:11434/api/chat']);

      await assert.rejects(
        () => client.chat({
          messages: [{ role: 'user', content: 'run bash' }],
          tools: [{ type: 'function', function: { name: 'exec' } }],
        }),
        (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNSUPPORTED_TOOL_CALL,
      );

      const inboundToolClient = createOllamaClient({
        model: 'qwen2.5:14b',
        fetchImpl: async () => new Response(streamFromStrings([
          JSON.stringify({ message: { tool_calls: [{ function: { name: 'bash' } }] }, done: true, done_reason: 'stop' }) + '\n',
        ]), { status: 200 }),
      });
      await assert.rejects(
        () => inboundToolClient.chat({ messages: [{ role: 'user', content: 'hi' }] }),
        (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.UNSUPPORTED_TOOL_CALL,
      );
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('requires explicit valid model and rejects bad numCtx/timeout config', async () => {
    const client = createOllamaClient();
    assert.equal(client.defaultNumCtx, 8192);
    assert.equal(client.defaultNumCtx, DEFAULT_OLLAMA_NUM_CTX);
    await assert.rejects(
      () => client.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_CONFIG,
    );
    assert.throws(
      () => createOllamaClient({ numCtx: 0 }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_CONFIG,
    );
    assert.throws(
      () => createOllamaClient({ timeoutMs: -1 }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_CONFIG,
    );
  });

  it('supports explicit think boolean and captures thinkingChars without bloating text', async () => {
    const seen = [];
    const client = createOllamaClient({
      model: 'ornith-1.5:9b',
      fetchImpl: async (_url, init) => {
        seen.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          message: { role: 'assistant', content: 'FINAL', thinking: 'internal reasoning trace' },
          done: true,
          done_reason: 'stop',
        }), { status: 200 });
      },
    });

    const offRes = await client.chat({ stream: false, think: false, messages: [{ role: 'user', content: 'a' }] });
    assert.equal(seen[0].think, false);
    assert.equal(offRes.text, 'FINAL');
    assert.equal(offRes.thinkingChars, 'internal reasoning trace'.length);

    const onRes = await client.chat({ stream: false, think: true, messages: [{ role: 'user', content: 'b' }] });
    assert.equal(seen[1].think, true);
    assert.equal(onRes.text, 'FINAL');

    await assert.rejects(
      () => client.chat({ stream: false, think: 'yes', messages: [{ role: 'user', content: 'c' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_CONFIG,
    );
  });

  it('retries bounded transient local failures on idempotent requests only (never model-missing/redirect)', async () => {
    let calls = 0;
    const retryClient = createOllamaClient({
      model: 'ornith-1.5:9b',
      retryDelayMs: 0,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: 'llama-server process has terminated: CUDA error' }), { status: 500 });
        }
        return new Response(JSON.stringify({ message: { content: 'OK' }, done: true, done_reason: 'stop' }), { status: 200 });
      },
    });
    const ok = await retryClient.chat({
      stream: false,
      temperature: 0,
      idempotent: true,
      maxRetries: 1,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(ok.text, 'OK');
    assert.equal(ok.attempts, 2);
    assert.equal(calls, 2);

    // Non-idempotent chat does NOT retry even on 500.
    let nonIdemCalls = 0;
    const nonIdemClient = createOllamaClient({
      model: 'ornith-1.5:9b',
      retryDelayMs: 0,
      fetchImpl: async () => {
        nonIdemCalls++;
        return new Response('boom', { status: 500 });
      },
    });
    await assert.rejects(
      () => nonIdemClient.chat({ stream: false, maxRetries: 2, messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.HTTP_ERROR,
    );
    assert.equal(nonIdemCalls, 1);

    // Missing model never retries even when idempotent.
    let notFoundCalls = 0;
    const nfClient = createOllamaClient({
      model: 'missing',
      retryDelayMs: 0,
      fetchImpl: async () => {
        notFoundCalls++;
        return new Response(JSON.stringify({ error: 'model not found' }), { status: 404 });
      },
    });
    await assert.rejects(
      () => nfClient.chat({ stream: false, idempotent: true, maxRetries: 2, messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.MODEL_NOT_FOUND,
    );
    assert.equal(notFoundCalls, 1);
  });

  it('serializes overlapping calls via single-flight maxConcurrency=1 guard', async () => {
    let active = 0;
    let peak = 0;
    const client = createOllamaClient({
      model: 'ornith-1.5:9b',
      maxConcurrency: 1,
      fetchImpl: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 25));
        active--;
        return new Response(JSON.stringify({ message: { content: 'OK' }, done: true, done_reason: 'stop' }), { status: 200 });
      },
    });
    await Promise.all([
      client.chat({ stream: false, messages: [{ role: 'user', content: '1' }] }),
      client.chat({ stream: false, messages: [{ role: 'user', content: '2' }] }),
    ]);
    assert.equal(peak, 1);
  });

  it('supports bounded loopback /api/embed requests for nomic-embed-text', async () => {
    const seenUrls = [];
    const client = createOllamaClient({
      fetchImpl: async (url, init) => {
        seenUrls.push({ url: String(url), redirect: init.redirect });
        return new Response(JSON.stringify({
          model: 'nomic-embed-text:latest',
          embeddings: [[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]],
          prompt_eval_count: 14,
        }), { status: 200 });
      },
    });
    const res = await client.embed({ model: 'nomic-embed-text:latest', input: ['one', 'two'] });
    assert.equal(res.dimensions, 3);
    assert.equal(res.embeddings.length, 2);
    assert.equal(res.promptTokens, 14);
    assert.deepEqual(seenUrls, [{ url: 'http://127.0.0.1:11434/api/embed', redirect: 'error' }]);

    await assert.rejects(
      () => client.embed({ model: 'nomic-embed-text:latest', input: 'x'.repeat(7000) }),
      (err) => err instanceof OllamaClientError && err.code === OLLAMA_ERROR_CODES.INVALID_CONFIG,
    );
  });
});
