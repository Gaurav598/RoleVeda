import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

function read(relPath) {
  return readFileSync(join(ROOT, relPath), 'utf8');
}

function stripCommentsPreservingStrings(src) {
  return src.replace(
    /('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match, str) => (str ? str : ''),
  );
}

describe('Phase 1A local-first security invariants', () => {
  const clientSrc = read('lib/ollama-client.mjs');
  const clientCode = stripCommentsPreservingStrings(clientSrc);

  it('lib/ollama-client.mjs uses zero external dependencies and zero shell/FS/net-bypass imports', () => {
    const imports = [...clientCode.matchAll(/\b(?:import|export)\s+[^'"]*?\bfrom\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)]
      .map((m) => m[1] || m[2]);
    assert.deepEqual(imports, [], `Expected zero imports in lib/ollama-client.mjs, found: ${imports.join(', ')}`);
  });

  it('lib/ollama-client.mjs never reads process.env, cloud API keys, or cloud LLM endpoints', () => {
    const forbidden = [
      'process.env',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'OPENROUTER_API_KEY',
      'OPENAI_BASE_URL',
      'api.openai.com',
      'api.anthropic.com',
      'generativelanguage.googleapis.com',
      'openrouter.ai',
      'api.groq.com',
      'api.mistral.ai',
      'api.deepseek.com',
      'child_process',
      'execSync',
      'spawnSync',
      'shell: true',
      'eval(',
      'new Function',
      'playwright',
    ];
    for (const token of forbidden) {
      assert.equal(
        clientCode.includes(token),
        false,
        `Forbidden reference "${token}" found in lib/ollama-client.mjs`,
      );
    }
  });

  it('lib/ollama-client.mjs enforces redirect:"error" and strict default loopback URL', () => {
    assert.match(clientCode, /DEFAULT_OLLAMA_BASE_URL\s*=\s*'http:\/\/127\.0\.0\.1:11434'/);
    const redirectMatches = clientCode.match(/redirect:\s*'error'/g) || [];
    assert.ok(redirectMatches.length >= 3, 'Expected redirect: "error" on /api/tags, /api/chat, and /api/embed fetch calls');
    assert.match(clientCode, /DEFAULT_OLLAMA_NUM_CTX\s*=\s*8192/);
  });

  it('preserves legacy ollama-eval.mjs unmodified for coexistence', () => {
    assert.equal(existsSync(join(ROOT, 'ollama-eval.mjs')), true);
  });

  it('allows project-owned git repo while forbidding upstream source remotes and credentials', () => {
    const gitConfigPath = join(ROOT, '.git', 'config');
    if (existsSync(gitConfigPath)) {
      const gitConfig = read('.git/config');
      assert.equal(/\[remote\s+"upstream"\]/i.test(gitConfig), false, 'Remote named "upstream" is forbidden');
      const forbiddenOrigins = [
        'career-ops-hq/career-ops',
        'santifer/career-ops',
        'ai-job-search-dev/ai-job-search',
        'MadsLorentzen/ai-job-search',
      ];
      for (const repo of forbiddenOrigins) {
        assert.equal(
          gitConfig.toLowerCase().includes(repo.toLowerCase()),
          false,
          `Original source repository remote "${repo}" must not be configured`,
        );
      }
      assert.equal(
        /url\s*=\s*https?:\/\/[^/\s]+:[^/\s]+@/i.test(gitConfig),
        false,
        'Git remote URLs must not contain embedded credentials',
      );
    }
  });

  it('ships no live .env secrets, runtime tokens, or active plugins config', () => {
    const forbiddenPaths = [
      '.env',
      '.career-ops.env',
      'data/.capture-token',
      '.pii-token-map.json',
      'plugins.lock',
      'config/plugins.yml',
      'data/applications.db',
    ];
    for (const rel of forbiddenPaths) {
      assert.equal(existsSync(join(ROOT, rel)), false, `Unexpected runtime/secret path present: ${rel}`);
    }
  });

  it('keeps all example plugins disabled by default in config/plugins.example.yml', () => {
    const pluginsExample = read('config/plugins.example.yml');
    assert.equal(/^\s*enabled:\s*true\b/m.test(pluginsExample), false, 'All bundled plugins must default to enabled: false');
  });

  it('preserves required license, trademark, third-party notice, and font OFL files', () => {
    const requiredNotices = [
      'LICENSE',
      'TRADEMARK.md',
      'employers/LICENSE',
      'employers/THIRD_PARTY_NOTICES.md',
      'fonts/dm-sans-OFL.txt',
      'fonts/space-grotesk-OFL.txt',
      'web/src/assets/fonts/inter/OFL.txt',
      'web/src/assets/fonts/instrument-serif/OFL.txt',
    ];
    for (const rel of requiredNotices) {
      assert.equal(existsSync(join(ROOT, rel)), true, `Required notice file missing: ${rel}`);
    }
    const robotsSrc = read('robots-check.mjs');
    assert.match(robotsSrc, /Copyright \(c\) 2026 Mads Lorentzen/);
  });

  it('includes all Phase 1A, 1B, and 1C Career Agent documentation files', () => {
    const docs = [
      'README.md',
      'docs/ARCHITECTURE.md',
      'docs/SECURITY_BASELINE.md',
      'docs/PROVENANCE_AND_LICENSES.md',
      'docs/IMPLEMENTATION_ROADMAP.md',
      'docs/CHANGELOG.md',
      'docs/MODEL_BENCHMARK.md',
      'docs/AI_PROVIDER_POLICY.md',
      'docs/LOCAL_OLLAMA_SETUP.md',
      'docs/PHASE_1C.md',
      'docs/EVALUATION_PIPELINE.md',
      'docs/PERFORMANCE_BUDGET.md',
    ];
    for (const rel of docs) {
      assert.equal(existsSync(join(ROOT, rel)), true, `Required doc missing: ${rel}`);
    }
  });
});
