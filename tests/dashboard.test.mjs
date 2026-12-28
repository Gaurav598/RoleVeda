import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  assertStrictLoopbackBind,
  checkLoopbackRequestHeaders,
  createSessionManager,
  CSRF_HEADER_NAME,
  isDisabledLegacyRoute,
  rejectArbitraryPathKeys,
  sanitizePublicError,
} from '../lib/dashboard-security.mjs';
import { createTaskManager } from '../lib/dashboard-tasks.mjs';
import {
  buildCareerAnalytics,
  buildOverviewAndBriefing,
  neutralizeCsvCell,
  runGlobalSearch,
} from '../lib/dashboard-analytics.mjs';
import { createDashboardServer } from '../scripts/dashboard-server.mjs';
import { addFact, createEmptyKnowledgeBase, reviewFact, saveKnowledgeBase } from '../lib/candidate-kb.mjs';
import { saveJobsAndIndex } from '../lib/job-store.mjs';
import { saveEvaluation } from '../lib/match-store.mjs';
import { createOrUpdateApplication, scheduleFollowup } from '../lib/application-store.mjs';
import { findLocalBrowserExecutable } from '../lib/resume-studio.mjs';

function seedSyntheticWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'ca-phase7-'));
  const kbDir = join(root, 'kb');
  const jobsDir = join(root, 'jobs');
  const docsDir = join(root, 'docs');
  const appsDir = join(root, 'apps');
  const dashboardDir = join(root, 'dashboard');
  const profileDir = join(root, 'browser-profile');

  const kb = createEmptyKnowledgeBase();
  const f1 = addFact(kb, { category: 'personal', field_key: 'full_name', value: 'Aarav Synth', source_document: 'cv.md', source_location: 'line 1', supporting_excerpt: 'Aarav Synth', origin: 'user_manual' });
  reviewFact(kb, f1.fact.fact_id, { status: 'verified' });
  const f2 = addFact(kb, { category: 'skill', field_key: 'node', value: 'Node.js', source_document: 'cv.md', source_location: 'line 2', supporting_excerpt: 'Node.js', origin: 'user_manual' });
  reviewFact(kb, f2.fact.fact_id, { status: 'verified' });
  const f3 = addFact(kb, { category: 'experience', field_key: 'intern_2025', value: 'Backend Intern building Node.js APIs (2025)', source_document: 'cv.md', source_location: 'line 3', supporting_excerpt: 'Backend Intern building Node.js APIs (2025)', origin: 'user_manual' });
  reviewFact(kb, f3.fact.fact_id, { status: 'verified' });
  // Pending fact for UI review test
  addFact(kb, { category: 'skill', field_key: 'docker', value: 'Docker', source_document: 'cv.md', source_location: 'line 4', supporting_excerpt: 'Docker', origin: 'ai_extracted' });
  saveKnowledgeBase(kb, kbDir);

  const job1 = {
    job_id: 'job_p7_001',
    source_id: 'arbeitnow',
    source_job_id: 'gh-1',
    company: 'SynthLabs',
    job_title: 'Backend Engineering Intern',
    job_url: 'https://boards.greenhouse.io/synthlabs/jobs/1',
    canonical_url: 'https://boards.greenhouse.io/synthlabs/jobs/1',
    application_url: 'https://boards.greenhouse.io/synthlabs/jobs/1',
    location: 'Bengaluru, India',
    country: 'India',
    work_mode: 'hybrid',
    employment_type: 'internship',
    description: 'Build reliable Node.js APIs and PostgreSQL queries.',
    required_skills: ['Node.js', 'PostgreSQL'],
    preferred_skills: ['Docker'],
    posting_status: 'active',
    first_seen_at: new Date().toISOString(),
    content_hash: 'h1',
    source_provenance: [{ source_id: 'arbeitnow', source_job_id: 'gh-1', url: 'https://boards.greenhouse.io/synthlabs/jobs/1', retrieved_at: new Date().toISOString() }],
    validation_warnings: [],
  };
  saveJobsAndIndex([job1], { dataDir: jobsDir, updateArchive: false });

  saveEvaluation({
    job_id: job1.job_id,
    job_content_hash: job1.content_hash,
    profile_version: kb.profile_version ?? 'v2',
    scoring_version: '1.0.0',
    prompt_schema_version: '1.0.0',
    company: job1.company,
    job_title: job1.job_title,
    recommendation: 'strong_match',
    eligibility: { status: 'eligible', reason: 'All deterministic checks passed.' },
    match_score: 82,
    evidence_coverage: 78,
    match_confidence: 'medium',
    dimensions: {
      required_skills: { score: 80, weight: 35, contribution: 28, reasoning: 'Node.js direct match.' },
    },
    matched_required_skills: ['Node.js'],
    missing_required_skills: ['PostgreSQL'],
    skill_match: {
      required: [
        { skill: 'Node.js', classification: 'direct_match' },
        { skill: 'PostgreSQL', classification: 'no_evidence' },
      ],
    },
    evaluated_at: new Date().toISOString(),
  }, { jobsDataDir: jobsDir });

  const app1 = createOrUpdateApplication({
    application_id: 'app_p7_001',
    job_id: job1.job_id,
    company: job1.company,
    job_title: job1.job_title,
    application_url: job1.application_url,
    ats_provider: 'greenhouse',
    state: 'ready_for_review',
    preflight_outcome: 'ready_with_warnings',
  }, appsDir);
  scheduleFollowup({ applicationId: app1.application_id, daysAfter: 5, company: job1.company, jobTitle: job1.job_title }, appsDir);

  return { root, kbDir, jobsDir, docsDir, appsDir, dashboardDir, profileDir, job1, app1 };
}

