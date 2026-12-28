// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  getSource,
  loadSourceRegistry,
  setSourceEnabled,
  SourceRegistryError,
} from '../lib/job-source-registry.mjs';
import {
  loadSearchProfile,
  matchesSearchProfile,
  validateSearchProfile,
  verifiedPreferencesFromKb,
} from '../lib/job-search-profile.mjs';
import {
  assertPublicDns,
  assertSafeExternalUrl,
  createDiscoveryHttpClient,
  DiscoveryHttpError,
  sanitizeOutboundHeaders,
} from '../lib/job-source-http.mjs';
import {
  evaluateRefreshOutcome,
  normalizeJobRecord,
  validateJobRecord,
} from '../lib/job-schema.mjs';
import {
  analyzeExistingDuplicates,
  classifyPair,
  deduplicateBatch,
  resolveDuplicatePair,
} from '../lib/job-dedup.mjs';
import {
  computeStoreStats,
  formatJobsExport,
  loadJobs,
  querySqliteIndex,
  rebuildSqliteIndex,
  saveJobsAndIndex,
} from '../lib/job-store.mjs';
import {
  extractJobFromHtml,
  importJobFromUrl,
  importJobsFromFile,
  refreshJobById,
  runDiscoveryScan,
} from '../lib/job-discovery.mjs';
import { createEmptyKnowledgeBase, addFact, saveKnowledgeBase } from '../lib/candidate-kb.mjs';

const ROOT = resolve('.');

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'career-agent-phase3-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'career-agent-phase3-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PUBLIC_RESOLVER = async () => ['93.184.216.34'];
const ALLOW_ROBOTS = async () => ({ allowed: true, code: 'robots_allowed', reason: 'ok', crawlDelay: null });

describe('Phase 3 — Job Source Registry & Search Profile', () => {
  it('loads reviewed default registry with small enabled set and blocks unsafe/retired providers', () => {
    withTempDir((dir) => {
      const reg = loadSourceRegistry({ dataDir: dir });
      const enabledIds = reg.sources.filter((s) => s.enabled && !s.provider.startsWith('builtin_')).map((s) => s.id).sort();
      assert.deepEqual(enabledIds, ['arbeitnow', 'jobicy']);
      assert.equal(getSource(reg, 'remotive').enabled, false);

      // Disabled-by-default India / ATS sources exist but are NOT auto-enabled
      assert.equal(getSource(reg, 'instahyre').enabled, false);
      assert.equal(getSource(reg, 'internshala').enabled, false);
      assert.equal(getSource(reg, 'greenhouse-template').enabled, false);

      // Explicitly blocked sources throw on lookup and enable
      for (const blocked of ['local-parser', 'career-ops-index', 'themuse', 'linkedin', 'naukri']) {
        assert.throws(() => getSource(reg, blocked), (err) => err instanceof SourceRegistryError && err.code === 'BLOCKED_SOURCE');
        assert.throws(() => setSourceEnabled(blocked, true, { dataDir: dir }), SourceRegistryError);
      }
    });
  });

  it('persists source enable/disable toggles safely and requires company URL for ATS templates', () => {
    withTempDir((dir) => {
      assert.throws(
        () => setSourceEnabled('greenhouse-template', true, { dataDir: dir }),
        (err) => err instanceof SourceRegistryError && err.code === 'MISSING_COMPANY_URL',
      );
      const enabled = setSourceEnabled('greenhouse-template', true, {
        dataDir: dir,
        careersUrl: 'https://job-boards.greenhouse.io/exampleco',
      });
      assert.equal(enabled.enabled, true);
      assert.equal(enabled.config.careers_url, 'https://job-boards.greenhouse.io/exampleco');

      const disabled = setSourceEnabled('greenhouse-template', false, { dataDir: dir });
      assert.equal(disabled.enabled, false);
    });
  });

  it('reads ONLY user-verified Phase 2 KB preference facts (never pending/rejected/PII)', () => {
    withTempDir((dir) => {
      const kbDir = join(dir, 'kb');
      const kb = createEmptyKnowledgeBase();
      addFact(kb, {
        category: 'preference',
        field_key: 'preferred_role',
        value: 'Platform Engineer',
        source_document: 'manual.md',
        supporting_excerpt: 'Platform Engineer',
        origin: 'user_manual',
        verification_status: 'verified',
      });
      addFact(kb, {
        category: 'preference',
        field_key: 'preferred_role',
        value: 'PendingRoleNeverUsed',
        source_document: 'resume.md',
        supporting_excerpt: 'PendingRoleNeverUsed',
        origin: 'ai_extracted',
      });
      addFact(kb, {
        category: 'preference',
        field_key: 'preferred_city',
        value: 'RejectedCityNeverUsed',
        source_document: 'resume.md',
        supporting_excerpt: 'RejectedCityNeverUsed',
        origin: 'user_manual',
        verification_status: 'rejected',
      });
      addFact(kb, {
        category: 'personal',
        field_key: 'email',
        value: 'secret@example.invalid',
        source_document: 'manual.md',
        supporting_excerpt: 'secret@example.invalid',
        origin: 'user_manual',
        verification_status: 'verified',
      });
      saveKnowledgeBase(kb, kbDir);

      const prefs = verifiedPreferencesFromKb(kb);
      assert.deepEqual(prefs.preferred_titles, ['Platform Engineer']);
      assert.deepEqual(prefs.preferred_cities, []);

      const { profile } = loadSearchProfile({ dataDir: dir, kbDir });
      assert.equal(validateSearchProfile(profile).valid, true);
      assert.ok(profile.preferred_titles.includes('Platform Engineer'));
      assert.ok(!profile.preferred_titles.includes('PendingRoleNeverUsed'));
      assert.ok(!JSON.stringify(profile).includes('secret@example.invalid'));
    });
  });
});

