#!/usr/bin/env node
// @ts-check
/**
 * scripts/dashboard-server.mjs — RoleVeda Local Authenticated Web Server.
 *
 * Security invariants:
 *   - Binds strictly to `127.0.0.1` (refuses 0.0.0.0 / :: / LAN hosts).
 *   - Zero external npm dependencies (native Node `node:http` + ES module imports).
 *   - One-time CSPRNG bootstrap exchange -> HttpOnly SameSite=Strict session cookie.
 *   - Per-session CSRF header required on every state-changing `/api/*` call.
 *   - Explicit route allowlist; legacy CLI-spawning routes permanently return 403.
 *   - Unknown `/api/*` routes fail closed (404).
 *   - Strict CSP, Host/Origin/Fetch-Metadata guards, rate limits, bounded bodies.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';
import {
  assertStrictLoopbackBind,
  buildSecurityHeaders,
  checkLoopbackRequestHeaders,
  createRateLimiter,
  createSessionManager,
  DASHBOARD_BIND_HOST,
  isDisabledLegacyRoute,
  readBoundedJson,
  sanitizePublicError,
} from '../lib/dashboard-security.mjs';
import { createDashboardServices } from '../lib/dashboard-services.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_ROOT = resolve(__dirname, '..', 'dashboard-ui');

const STATIC_ASSETS = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/components.js', { file: 'components.js', type: 'text/javascript; charset=utf-8' }],
  ['/views-core.js', { file: 'views-core.js', type: 'text/javascript; charset=utf-8' }],
  ['/views-career.js', { file: 'views-career.js', type: 'text/javascript; charset=utf-8' }],
  ['/views-system.js', { file: 'views-system.js', type: 'text/javascript; charset=utf-8' }],
  ['/logo.svg', { file: 'logo.svg', type: 'image/svg+xml' }],
  ['/favicon.svg', { file: 'favicon.svg', type: 'image/svg+xml' }],
]);

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...buildSecurityHeaders({ isApi: true }),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    ...buildSecurityHeaders({ isApi: false }),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.byteLength,
    ...extraHeaders,
  });
  res.end(body);
}

function extractBootstrapToken(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.includes('://') || s.includes('token=')) {
    try {
      const parsed = new URL(s.startsWith('http') ? s : `http://127.0.0.1/${s.replace(/^\/+/, '')}`);
      return (parsed.searchParams.get('token') || '').trim();
    } catch {
      return '';
    }
  }
  return s;
}

async function readBoundedFormToken(req, { maxBytes = 4096 } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      const err = new Error('Bootstrap payload too large.');
      // @ts-ignore
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  const params = new URLSearchParams(body);
  return extractBootstrapToken(params.get('token') || '');
}

function renderAuthRequiredPage({ error = '' } = {}) {
  const errHtml = error
    ? `<div class="err" role="alert">${error === 'invalid' ? 'Token invalid or expired. Copy the latest URL from your terminal or run <code>docker restart roleveda-dashboard</code>.' : 'Unable to start session.'}</div>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RoleVeda — Local Session Required</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
  body{font-family:"Inter","Segoe UI Variable","Segoe UI",system-ui,sans-serif;background:#0b0d12;background-image:radial-gradient(820px 380px at 50% -10%,rgba(59,130,246,0.18),transparent 65%);color:#eef2f7;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}
  main{max-width:460px;width:100%;background:#141821;border:1px solid #252d3c;border-radius:16px;padding:32px;box-shadow:0 28px 80px rgba(0,0,0,0.6),0 1px 0 rgba(255,255,255,0.04) inset}
  .head{display:flex;align-items:center;gap:12px;margin-bottom:18px}
  .head img{width:42px;height:42px;border-radius:11px;box-shadow:0 6px 18px rgba(0,0,0,0.4)}
  .head b{font-size:19px;letter-spacing:-0.025em}
  .head b span{color:#7db4ff}
  .sub{font-size:11px;color:#6c798f;text-transform:uppercase;letter-spacing:0.08em;font-weight:600;margin-top:2px}
  h1{margin:0 0 10px;font-size:17px;font-weight:600}
  p{margin:0 0 10px;color:#98a4b8;line-height:1.55;font-size:13.5px}
  code{background:#1b202b;border:1px solid #252d3c;padding:2px 7px;border-radius:5px;color:#7db4ff;font-family:"Cascadia Code",Consolas,monospace;font-size:12px}
  form{margin-top:18px;display:flex;flex-direction:column;gap:10px}
  label{font-size:12px;color:#98a4b8;font-weight:500}
  input{background:#0b0d12;border:1px solid #252d3c;border-radius:9px;padding:10px 12px;color:#eef2f7;font-size:13px;font-family:"Cascadia Code",Consolas,monospace;outline:none}
  input:focus{border-color:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,0.2)}
  button{background:linear-gradient(135deg,#3b82f6,#2563eb);color:#fff;border:0;border-radius:9px;padding:10px 14px;font-weight:600;font-size:13.5px;cursor:pointer}
  button:hover{filter:brightness(1.08)}
  .err{margin-top:14px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.35);color:#fca5a5;border-radius:9px;padding:10px 12px;font-size:12.5px;line-height:1.45}
</style></head>
<body><main>
  <div class="head"><img src="/logo.svg" alt="RoleVeda"><div><b>Role<span>Veda</span></b><div class="sub">Local Command Center</div></div></div>
  <h1>Local session required</h1>
  <p>RoleVeda is locked strictly to your local launch session on <code>127.0.0.1</code>.</p>
  <p>Open the one-time bootstrap URL printed by <code>npm.cmd run dashboard</code> or <code>docker logs roleveda-dashboard</code>, or paste it below:</p>
  ${errHtml}
  <form method="POST" action="/auth/bootstrap" autocomplete="off">
    <label for="rv-token">Bootstrap URL or launch token</label>
    <input id="rv-token" name="token" type="password" placeholder="Paste full URL or 64-char token" required>
    <button type="submit">Unlock RoleVeda</button>
  </form>
</main></body></html>`;
}

export function createDashboardServer({
  host = DASHBOARD_BIND_HOST,
  port = 3847,
  kbDir,
  jobsDir,
  docsDir,
  appsDir,
  dashboardDir,
  profileDir,
  autoLocalSession = false,
  sessions = createSessionManager(),
  services = null,
} = {}) {
  assertStrictLoopbackBind(host);
  const svc = services ?? createDashboardServices({ kbDir, jobsDir, docsDir, appsDir, dashboardDir, profileDir });
  const limiter = createRateLimiter();
  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // 1. Strict Host / Origin / Fetch-Metadata guard on EVERY request
      const headerGuard = checkLoopbackRequestHeaders(req.headers, boundPort || null);
      if (!headerGuard.ok) {
        return sendJson(res, headerGuard.status, { error: headerGuard.reason });
      }

      // 2. Refuse CORS preflight explicitly (zero cross-origin access!)
      if (method === 'OPTIONS') {
        return sendJson(res, 405, { error: 'Cross-origin preflight requests are not allowed.' });
      }

      // 3. One-time short-lived bootstrap exchange -> HttpOnly SameSite=Strict session cookie
      if (pathname === '/auth/bootstrap' && (method === 'GET' || method === 'POST')) {
        if (!limiter.allow('bootstrap', { max: 15, windowMs: 60_000 })) {
          return sendJson(res, 429, { error: 'Too many bootstrap attempts.' });
        }
        const token = method === 'POST'
          ? await readBoundedFormToken(req)
          : extractBootstrapToken(url.searchParams.get('token') || '');
        const issued = sessions.exchangeBootstrapToken(token);
        if (!issued) {
          return sendHtml(res, 401, renderAuthRequiredPage({ error: 'invalid' }));
        }
        res.writeHead(303, {
          ...buildSecurityHeaders({ isApi: false }),
          'Set-Cookie': sessions.formatSetCookie(issued.sessionId, issued.maxAgeSec),
          Location: '/',
        });
        res.end();
        return;
      }

      // 4. Permanently disable unsafe legacy CLI / proxy / credential routes (403)
      if (isDisabledLegacyRoute(pathname)) {
        return sendJson(res, 403, { error: 'Legacy route permanently disabled by local-first security policy.' });
      }

      // 5. Authenticate session for ALL API routes
      const session = sessions.verifySessionCookie(req.headers.cookie);

      if (pathname.startsWith('/api/')) {
        if (!session) {
          return sendJson(res, 401, { error: 'Authentication required.' });
        }

        // State-changing requests MUST include valid per-session CSRF header
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
          if (!sessions.verifyCsrf(session, req.headers)) {
            return sendJson(res, 403, { error: 'Invalid or missing CSRF token.' });
          }
          if (!limiter.allow(`mut:${session.sessionId.slice(0, 8)}`, { max: 120, windowMs: 60_000 })) {
            return sendJson(res, 429, { error: 'Rate limit exceeded.' });
          }
        }

        // Session info & logout
        if (pathname === '/api/session' && method === 'GET') {
          return sendJson(res, 200, { authenticated: true, csrf_token: session.csrfToken, bind_host: '127.0.0.1' });
        }
        if (pathname === '/api/logout' && method === 'POST') {
          sessions.revokeSession(session.sessionId);
          return sendJson(res, 200, { logged_out: true }, { 'Set-Cookie': sessions.formatClearCookie() });
        }

        // Overview & Briefing
        if (pathname === '/api/overview' && method === 'GET') {
          return sendJson(res, 200, svc.getOverview());
        }
        if (pathname === '/api/overview/briefing-ai' && method === 'POST') {
          if (!limiter.allow('ai:brief', { max: 6, windowMs: 60_000 })) return sendJson(res, 429, { error: 'Rate limit exceeded.' });
          return sendJson(res, 200, await svc.generateBriefingNarrative());
        }
        if (pathname === '/api/search' && method === 'GET') {
          return sendJson(res, 200, svc.globalSearch(url.searchParams.get('q') || ''));
        }

        // Tasks
        if (pathname === '/api/tasks' && method === 'GET') {
          return sendJson(res, 200, { tasks: svc.taskManager.list(), queue: svc.taskManager.queueSummary() });
        }
        const taskCancelMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
        if (taskCancelMatch && method === 'POST') {
          const cancelled = svc.taskManager.cancel(taskCancelMatch[1]);
          if (!cancelled) return sendJson(res, 404, { error: 'Task not found.' });
          return sendJson(res, 200, cancelled);
        }

        // Discovery & Jobs
        if (pathname === '/api/discovery/sources' && method === 'GET') {
          return sendJson(res, 200, svc.getDiscoverySources());
        }
        const srcMatch = pathname.match(/^\/api\/discovery\/sources\/([^/]+)$/);
        if (srcMatch && method === 'PATCH') {
          const body = await readBoundedJson(req);
          return sendJson(res, 200, svc.toggleSource(srcMatch[1], body.enabled));
        }
        if (pathname === '/api/discovery/search-profile' && method === 'PUT') {
          const body = await readBoundedJson(req);
          return sendJson(res, 200, svc.updateSearchProfile(body));
        }
        if (pathname === '/api/discovery/scan' && method === 'POST') {
          if (!limiter.allow('scan', { max: 6, windowMs: 60_000 })) return sendJson(res, 429, { error: 'Scan rate limit exceeded.' });
          const body = await readBoundedJson(req);
          return sendJson(res, 202, svc.startScanTask(body));
        }
        if (pathname === '/api/discovery/archive' && method === 'GET') {
          return sendJson(res, 200, { items: svc.getArchivedJobs() });
        }
        if (pathname === '/api/jobs' && method === 'GET') {
          return sendJson(res, 200, svc.listJobsPaginated(Object.fromEntries(url.searchParams.entries())));
        }
        if (pathname === '/api/jobs/manual' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 201, svc.addManualJobEntry(body));
        }
        if (pathname === '/api/jobs/import-url' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 200, await svc.importJobUrl(body.url));
        }
        const jobRefreshMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/refresh$/);
        if (jobRefreshMatch && method === 'POST') {
          return sendJson(res, 200, await svc.refreshJob(jobRefreshMatch[1]));
        }
        const jobDetailMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
        if (jobDetailMatch && method === 'GET') {
          const detail = svc.getJobDetail(jobDetailMatch[1]);
          if (!detail) return sendJson(res, 404, { error: 'Job not found.' });
          return sendJson(res, 200, detail);
        }

        // Matching
        if (pathname === '/api/matching/rankings' && method === 'GET') {
          return sendJson(res, 200, svc.getRankings({ includeIneligible: url.searchParams.get('include_ineligible') === 'true' }));
        }
        if (pathname === '/api/matching/evaluate' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 202, svc.startMatchTask(body));
        }

        // Candidate Profile / KB
        if (pathname === '/api/profile' && method === 'GET') {
          return sendJson(res, 200, svc.getProfile());
        }
        if (pathname === '/api/profile/facts' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 201, svc.addManualFact(body));
        }
        const factMatch = pathname.match(/^\/api\/profile\/facts\/([^/]+)$/);
        if (factMatch && method === 'PATCH') {
          const body = await readBoundedJson(req);
          return sendJson(res, 200, svc.reviewProfileFact(factMatch[1], body));
        }
        if (pathname === '/api/profile/import' && method === 'POST') {
          const body = await readBoundedJson(req, { maxBytes: 3 * 1024 * 1024 });
          return sendJson(res, 200, await svc.importProfileDocument(body));
        }
        if (pathname === '/api/profile/backup' && method === 'POST') {
          if (!limiter.allow('backup', { max: 5, windowMs: 60_000 })) return sendJson(res, 429, { error: 'Backup rate limit exceeded.' });
          return sendJson(res, 200, svc.backupProfile());
        }

        // Resume Studio
        if (pathname === '/api/resume' && method === 'GET') {
          return sendJson(res, 200, svc.getResumeOverview());
        }
        if (pathname === '/api/resume/variants' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 201, svc.createOrUpdateVariant(body));
        }
        if (pathname === '/api/resume/generate' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 202, svc.startResumeGenerationTask(body));
        }
        if (pathname === '/api/resume/cover-letter' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 202, svc.startCoverLetterTask(body));
        }
        if (pathname === '/api/resume/restore' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 200, svc.restoreDoc(body.ref));
        }
        if (pathname === '/api/resume/backup' && method === 'POST') {
          return sendJson(res, 200, svc.backupDocuments());
        }
        const docAssetMatch = pathname.match(/^\/api\/resume\/documents\/([^/]+)\/asset$/);
        if (docAssetMatch && method === 'GET') {
          const fmt = url.searchParams.get('format') || 'html';
          const kind = url.searchParams.get('kind') || 'resume';
          const asset = svc.getDocumentAsset(docAssetMatch[1], kind, fmt);
          if (!asset) return sendJson(res, 404, { error: 'Document asset not found.' });
          res.writeHead(200, {
            ...buildSecurityHeaders({ isApi: false, isSandboxFrame: asset.isSandbox }),
            'Content-Type': asset.contentType,
            'Content-Length': asset.body.byteLength,
          });
          res.end(asset.body);
          return;
        }
        const docVerifyMatch = pathname.match(/^\/api\/resume\/documents\/([^/]+)\/verify$/);
        if (docVerifyMatch && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 200, svc.verifyDocument(docVerifyMatch[1], body.kind));
        }
        const docDetailMatch = pathname.match(/^\/api\/resume\/documents\/([^/]+)$/);
        if (docDetailMatch && method === 'GET') {
          return sendJson(res, 200, svc.getDocumentDetail(docDetailMatch[1], url.searchParams.get('kind') || 'resume'));
        }

        // Application Copilot & Tracker
        if (pathname === '/api/applications' && method === 'GET') {
          return sendJson(res, 200, { items: svc.listApplications() });
        }
        if (pathname === '/api/applications/preflight' && method === 'POST') {
          const body = await readBoundedJson(req);
          const pre = svc.runPreflightForJob(body.job_id);
          if (!pre) return sendJson(res, 404, { error: 'Job not found.' });
          return sendJson(res, 200, pre);
        }
        if (pathname === '/api/applications/prepare' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 200, await svc.prepareApplication(body));
        }
        if (pathname === '/api/applications/answers' && method === 'GET') {
          return sendJson(res, 200, { items: svc.getAnswerBank() });
        }
        const ansMatch = pathname.match(/^\/api\/applications\/answers\/([^/]+)$/);
        if (ansMatch && method === 'PATCH') {
          const body = await readBoundedJson(req);
          const updated = svc.mutateAnswer(ansMatch[1], body);
          if (!updated) return sendJson(res, 404, { error: 'Answer not found.' });
          return sendJson(res, 200, updated);
        }
        if (pathname === '/api/applications/export' && method === 'GET') {
          const exp = svc.exportApplications(url.searchParams.get('format') || 'csv');
          res.writeHead(200, {
            ...buildSecurityHeaders({ isApi: true }),
            'Content-Type': exp.contentType,
            'Content-Disposition': `attachment; filename="${exp.filename}"`,
          });
          res.end(exp.body);
          return;
        }
        const appTransMatch = pathname.match(/^\/api\/applications\/([^/]+)\/transition$/);
        if (appTransMatch && method === 'POST') {
          const body = await readBoundedJson(req);
          const next = svc.transitionApplication(appTransMatch[1], body.next_state, body);
          if (!next) return sendJson(res, 404, { error: 'Application not found.' });
          return sendJson(res, 200, next);
        }
        const appNotesMatch = pathname.match(/^\/api\/applications\/([^/]+)\/notes$/);
        if (appNotesMatch && method === 'PATCH') {
          const body = await readBoundedJson(req);
          const next = svc.updateApplicationNotes(appNotesMatch[1], body.notes);
          if (!next) return sendJson(res, 404, { error: 'Application not found.' });
          return sendJson(res, 200, next);
        }
        const appDetailMatch = pathname.match(/^\/api\/applications\/([^/]+)$/);
        if (appDetailMatch && method === 'GET') {
          const detail = svc.getApplicationDetail(appDetailMatch[1]);
          if (!detail) return sendJson(res, 404, { error: 'Application not found.' });
          return sendJson(res, 200, detail);
        }

        // Browser Copilot Controls
        if (pathname === '/api/browser/status' && method === 'GET') {
          return sendJson(res, 200, svc.getBrowserStatus());
        }
        if (pathname === '/api/browser/close' && method === 'POST') {
          return sendJson(res, 200, await svc.browserClose());
        }
        const bInspectMatch = pathname.match(/^\/api\/browser\/([^/]+)\/inspect$/);
        if (bInspectMatch && method === 'POST') {
          const out = await svc.browserInspect(bInspectMatch[1]);
          if (!out) return sendJson(res, 404, { error: 'Application not found.' });
          return sendJson(res, 200, out);
        }
        const bPrefillMatch = pathname.match(/^\/api\/browser\/([^/]+)\/prefill$/);
        if (bPrefillMatch && method === 'POST') {
          const body = await readBoundedJson(req);
          const out = await svc.browserPrefill(bPrefillMatch[1], body);
          if (!out) return sendJson(res, 404, { error: 'Application not found.' });
          return sendJson(res, 200, out);
        }

        // Interviews & Follow-ups
        if (pathname === '/api/interviews' && method === 'GET') {
          return sendJson(res, 200, svc.getInterviewsAndFollowups());
        }
        if (pathname === '/api/interviews' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 201, svc.createInterview(body));
        }
        const intIcsMatch = pathname.match(/^\/api\/interviews\/([^/]+)\/ics$/);
        if (intIcsMatch && method === 'GET') {
          const ics = svc.exportInterviewIcs(intIcsMatch[1]);
          if (!ics) return sendJson(res, 404, { error: 'Interview not found or invalid date.' });
          res.writeHead(200, {
            ...buildSecurityHeaders({ isApi: true }),
            'Content-Type': 'text/calendar; charset=utf-8',
            'Content-Disposition': `attachment; filename="interview-${intIcsMatch[1]}.ics"`,
          });
          res.end(ics);
          return;
        }
        const intPatchMatch = pathname.match(/^\/api\/interviews\/([^/]+)$/);
        if (intPatchMatch && method === 'PATCH') {
          const body = await readBoundedJson(req);
          const out = svc.updateInterview(intPatchMatch[1], body);
          if (!out) return sendJson(res, 404, { error: 'Interview not found.' });
          return sendJson(res, 200, out);
        }
        if (pathname === '/api/followups' && method === 'POST') {
          const body = await readBoundedJson(req);
          return sendJson(res, 201, svc.createFollowup(body));
        }
        const fuMatch = pathname.match(/^\/api\/followups\/([^/]+)$/);
        if (fuMatch && method === 'PATCH') {
          const body = await readBoundedJson(req);
          return sendJson(res, 200, svc.setFollowupStatus(fuMatch[1], body.status));
        }

        // Analytics
        if (pathname === '/api/analytics' && method === 'GET') {
          return sendJson(res, 200, svc.getAnalytics(url.searchParams.get('range') || 'all'));
        }
        if (pathname === '/api/analytics/export' && method === 'GET') {
          const range = url.searchParams.get('range') || 'all';
          const fmt = url.searchParams.get('format') || 'csv';
          if (fmt === 'json') {
            return sendJson(res, 200, svc.getAnalytics(range), { 'Content-Disposition': 'attachment; filename="roleveda-analytics.json"' });
          }
          const csv = svc.exportAnalyticsCsv(range);
          res.writeHead(200, {
            ...buildSecurityHeaders({ isApi: true }),
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="roleveda-analytics.csv"',
          });
          res.end(csv);
          return;
        }

        // System Monitor & Settings
        if (pathname === '/api/system' && method === 'GET') {
          return sendJson(res, 200, await svc.getSystemStatus({ probeOllama: url.searchParams.get('probe') === 'true' }));
        }
        if (pathname === '/api/settings' && method === 'GET') {
          return sendJson(res, 200, svc.getSettings());
        }
        if (pathname === '/api/settings' && method === 'PUT') {
          const body = await readBoundedJson(req);
          return sendJson(res, 200, svc.updateSettings(body));
        }

        // Unknown API routes fail closed!
        return sendJson(res, 404, { error: 'Unknown API endpoint.' });
      }

      // 6. Serve UI shell only to authenticated local session (except static CSS/JS/logo)
      if (pathname === '/favicon.ico' && method === 'GET') {
        const icoPath = join(UI_ROOT, 'favicon.svg');
        if (existsSync(icoPath)) {
          const ico = readFileSync(icoPath);
          res.writeHead(200, { ...buildSecurityHeaders({ isApi: false }), 'Content-Type': 'image/svg+xml', 'Content-Length': ico.byteLength });
          res.end(ico);
          return;
        }
        res.writeHead(204, buildSecurityHeaders({ isApi: false }));
        res.end();
        return;
      }
      const extraHeaders = {};
      if ((pathname === '/' || pathname === '/index.html') && !session) {
        const sfd = String(req.headers?.['sec-fetch-dest'] ?? '').trim().toLowerCase();
        const isSafeDocumentNav = method === 'GET' && (!sfd || sfd === 'document');
        if (autoLocalSession && isSafeDocumentNav) {
          const issued = sessions.issueLocalSession();
          extraHeaders['Set-Cookie'] = sessions.formatSetCookie(issued.sessionId, issued.maxAgeSec);
        } else {
          return sendHtml(res, 401, renderAuthRequiredPage());
        }
      }

      const asset = STATIC_ASSETS.get(pathname);
      if (!asset || method !== 'GET') {
        return sendJson(res, 404, { error: 'Not found.' });
      }
      const filePath = join(UI_ROOT, asset.file);
      if (!existsSync(filePath)) {
        return sendJson(res, 404, { error: 'UI asset missing.' });
      }
      const content = readFileSync(filePath);
      res.writeHead(200, {
        ...buildSecurityHeaders({ isApi: false }),
        'Content-Type': asset.type,
        'Content-Length': content.byteLength,
        ...extraHeaders,
      });
      res.end(content);
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      sendJson(res, status, { error: sanitizePublicError(err) });
    }
  });

  return {
    server,
    sessions,
    services: svc,
    async listen() {
      await new Promise((res, rej) => {
        server.once('error', rej);
        server.listen(port, DASHBOARD_BIND_HOST, () => res());
      });
      const addr = server.address();
      if (addr && typeof addr === 'object') boundPort = addr.port;
      return { host: DASHBOARD_BIND_HOST, port: boundPort };
    },
    async close() {
      await svc.shutdown();
      await new Promise((res) => server.close(() => res()));
    },
  };
}

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) continue;
    const eq = t.indexOf('=');
    if (eq !== -1) flags[t.slice(2, eq)] = t.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) { flags[t.slice(2)] = argv[++i]; }
    else flags[t.slice(2)] = true;
  }
  return flags;
}

if (isMainModule(import.meta.url)) {
  const flags = parseCliFlags(process.argv.slice(2));
  if (flags.host && String(flags.host) !== '127.0.0.1') {
    console.error('ERROR: RoleVeda Dashboard binds strictly to 127.0.0.1.');
    process.exit(1);
  }
  const port = flags.port ? Number(flags.port) : 3847;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('ERROR: Invalid --port (must be 1..65535).');
    process.exit(1);
  }
  const app = createDashboardServer({
    host: DASHBOARD_BIND_HOST,
    port,
    kbDir: flags['kb-dir'],
    jobsDir: flags['jobs-dir'],
    docsDir: flags['docs-dir'],
    appsDir: flags['apps-dir'],
    dashboardDir: flags['dashboard-dir'],
    profileDir: flags['profile-dir'],
  });

  app.listen().then(({ host, port: bound }) => {
    const bootstrapUrl = `http://${host}:${bound}/auth/bootstrap?token=${app.sessions.getBootstrapToken()}`;
    console.log('RoleVeda — Local Career Command Center');
    console.log(`Listening strictly on: http://${host}:${bound} (loopback only)`);
    console.log('Legacy CLI-spawning routes: DISABLED (403)');
    console.log('Open this one-time URL in your browser (expires in 120s, never share or bookmark):');
    console.log(`  ${bootstrapUrl}`);
    console.log('Press Ctrl+C to stop cleanly.');
    if (!flags['no-open'] && process.platform === 'win32') {
      execFile('rundll32.exe', ['url.dll,FileProtocolHandler', bootstrapUrl], { windowsHide: true }, () => {});
    }
  }).catch((err) => {
    console.error(`ERROR: Failed to start dashboard server: ${err.message}`);
    process.exit(1);
  });

  const shutdown = () => {
    console.log('\nStopping RoleVeda Command Center...');
    app.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