test('Security unit invariants: bind host, bootstrap/session/CSRF, headers, path blocking, error scrubbing', () => {
  assert.equal(assertStrictLoopbackBind('127.0.0.1'), '127.0.0.1');
  assert.throws(() => assertStrictLoopbackBind('0.0.0.0'));
  assert.throws(() => assertStrictLoopbackBind('::'));
  assert.throws(() => assertStrictLoopbackBind('192.168.1.5'));

  const sm = createSessionManager({ bootstrapTtlMs: 5000, sessionTtlMs: 5000 });
  const tok = sm.getBootstrapToken();
  assert.equal(sm.exchangeBootstrapToken('wrong'), null);
  const s = sm.exchangeBootstrapToken(tok);
  assert.ok(s?.sessionId && s?.csrfToken);
  // One-time bootstrap token cannot be replayed!
  assert.equal(sm.exchangeBootstrapToken(tok), null);
  assert.ok(sm.verifySessionCookie(`rv_session=${s.sessionId}`));
  assert.equal(sm.verifyCsrf(s, { [CSRF_HEADER_NAME]: 'bad' }), false);
  assert.equal(sm.verifyCsrf(s, { [CSRF_HEADER_NAME]: s.csrfToken }), true);
  sm.revokeSession(s.sessionId);
  assert.equal(sm.verifySessionCookie(`rv_session=${s.sessionId}`), null);

  assert.equal(checkLoopbackRequestHeaders({ host: 'evil.example' }).ok, false);
  assert.equal(checkLoopbackRequestHeaders({ host: '127.0.0.1:3847', origin: 'https://evil.example' }, 3847).ok, false);
  assert.equal(checkLoopbackRequestHeaders({ host: '127.0.0.1:3847', 'sec-fetch-site': 'cross-site' }, 3847).ok, false);
  assert.equal(checkLoopbackRequestHeaders({ host: '127.0.0.1:3847', origin: 'http://127.0.0.1:3847', 'sec-fetch-site': 'same-origin' }, 3847).ok, true);

  assert.throws(() => rejectArbitraryPathKeys({ raw_path: 'C:\\secret.txt' }));
  assert.throws(() => rejectArbitraryPathKeys({ nested: { command: 'rm -rf' } }));
  assert.equal(isDisabledLegacyRoute('/api/run'), true);
  assert.equal(isDisabledLegacyRoute('/api/clis/auth'), true);
  assert.equal(isDisabledLegacyRoute('/api/logo'), true);
  assert.equal(isDisabledLegacyRoute('/api/overview'), false);

  const scrubbed = sanitizePublicError('Failed reading C:\\Users\\Alice\\secret.env with sk-1234567890abcdefghij');
  assert.equal(scrubbed.includes('Alice'), false);
  assert.equal(scrubbed.includes('sk-1234'), false);
});