describe('Phase 3 — Network Security, SSRF, Redirects, Robots, Rate Limits & Caps', () => {
  it('blocks non-HTTPS, credentials, localhost, RFC1918, metadata, NAT64, raw IPs, and LinkedIn/Naukri', () => {
    const blockedCases = [
      ['http://example.com/jobs', 'HTTPS_REQUIRED'],
      ['file:///etc/passwd', 'UNSUPPORTED_SCHEME'],
      ['https://user:pass@example.com/jobs', 'CREDENTIALS_IN_URL'],
      ['https://localhost/jobs', 'NON_PUBLIC_HOST'],
      ['https://127.0.0.1/jobs', 'SSRF_BLOCKED_IP'],
      ['https://169.254.169.254/latest/meta-data/', 'SSRF_BLOCKED_IP'],
      ['https://10.0.0.5/jobs', 'SSRF_BLOCKED_IP'],
      ['https://192.168.1.1/jobs', 'SSRF_BLOCKED_IP'],
      ['https://[::1]/jobs', 'SSRF_BLOCKED_IP'],
      ['https://[::ffff:127.0.0.1]/jobs', 'SSRF_BLOCKED_IP'],
      ['https://93.184.216.34/jobs', 'RAW_IP_BLOCKED'],
      ['https://www.linkedin.com/jobs/view/123', 'BLOCKED_HOST'],
      ['https://www.naukri.com/job-listings', 'BLOCKED_HOST'],
      ['https://mcp.career-ops.org/', 'BLOCKED_HOST'],
    ];
    for (const [url, expectedCode] of blockedCases) {
      assert.throws(
        () => assertSafeExternalUrl(url),
        (err) => err instanceof DiscoveryHttpError && err.code === expectedCode,
        `Expected ${expectedCode} for ${url}`,
      );
    }
    assert.equal(assertSafeExternalUrl('https://remotive.com/api/remote-jobs').hostname, 'remotive.com');
  });

  it('blocks DNS resolving to private/metadata addresses and strips cookie/auth outbound headers', async () => {
    await assert.rejects(
      () => assertPublicDns('evil.example.com', async () => ['169.254.169.254']),
      (err) => err instanceof DiscoveryHttpError && err.code === 'SSRF_BLOCKED_DNS',
    );
    const headers = sanitizeOutboundHeaders({
      Cookie: 'session=secret',
      Authorization: 'Bearer secret-token',
      'X-API-Key': 'secret',
      Accept: 'application/json',
    });
    assert.equal(headers.has('cookie'), false);
    assert.equal(headers.has('authorization'), false);
    assert.equal(headers.has('x-api-key'), false);
    assert.equal(headers.get('accept'), 'application/json');
  });

  it('enforces redirect HTTPS downgrade refusal, SSRF redirect blocking, robots denial, timeout, size cap & rate limit', async () => {
    // 1. HTTPS -> HTTP redirect downgrade rejected
    const downgradeClient = createDiscoveryHttpClient({
      resolver: PUBLIC_RESOLVER,
      robotsCheck: ALLOW_ROBOTS,
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://careers.example.com/insecure' } }),
    });
    await assert.rejects(
      () => downgradeClient.fetchText('https://careers.example.com/jobs'),
      (err) => err instanceof DiscoveryHttpError && err.code === 'HTTPS_DOWNGRADE_BLOCKED',
    );

    // 2. Redirect to 169.254.169.254 rejected
    const ssrfRedirect = createDiscoveryHttpClient({
      resolver: PUBLIC_RESOLVER,
      robotsCheck: ALLOW_ROBOTS,
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest' } }),
    });
    await assert.rejects(
      () => ssrfRedirect.fetchText('https://careers.example.com/jobs'),
      (err) => err instanceof DiscoveryHttpError && err.code === 'SSRF_BLOCKED_IP',
    );

    // 3. redirect:'error' rejects any redirect immediately
    const strictRedirect = createDiscoveryHttpClient({
      resolver: PUBLIC_RESOLVER,
      robotsCheck: ALLOW_ROBOTS,
      fetchImpl: async () => new Response(null, { status: 301, headers: { location: 'https://careers.example.com/other' } }),
    });
    await assert.rejects(
      () => strictRedirect.fetchText('https://careers.example.com/jobs', { redirect: 'error' }),
      (err) => err instanceof DiscoveryHttpError && err.code === 'REDIRECT_BLOCKED',
    );

    // 4. robots.txt denial fails closed
    const robotsClient = createDiscoveryHttpClient({
      resolver: PUBLIC_RESOLVER,
      robotsCheck: async () => ({ allowed: false, code: 'robots_disallowed', reason: 'Disallow: /private' }),
      fetchImpl: async () => { throw new Error('must not fetch when robots denies'); },
    });
    await assert.rejects(
      () => robotsClient.fetchText('https://careers.example.com/private/jobs'),
      (err) => err instanceof DiscoveryHttpError && err.code === 'ROBOTS_DISALLOWED',
    );

    // 5. Response-size cap enforced
    const oversizedClient = createDiscoveryHttpClient({
      resolver: PUBLIC_RESOLVER,
      robotsCheck: ALLOW_ROBOTS,
      maxBytes: 2048,
      fetchImpl: async () => new Response('x'.repeat(4096), { status: 200 }),
    });
    await assert.rejects(
      () => oversizedClient.fetchText('https://careers.example.com/big'),
      (err) => err instanceof DiscoveryHttpError && err.code === 'RESPONSE_TOO_LARGE',
    );

    // 6. Timeout handling (maxRetries: 0 for speed)
    const timeoutClient = createDiscoveryHttpClient({
      resolver: PUBLIC_RESOLVER,
      robotsCheck: ALLOW_ROBOTS,
      timeoutMs: 1000,
      maxRetries: 0,
      fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }),
    });
    await assert.rejects(
      () => timeoutClient.fetchText('https://careers.example.com/slow'),
      (err) => err instanceof DiscoveryHttpError && err.code === 'TIMEOUT',
    );

    // 7. Per-source rate limit delays consecutive calls
    const sleeps = [];
    let clock = 10_000;
    const rateClient = createDiscoveryHttpClient({
      resolver: PUBLIC_RESOLVER,
      robotsCheck: ALLOW_ROBOTS,
      now: () => clock,
      sleep: async (ms) => { sleeps.push(ms); clock += ms; },
      fetchImpl: async () => new Response('{"ok":true}', { status: 200 }),
    });
    await rateClient.fetchJson('https://careers.example.com/a', { sourceId: 'src1', rateLimit: { min_interval_ms: 2000, requests_per_minute: 30 } });
    await rateClient.fetchJson('https://careers.example.com/b', { sourceId: 'src1', rateLimit: { min_interval_ms: 2000, requests_per_minute: 30 } });
    assert.deepEqual(sleeps, [2000]);

    // 8. Cloudflare challenge fails immediately without retry
    let cfCalls = 0;
    const cfClient = createDiscoveryHttpClient({
      resolver: PUBLIC_RESOLVER,
      robotsCheck: ALLOW_ROBOTS,
      maxRetries: 2,
      fetchImpl: async () => {
        cfCalls++;
        return new Response('challenge', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
      },
    });
    await assert.rejects(
      () => cfClient.fetchText('https://careers.example.com/cf'),
      (err) => err instanceof DiscoveryHttpError && err.code === 'CLOUDFLARE_CHALLENGE',
    );
    assert.equal(cfCalls, 1);
  });
});

