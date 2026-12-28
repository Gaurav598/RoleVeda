#!/usr/bin/env node
// @ts-check
/**
 * scripts/doctor.mjs — RoleVeda Local Diagnostics (zero secrets printed).
 *
 * Checks: Node version, OS, node_modules, package-lock sync, Ollama service &
 * approved local models, disk space, dashboard port 3847, browser availability,
 * Git branch/remotes, provider security policy, and data directory status.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { loadProviderPolicy, listEnabledProviders } from '../lib/provider-policy.mjs';
import { findLocalBrowserExecutable } from '../lib/resume-studio.mjs';

const REQUIRED_MODELS = ['ornith-1.5:9b', 'nanbeige/Nanbeige4.3-3B:q4_k_m', 'nomic-embed-text:latest'];
const UPSTREAM_REMOTE_RE = /career-ops-hq|santifer|ai-job-search-dev|madslorentzen/i;

function checkPortFree(port, host = '127.0.0.1') {
  return new Promise((res) => {
    const srv = net.createServer();
    srv.once('error', () => res(false));
    srv.once('listening', () => srv.close(() => res(true)));
    srv.listen(port, host);
  });
}

async function runDoctor() {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  // 1. Node.js version
  const [maj, min] = process.versions.node.split('.').map(Number);
  const nodeOk = (maj === 22 && min >= 19) || maj >= 24 || (maj === 23 && min >= 4);
  add('node_version', nodeOk ? 'ok' : 'fail', `v${process.versions.node}`);

  // 2. OS & Memory
  const totalGb = (os.totalmem() / (1024 ** 3)).toFixed(2);
  const freeGb = (os.freemem() / (1024 ** 3)).toFixed(2);
  add('os_memory', Number(freeGb) >= 1.5 ? 'ok' : 'warn', `${os.platform()} ${os.release()} (${freeGb}/${totalGb} GB RAM free)`);

  // 3. node_modules & package-lock sync
  const hasNm = existsSync(resolve('node_modules'));
  let lockOk = false;
  let lockDetail = 'missing';
  if (existsSync(resolve('package.json')) && existsSync(resolve('package-lock.json'))) {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    const rootLock = lock.packages?.[''] ?? {};
    lockOk = pkg.version === lock.version && JSON.stringify(pkg.dependencies || {}) === JSON.stringify(rootLock.dependencies || {});
    lockDetail = lockOk ? `in sync (${Object.keys(lock.packages || {}).length - 1} packages)` : 'out of sync';
  }
  add('dependencies', hasNm && lockOk ? 'ok' : 'fail', `node_modules=${hasNm}, package-lock=${lockDetail}`);

  // 4. Local Ollama availability & models
  try {
    const res = await fetch('http://127.0.0.1:11434/api/tags', { redirect: 'error', signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const json = await res.json();
      const names = new Set((json.models ?? []).map((m) => m.name));
      const missing = REQUIRED_MODELS.filter((m) => !names.has(m));
      add('ollama', missing.length === 0 ? 'ok' : 'warn', missing.length === 0 ? `online (${names.size} models installed)` : `online, missing: ${missing.join(', ')}`);
    } else {
      add('ollama', 'warn', `HTTP ${res.status}`);
    }
  } catch {
    add('ollama', 'warn', 'offline at http://127.0.0.1:11434 (start Ollama for AI features)');
  }

  // 5. Disk space
  try {
    const st = statfsSync(resolve('.'));
    const freeDiskGb = ((st.bavail * st.bsize) / (1024 ** 3)).toFixed(2);
    add('disk_space', Number(freeDiskGb) >= 5 ? 'ok' : 'warn', `${freeDiskGb} GB free`);
  } catch {
    add('disk_space', 'warn', 'unavailable');
  }

  // 6. Dashboard port 3847
  const portFree = await checkPortFree(3847);
  add('dashboard_port', portFree ? 'ok' : 'warn', portFree ? '127.0.0.1:3847 available' : '127.0.0.1:3847 already in use');

  // 7. Browser executable
  const exe = findLocalBrowserExecutable();
  add('browser', exe ? 'ok' : 'warn', exe ? 'local Chrome/Edge detected (no download required)' : 'not found (PDF/browser copilot disabled)');

  // 8. Data directory
  add('data_dir', 'ok', existsSync(resolve('data')) ? 'data/ present (gitignored domains)' : 'data/ will be created on first use');

  // 9. Git remotes & branch (never print credentials!)
  try {
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
    const remotes = execFileSync('git', ['remote', '-v'], { encoding: 'utf8' });
    const badRemote = UPSTREAM_REMOTE_RE.test(remotes);
    add('git_boundary', badRemote ? 'fail' : 'ok', badRemote ? 'upstream source remote detected!' : `branch=${branch}, no upstream source remotes`);
  } catch {
    add('git_boundary', 'warn', 'git check unavailable');
  }

  // 10. Provider security policy
  try {
    const policy = loadProviderPolicy();
    const enabled = listEnabledProviders(policy, {});
    const onlyOllama = enabled.length === 1 && enabled[0] === 'ollama';
    const webLegacyInactive = !existsSync(resolve(join('web', 'node_modules')));
    add('security_policy', onlyOllama && webLegacyInactive ? 'ok' : 'warn', `enabled_providers=[${enabled.join(',')}], legacy_web_installed=${!webLegacyInactive}`);
  } catch (err) {
    add('security_policy', 'fail', String(err?.message ?? err));
  }

  const hasFail = checks.some((c) => c.status === 'fail');
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: !hasFail, checks }, null, 2));
  } else {
    console.log('RoleVeda — Local System Diagnostics');
    console.log('---------------------------------------------');
    for (const c of checks) {
      const icon = c.status === 'ok' ? '[OK]  ' : c.status === 'warn' ? '[WARN]' : '[FAIL]';
      console.log(`${icon} ${c.name.padEnd(17)} ${c.detail}`);
    }
  }
  process.exit(hasFail ? 1 : 0);
}

runDoctor();