test('Task manager enforces single-flight AI lock, safe cancel, and crash recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-phase7-tm-'));
  try {
    // Seed a crashed running task on disk before creating manager
    writeFileSync(join(dir, 'tasks.json'), JSON.stringify({
      schema_version: 1,
      tasks: [{ task_id: 'task_old', type: 'match_ai', label: 'Old crashed', is_ai: true, state: 'running', started_at: new Date().toISOString() }],
    }));

    const tm = createTaskManager({ dashboardDir: dir });
    assert.equal(tm.get('task_old').state, 'failed');
    assert.match(tm.get('task_old').error, /restart/i);

    let release;
    const t1 = tm.start({
      type: 'match_ai',
      label: 'Active AI task',
      isAi: true,
      run: ({ signal }) => new Promise((res, rej) => {
        release = res;
        signal.addEventListener('abort', () => rej(Object.assign(new Error('ABORTED'), { code: 'ABORTED' })));
      }),
    });
    assert.throws(() => tm.start({ type: 'resume_generate_ai', label: 'Second AI', isAi: true, run: async () => {} }), (e) => e.status === 409 && e.code === 'AI_BUSY');

    const cancelled = tm.cancel(t1.task_id);
    assert.equal(cancelled.state, 'cancelled');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(tm.get(t1.task_id).state, 'cancelled');
    if (release) release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Analytics zero-div safety, missing-status honesty, CSV neutralization, and global search', () => {
  const empty = buildCareerAnalytics({});
  assert.equal(empty.conversions.application_to_response.rate, null);
  assert.equal(empty.conversions.response_to_interview.rate, null);
  assert.equal(empty.conversions.interview_to_offer.rate, null);
  assert.equal(empty.application_funnel.rejected, 0);

  const nonRejected = buildCareerAnalytics({
    applications: [{ application_id: 'a1', state: 'submitted_user_confirmed', created_at: new Date().toISOString() }],
  });
  assert.equal(nonRejected.application_funnel.submitted, 1);
  assert.equal(nonRejected.application_funnel.rejected, 0);
  assert.equal(nonRejected.application_funnel.no_response_yet, 1);

  assert.equal(neutralizeCsvCell('=CMD|"/C calc"!A0'), `"'=CMD|""/C calc""!A0"`);

  const ov = buildOverviewAndBriefing({ jobs: [{ job_id: 'j1', posting_status: 'active' }] });
  assert.equal(ov.kpis.active_jobs, 1);

  const sr = runGlobalSearch('synth', { jobs: [{ job_id: 'j1', company: 'SynthLabs', job_title: 'Intern', location: 'Remote' }] });
  assert.equal(sr.total, 1);
});