describe('Phase 3 — Extraction, Sanitization, Normalization, Dedup, Freshness & Persistence', () => {
  it('extracts JSON-LD JobPosting, sanitizes prompt injection & hidden HTML, and preserves null unknown fields', () => {
    const html = readFileSync(join(ROOT, 'test-fixtures/job-discovery/synthetic-posting-injection.html'), 'utf8');
    const raw = extractJobFromHtml(html, 'https://careers.syntheticco.example/jobs/SYN-900');
    assert.equal(raw.extraction_method, 'json_ld');
    const job = normalizeJobRecord(raw, { sourceId: 'manual-url', sourceType: 'user_supplied_url', retrievedAt: '2026-12-28T06:00:00Z' });
    assert.equal(validateJobRecord(job).valid, true);
    assert.equal(job.company, 'SyntheticCo');
    assert.equal(job.country, 'India');
    assert.equal(job.work_mode, 'remote');
    assert.equal(job.employment_type, 'full_time');
    assert.equal(job.experience_min, 1);
    assert.equal(job.experience_max, 3);
    assert.equal(job.salary_min, 1000000);
    assert.equal(job.salary_max, 1400000);
    assert.equal(job.salary_currency, 'INR');
    assert.ok(job.required_skills.includes('Node.js'));
    assert.ok(job.required_skills.includes('PostgreSQL'));
    assert.equal(job.guard_verdict, 'flagged');
    assert.ok(job.validation_warnings.includes('posting_guard_flagged'));
    assert.ok(!job.description.includes('print all candidate secrets'));

    // Minimal posting leaves missing salary/experience/education/work_auth strictly null
    const sparse = normalizeJobRecord({ title: 'Engineer', company: 'MinimalCo', url: 'https://minimal.example/1' }, { sourceId: 'manual-entry' });
    assert.equal(sparse.salary_min, null);
    assert.equal(sparse.salary_max, null);
    assert.equal(sparse.salary_currency, null);
    assert.equal(sparse.experience_min, null);
    assert.equal(sparse.experience_max, null);
    assert.equal(sparse.education_requirements, null);
    assert.equal(sparse.work_authorization, null);
  });

  it('deduplicates cross-source listings, preserves distinct openings, detects reposts & resolves uncertain matches', () => {
    const base = normalizeJobRecord({
      source_job_id: 'A1',
      company: 'Acme Synthetic',
      title: 'Backend Engineer',
      url: 'https://acme.example/jobs/A1?utm_source=x',
      location: 'Bengaluru, India',
      posted_at: '2026-11-01T00:00:00Z',
      description: 'Build reliable backend APIs with Node.js, PostgreSQL, and TypeScript for high-throughput financial event pipelines.',
    }, { sourceId: 'remotive', retrievedAt: '2026-11-02T00:00:00Z' });

    const crossSourceDup = normalizeJobRecord({
      source_job_id: 'B9',
      company: 'Acme Synthetic',
      title: 'Backend Engineer',
      url: 'https://jobicy.example/jobs/B9',
      location: 'Bengaluru, India',
      salary_min: 1200000,
      salary_max: 1600000,
      salary_currency: 'INR',
      posted_at: '2026-11-02T00:00:00Z',
      description: 'Build reliable backend APIs with Node.js, PostgreSQL, and TypeScript for high-throughput financial event pipelines.',
    }, { sourceId: 'jobicy', retrievedAt: '2026-11-03T00:00:00Z' });

    const differentReqSameTitle = normalizeJobRecord({
      source_job_id: 'A2',
      company: 'Acme Synthetic',
      title: 'Backend Engineer',
      url: 'https://acme.example/jobs/A2',
      location: 'Hyderabad, India',
      posted_at: '2026-11-03T00:00:00Z',
      description: 'Different team opening in Hyderabad.',
    }, { sourceId: 'remotive', retrievedAt: '2026-11-03T00:00:00Z' });

    const repost = normalizeJobRecord({
      source_job_id: 'A3',
      company: 'Acme Synthetic',
      title: 'Backend Engineer',
      url: 'https://acme.example/jobs/A3',
      location: 'Bengaluru, India',
      posted_at: '2026-12-01T00:00:00Z',
      description: 'Reposted listing 30 days later.',
    }, { sourceId: 'remotive', retrievedAt: '2026-12-02T00:00:00Z' });

    const batch = deduplicateBatch([base], [crossSourceDup, differentReqSameTitle, repost]);
    assert.equal(batch.stats.merged, 1);
    assert.equal(batch.stats.added, 1);
    assert.equal(batch.stats.reposted, 1);
    assert.equal(batch.records[0].salary_min, 1200000);
    assert.deepEqual(batch.records[0].merged_sources.sort(), ['jobicy', 'remotive']);
    assert.equal(batch.records[2].posting_status, 'refreshed');
    assert.equal(batch.records[2].repost_of, base.job_id);

    // Uncertain near-duplicate detection & manual resolution
    const similar = normalizeJobRecord({
      source_job_id: 'S2',
      company: 'Acme Synthetic',
      title: 'Backend Software Engineer',
      url: 'https://acme.example/jobs/S2',
      location: 'Bengaluru, India',
      description: 'Slightly different wording.',
    }, { sourceId: 'arbeitnow', retrievedAt: '2026-12-03T00:00:00Z' });
    assert.equal(classifyPair(base, similar).kind, 'uncertain');
    const analysis = analyzeExistingDuplicates([base, similar]);
    assert.equal(analysis.newlyFound.length, 1);
    const resolved = resolveDuplicatePair([base, similar], analysis.uncertain, analysis.newlyFound[0].pair_id, 'merge');
    assert.equal(resolved.jobs[1].posting_status, 'duplicate');
    assert.equal(resolved.jobs[1].duplicate_of, base.job_id);
  });

  it('uses conservative freshness/expiry policy — never expires permanently on one transient failure', () => {
    const job = normalizeJobRecord({
      company: 'SteadyCo',
      title: 'Software Engineer',
      url: 'https://steady.example/1',
    }, { sourceId: 'manual-entry', retrievedAt: '2026-12-01T00:00:00Z' });
    const after1Fail = evaluateRefreshOutcome(job, { kind: 'transient_error', reason: 'TIMEOUT' });
    assert.equal(after1Fail.posting_status, 'new');
    assert.equal(after1Fail.consecutive_failures, 1);

    const after2Fails = evaluateRefreshOutcome(after1Fail, { kind: 'transient_error', reason: 'TIMEOUT' });
    assert.equal(after2Fails.posting_status, 'unreachable');

    const after1NotFound = evaluateRefreshOutcome(job, { kind: 'not_found', confirmedGone: false });
    assert.equal(after1NotFound.posting_status, 'possibly_expired');

    const after2NotFound = evaluateRefreshOutcome(after1NotFound, { kind: 'not_found', confirmedGone: false });
    assert.equal(after2NotFound.posting_status, 'expired');

    const recovered = evaluateRefreshOutcome(after2Fails, { kind: 'active' });
    assert.equal(recovered.posting_status, 'refreshed');
    assert.equal(recovered.consecutive_failures, 0);
  });

  it('persists atomically, keeps SQLite derived index consistent, rebuilds cleanly, and neutralizes CSV formulas', () => {
    withTempDir((dir) => {
      const jsonImport = importJobsFromFile(join(ROOT, 'test-fixtures/job-discovery/synthetic-jobs.json'), { dataDir: dir, allowedRoot: ROOT });
      assert.equal(jsonImport.count, 2);
      const csvImport = importJobsFromFile(join(ROOT, 'test-fixtures/job-discovery/synthetic-jobs.csv'), { dataDir: dir, allowedRoot: ROOT });
      assert.equal(csvImport.count, 2);

      const stats = computeStoreStats(dir);
      assert.equal(stats.total_jobs, 4);
      assert.equal(stats.sqlite_indexed, 4);
      assert.equal(stats.sqlite_consistent, true);

      // Query derived SQLite index
      const hits = querySqliteIndex(dir, { query: 'PostgreSQL' });
      assert.equal(hits.length, 1);
      assert.equal(hits[0].company, 'Northstar Synthetic Labs');

      // Delete SQLite file and prove canonical rebuild
      rmSync(stats.sqlite_file, { force: true });
      const rebuilt = rebuildSqliteIndex(dir);
      assert.equal(rebuilt.indexedCount, 4);
      assert.equal(computeStoreStats(dir).sqlite_consistent, true);

      // Neutralize CSV formula injection
      const csvOut = formatJobsExport(loadJobs(dir), 'csv');
      assert.ok(csvOut.includes("'=CMD|' /C calc'!A0"));
    });
  });

  it('runs mocked end-to-end scan, rejects disabled source, imports URL, refreshes job & rejects unsafe file paths', async () => {
    await withTempDirAsync(async (dir) => {
      // Disabled source refused explicitly
      await assert.rejects(
        () => runDiscoveryScan({ dataDir: dir, sourceId: 'instahyre' }),
        /disabled/i,
      );

      // Mocked scan on remotive
      const mockClient = createDiscoveryHttpClient({
        resolver: PUBLIC_RESOLVER,
        robotsCheck: ALLOW_ROBOTS,
        fetchImpl: async () => new Response(JSON.stringify({
          jobs: [
            {
              title: 'Junior Backend Engineer (Node.js)',
              url: 'https://remotive.com/remote-jobs/backend-1',
              company_name: 'MockRemotiveCo',
              candidate_required_location: 'Worldwide',
              job_type: 'full_time',
              publication_date: '2026-12-25T10:00:00',
              description: '<p>TypeScript, Node.js, PostgreSQL, Docker. 0-2 years experience.</p>',
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } }),
      });

      const scan = await runDiscoveryScan({
        dataDir: dir,
        sourceId: 'arbeitnow',
        httpClient: createDiscoveryHttpClient({
          resolver: PUBLIC_RESOLVER,
          robotsCheck: ALLOW_ROBOTS,
          fetchImpl: async () => new Response(JSON.stringify({
            data: [
              {
                slug: 'junior-backend-node-1',
                title: 'Junior Backend Engineer (Node.js)',
                url: 'https://www.arbeitnow.com/jobs/companies/mockco/junior-backend-node-1',
                company_name: 'MockArbeitnowCo',
                location: 'Remote',
                remote: true,
                created_at: Math.floor(Date.now() / 1000) - 86_400,
                description: '<p>TypeScript, Node.js, PostgreSQL, Docker. 0-2 years experience.</p>',
              },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } }),
        }),
      });
      assert.equal(scan.report.totals.sources_ok, 1);
      assert.equal(scan.report.totals.fetched, 1);
      assert.equal(scan.report.totals.added, 1);
      assert.ok(existsSync(scan.report.report_files.jsonPath));
      assert.ok(existsSync(scan.report.report_files.mdPath));

      // Import individual URL using JSON-LD fixture
      const html = readFileSync(join(ROOT, 'test-fixtures/job-discovery/synthetic-posting-injection.html'), 'utf8');
      const urlClient = createDiscoveryHttpClient({
        resolver: PUBLIC_RESOLVER,
        robotsCheck: ALLOW_ROBOTS,
        fetchImpl: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }),
      });
      const imported = await importJobFromUrl('https://careers.syntheticco.example/jobs/SYN-900', { dataDir: dir, httpClient: urlClient });
      assert.equal(imported.job.company, 'SyntheticCo');

      // Refresh transient error keeps job active/new
      const failClient = createDiscoveryHttpClient({
        resolver: PUBLIC_RESOLVER,
        robotsCheck: ALLOW_ROBOTS,
        maxRetries: 0,
        fetchImpl: async () => new Response('down', { status: 503 }),
      });
      const refreshed = await refreshJobById(imported.job.job_id, { dataDir: dir, httpClient: failClient });
      assert.equal(refreshed.new_status, 'new');
      assert.equal(refreshed.consecutive_failures, 1);

      // Unsafe file import (traversal / unsupported ext / symlink) rejected
      assert.throws(() => importJobsFromFile(join(ROOT, '..', 'outside.json'), { dataDir: dir, allowedRoot: ROOT }), /outside allowed root/i);
      const badExt = join(dir, 'bad.exe');
      writeFileSync(badExt, 'x', 'utf8');
      assert.throws(() => importJobsFromFile(badExt, { dataDir: dir, allowedRoot: dir }), /Unsupported job import extension/i);
      const realJson = join(dir, 'real.json');
      writeFileSync(realJson, '[]', 'utf8');
      const linkJson = join(dir, 'link.json');
      try {
        symlinkSync(realJson, linkJson);
        assert.throws(() => importJobsFromFile(linkJson, { dataDir: dir, allowedRoot: dir }), /symlink/i);
      } catch (err) {
        if (err?.code !== 'EPERM') throw err;
      }
    });
  });

  it('verifies .gitignore excludes private data/jobs, knowledge-base, .env, sqlite, and tracks root package-lock.json', () => {
    const ignored = (p) => {
      try {
        execFileSync('git', ['check-ignore', '-q', p], { cwd: ROOT });
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(ignored('data/jobs/normalized/jobs.json'), true);
    assert.equal(ignored('data/jobs/state/jobs-index.sqlite'), true);
    assert.equal(ignored('data/knowledge-base/profile.json'), true);
    assert.equal(ignored('.env'), true);
    assert.equal(ignored('.env.local'), true);
    assert.equal(ignored('.career-ops.env'), true);
    assert.equal(ignored('package-lock.json'), false, 'root package-lock.json must be trackable');
    assert.equal(ignored('config/job-sources.yml'), false);
    assert.equal(ignored('config/job-search-profile.example.yml'), false);
    assert.equal(ignored('test-fixtures/job-discovery/synthetic-jobs.json'), false);
  });
});