test('Dashboard code contains zero CLI-spawning routes or cloud fallbacks', () => {
  for (const f of ['scripts/dashboard-server.mjs', 'lib/dashboard-security.mjs', 'lib/dashboard-tasks.mjs', 'lib/dashboard-analytics.mjs']) {
    const src = readFileSync(resolve(f), 'utf8');
    assert.equal(/\bspawn\s*\(|\bexecSync\s*\(/.test(src), false, `${f} must not spawn shells/CLIs`);
    assert.equal(/OPENAI_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY/.test(src), false, `${f} must not read cloud keys`);
  }
});

test('Authenticated HTTP API security matrix + Live Playwright Chrome E2E across all 12 views', async (t) => {
  const ws = seedSyntheticWorkspace();
  const app = createDashboardServer({ port: 0, ...ws });
  const { port } = await app.listen();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated access MUST fail with 401
    const unauthPage = await fetch(`${baseUrl}/`);
    assert.equal(unauthPage.status, 401);
    assert.ok(unauthPage.headers.get('content-security-policy'));
    assert.equal(unauthPage.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(unauthPage.headers.get('x-frame-options'), 'DENY');
    assert.equal(unauthPage.headers.get('access-control-allow-origin'), null);

    const unauthApi = await fetch(`${baseUrl}/api/overview`);
    assert.equal(unauthApi.status, 401);

    // 2. OPTIONS preflight blocked
    const optRes = await fetch(`${baseUrl}/api/overview`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 405);

    // 3. Legacy disabled routes return 403
    for (const legacy of ['/api/run', '/api/clis/auth', '/api/logo', '/api/scheduled-jobs']) {
      const lr = await fetch(`${baseUrl}${legacy}`);
      assert.equal(lr.status, 403, `Legacy route ${legacy} must be 403`);
    }

    // 4. Bootstrap exchange + cookie + CSRF verification
    const token = app.sessions.getBootstrapToken();
    const bootRes = await fetch(`${baseUrl}/auth/bootstrap?token=${token}`, { redirect: 'manual' });
    assert.equal(bootRes.status, 303);
    const cookie = bootRes.headers.get('set-cookie').split(';')[0];
    assert.match(bootRes.headers.get('set-cookie'), /HttpOnly/i);
    assert.match(bootRes.headers.get('set-cookie'), /SameSite=Strict/i);

    // Replay bootstrap token -> 401
    const replay = await fetch(`${baseUrl}/auth/bootstrap?token=${token}`, { redirect: 'manual' });
    assert.equal(replay.status, 401);

    const sessRes = await fetch(`${baseUrl}/api/session`, { headers: { Cookie: cookie } });
    assert.equal(sessRes.status, 200);
    const { csrf_token: csrf } = await sessRes.json();

    // Missing CSRF on mutation -> 403
    const noCsrf = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'light' }),
    });
    assert.equal(noCsrf.status, 403);

    // Arbitrary path key rejected -> 400
    const badPath = await fetch(`${baseUrl}/api/profile/import`, {
      method: 'POST',
      headers: { Cookie: cookie, [CSRF_HEADER_NAME]: csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw_path: 'C:\\Windows\\win.ini' }),
    });
    assert.equal(badPath.status, 400);

    // Excluded model rejected in settings -> 400
    const badModel = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { Cookie: cookie, [CSRF_HEADER_NAME]: csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_model: 'inkling-2-mini:latest' }),
    });
    assert.equal(badModel.status, 400);

    // Oversized body (>1 MiB) -> 413
    const bigBody = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { Cookie: cookie, [CSRF_HEADER_NAME]: csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(1024 * 1024 + 50) }),
    });
    assert.equal(bigBody.status, 413);

    // Unknown API route fails closed -> 404
    const unknownApi = await fetch(`${baseUrl}/api/nonexistent`, { headers: { Cookie: cookie } });
    assert.equal(unknownApi.status, 404);

    // Cross-origin rejected -> 403
    const evilOrigin = await fetch(`${baseUrl}/api/overview`, { headers: { Cookie: cookie, Origin: 'https://evil.example' } });
    assert.equal(evilOrigin.status, 403);

    // 5. Real Playwright + system Chrome UI walk over ALL views
    const exe = findLocalBrowserExecutable();
    if (!exe) {
      t.skip('No system Chrome/Edge found for UI test');
      return;
    }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--disable-background-networking', '--no-first-run'] });
    const pageErrors = [];
    try {
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 850 } });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => pageErrors.push(e.message));

      // Fresh bootstrap token for Playwright browser session
      const uiTok = app.sessions.rotateBootstrapToken();
      await page.goto(`${baseUrl}/auth/bootstrap?token=${uiTok}`, { waitUntil: 'networkidle' });
      assert.equal(page.url().includes('token='), false, 'Bootstrap token must NOT remain in URL');

      // Overview renders REAL synthetic KPI data
      await page.waitForSelector('h1.page-title');
      const ovText = await page.textContent('#main-content');
      assert.match(ovText, /RoleVeda Command Center/);
      assert.match(ovText, /SynthLabs/);

      // Ensure localStorage holds NO session/CSRF secrets
      const lsKeys = await page.evaluate(() => Object.keys(localStorage));
      assert.deepEqual(lsKeys.filter((k) => k !== 'roleveda:theme'), []);

      // Walk all navigation routes
      const routes = ['/discovery', '/jobs', '/jobs/job_p7_001', '/matching', '/profile', '/resume', '/copilot', '/tracker', '/interviews', '/analytics', '/system', '/settings'];
      for (const r of routes) {
        await page.evaluate((rt) => { location.hash = `#${rt}`; }, r);
        await page.waitForSelector('h1.page-title');
        await page.waitForTimeout(80);
      }

      // Open Command Palette via Ctrl+K and close via Escape
      await page.keyboard.press('Control+k');
      await page.waitForSelector('#palette-input');
      await page.keyboard.press('Escape');

      // Toggle theme to light and verify attribute
      await page.click('#btn-theme');
      const theme = await page.getAttribute('html', 'data-theme');
      assert.equal(theme, 'light');

      // Mobile responsive viewport check
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => { location.hash = '#/overview'; });
      await page.waitForSelector('h1.page-title');
      assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`);
    } finally {
      await browser.close();
    }
  } finally {
    await app.close();
    rmSync(ws.root, { recursive: true, force: true });
  }

  // .gitignore privacy check for data/dashboard/
  const ignored = (() => {
    try { execFileSync('git', ['check-ignore', '-q', 'data/dashboard/settings.json']); return true; } catch { return false; }
  })();
  assert.equal(ignored, true);
});

test('POST bootstrap form accepts full URL and explicit autoLocalSession keeps CSRF/cross-site guards', async () => {
  const ws = seedSyntheticWorkspace();
  const app = createDashboardServer({ port: 0, ...ws });
  const { port } = await app.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const authPage = await (await fetch(`${baseUrl}/`)).text();
    assert.match(authPage, /action="\/auth\/bootstrap"/);

    // Invalid token -> 401 with alert
    const badPost = await fetch(`${baseUrl}/auth/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 'badtoken' }).toString(),
      redirect: 'manual',
    });
    assert.equal(badPost.status, 401);
    assert.match(await badPost.text(), /invalid or expired/i);

    // Full bootstrap URL pasted into form -> 303 + HttpOnly cookie
    const fullUrl = `${baseUrl}/auth/bootstrap?token=${app.sessions.getBootstrapToken()}`;
    const okPost = await fetch(`${baseUrl}/auth/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: fullUrl }).toString(),
      redirect: 'manual',
    });
    assert.equal(okPost.status, 303);
    assert.match(okPost.headers.get('set-cookie'), /rv_session=.*HttpOnly.*SameSite=Strict/i);
  } finally {
    await app.close();
    rmSync(ws.root, { recursive: true, force: true });
  }

  const wsAuto = seedSyntheticWorkspace();
  const autoApp = createDashboardServer({ port: 0, autoLocalSession: true, ...wsAuto });
  const { port: autoPort } = await autoApp.listen();
  const autoBase = `http://127.0.0.1:${autoPort}`;
  try {
    // Cross-site navigation stays blocked (403)
    const crossSite = await fetch(`${autoBase}/`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(crossSite.status, 403);

    // Direct loopback document navigation mints HttpOnly session cookie
    const direct = await fetch(`${autoBase}/`, { headers: { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Dest': 'document' } });
    assert.equal(direct.status, 200);
    const cookie = direct.headers.get('set-cookie').split(';')[0];
    assert.match(direct.headers.get('set-cookie'), /rv_session=.*HttpOnly.*SameSite=Strict/i);

    // Mutations still enforce CSRF
    const noCsrf = await fetch(`${autoBase}/api/settings`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'light' }),
    });
    assert.equal(noCsrf.status, 403);
  } finally {
    await autoApp.close();
    rmSync(wsAuto.root, { recursive: true, force: true });
  }
});
