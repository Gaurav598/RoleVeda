// Views: Overview / Daily Briefing, Job Discovery, Job Explorer & Detail, Job Matching

import {
  api,
  emptyState,
  esc,
  formatDate,
  formatDateTime,
  kpiCard,
  openDialog,
  progressBar,
  statusBadge,
  svgBarChart,
  toast,
} from './components.js';

export async function renderOverview(root, navigate) {
  const data = await api('/api/overview');
  const k = data.kpis;
  const b = data.briefing;

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">RoleVeda Command Center</h1>
        <p class="page-desc">Local-first overview computed strictly from persisted records. Updated ${esc(formatDateTime(data.generated_at))}.</p>
      </div>
      <div class="btn-row">
        <button id="ov-ai-brief" class="btn btn-sm" type="button">Summarize with Local AI</button>
        <button id="ov-refresh" class="btn btn-primary btn-sm" type="button">Refresh Briefing</button>
      </div>
    </div>

    <div id="ov-ai-out" class="hidden notice notice-info"></div>

    <div class="btn-row" style="margin-bottom:16px">
      <button class="btn btn-surface btn-sm" type="button" data-go="/profile">+ Import Profile</button>
      <button class="btn btn-surface btn-sm" type="button" data-go="/discovery">Scan Jobs</button>
      <button class="btn btn-surface btn-sm" type="button" data-go="/matching">Run Matching</button>
      <button class="btn btn-surface btn-sm" type="button" data-go="/resume">Resume Studio</button>
      <button class="btn btn-surface btn-sm" type="button" data-go="/tracker">Open Tracker</button>
    </div>

    <div class="grid grid-4">
      ${kpiCard('Active Discovered Jobs', k.active_jobs, `${k.total_jobs} total • ${k.new_since_last_scan} new`)}
      ${kpiCard('Strong / Excellent Matches', k.excellent_and_strong_matches, `${k.jobs_needing_review} review • ${k.ineligible_jobs} ineligible`)}
      ${kpiCard('Applications Tracked', k.total_applications, `${k.upcoming_interviews} interviews • ${k.upcoming_followups} follow-ups due`)}
      ${kpiCard('Awaiting Action', k.pending_candidate_facts + k.resumes_awaiting_review + k.pending_application_answers, `${k.pending_candidate_facts} facts • ${k.resumes_awaiting_review} docs • ${k.pending_application_answers} answers`)}
    </div>

    <div class="grid grid-2 section-gap">
      <section class="card">
        <div class="card-header"><h2 class="card-title">Smart Action Queue</h2><span class="badge badge-neutral">Advisory only</span></div>
        ${data.smart_tasks.length
          ? `<ul class="list-plain">${data.smart_tasks.map((t) => `<li class="list-row"><div>${statusBadge(t.severity)} <span>${esc(t.title)}</span></div><button type="button" class="btn btn-sm" data-go="${esc(t.route)}">${esc(t.action_label)}</button></li>`).join('')}</ul>`
          : emptyState('All clear', 'No urgent local actions detected right now. Run a manual job scan or import your profile when ready.', `<button class="btn btn-primary btn-sm" type="button" data-go="/discovery">Open Job Discovery</button>`)}
      </section>

      <section class="card">
        <div class="card-header"><h2 class="card-title">Frequently Missing Required Skills</h2><a href="#/analytics" class="small">Full analytics →</a></div>
        ${svgBarChart(b.frequently_missing_skills.map((x) => ({ label: x.skill, count: x.count })), { title: 'Missing required skills' })}
      </section>
    </div>

    <div class="grid grid-2 section-gap">
      <section class="card">
        <div class="card-header"><h2 class="card-title">High-Relevance Opportunities</h2><a href="#/matching" class="small">Open Matching →</a></div>
        ${b.new_high_relevance.length
          ? `<ul class="list-plain">${b.new_high_relevance.map((j) => `<li class="list-row"><div><strong><a href="#/jobs/${encodeURIComponent(j.job_id)}">${esc(j.company)} — ${esc(j.job_title)}</a></strong><div class="small muted">${esc(j.recommendation.replace(/_/g, ' '))}</div></div><span class="badge badge-ok">${esc(j.match_score ?? 'N/A')}</span></li>`).join('')}</ul>`
          : `<p class="muted small">No evaluated strong matches yet. Evaluate discovered jobs in Job Matching.</p>`}
      </section>

      <section class="card">
        <div class="card-header"><h2 class="card-title">Recent Local Activity</h2><span class="small faint">Last ${data.activity.length} events</span></div>
        ${data.activity.length
          ? `<ul class="list-plain">${data.activity.slice(0, 8).map((ev) => `<li class="list-row"><div><span class="badge badge-neutral">${esc(ev.kind)}</span> ${esc(ev.summary)}</div><span class="small faint">${esc(formatDate(ev.at))}</span></li>`).join('')}</ul>`
          : `<p class="muted small">Activity will appear here as you import facts, evaluate jobs, generate resumes, and track applications.</p>`}
      </section>
    </div>

    <div class="grid grid-3 section-gap">
      <section class="card">
        <h2 class="card-title">Follow-ups Due (7 days)</h2>
        ${b.followups_due.length
          ? `<ul class="list-plain mt-8">${b.followups_due.map((f) => `<li class="list-row"><span>${esc(f.kind)}</span><span class="small">${esc(f.due_date)}</span></li>`).join('')}</ul>`
          : `<p class="muted small mt-8">No follow-ups due.</p>`}
      </section>
      <section class="card">
        <h2 class="card-title">Approaching Interviews</h2>
        ${b.interviews_approaching.length
          ? `<ul class="list-plain mt-8">${b.interviews_approaching.map((i) => `<li class="list-row"><span>${esc(i.company)} — ${esc(i.round)}</span><span class="small">${esc(formatDate(i.scheduled_at))}</span></li>`).join('')}</ul>`
          : `<p class="muted small mt-8">No upcoming interviews scheduled.</p>`}
      </section>
      <section class="card">
        <h2 class="card-title">Approaching Deadlines</h2>
        ${b.approaching_deadlines.length
          ? `<ul class="list-plain mt-8">${b.approaching_deadlines.map((d) => `<li class="list-row"><span>${esc(d.company)} — ${esc(d.job_title)}</span><span class="small">${esc(d.deadline)}</span></li>`).join('')}</ul>`
          : `<p class="muted small mt-8">No job deadlines within 7 days.</p>`}
      </section>
    </div>
  `;

  root.querySelectorAll('[data-go]').forEach((btn) => btn.addEventListener('click', () => navigate(btn.getAttribute('data-go'))));
  root.querySelector('#ov-refresh').onclick = () => renderOverview(root, navigate);
  root.querySelector('#ov-ai-brief').onclick = async (e) => {
    const btn = e.currentTarget;
    const out = root.querySelector('#ov-ai-out');
    btn.disabled = true;
    out.classList.remove('hidden');
    out.textContent = 'Running local Ornith summary (unloads after completion)…';
    try {
      const res = await api('/api/overview/briefing-ai', { method: 'POST', body: {} });
      out.innerHTML = `<strong>Local AI Narrative (advisory only — ${esc(res.model)}):</strong> ${esc(res.narrative)}`;
    } catch (err) {
      out.className = 'notice notice-err';
      out.textContent = `Local AI unavailable: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  };
}

export async function renderDiscovery(root, navigate) {
  const data = await api('/api/discovery/sources');
  const sp = data.search_profile || {};
  const csvVal = (arr) => (arr || []).join(', ');

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Job Discovery</h1>
        <p class="page-desc">Reviewed public sources only. HTTPS, SSRF/DNS guards, robots.txt checks, and max ${esc(data.global_policy?.max_concurrent_providers ?? 2)} concurrent requests enforced.</p>
      </div>
      <div class="btn-row">
        <button id="disc-import-url" class="btn btn-sm" type="button">Import Job URL</button>
        <button id="disc-add-manual" class="btn btn-sm" type="button">Add Manual Job</button>
        <button id="disc-scan" class="btn btn-primary btn-sm" type="button">Run Manual Scan</button>
      </div>
    </div>

    <div class="grid grid-2">
      <section class="card">
        <div class="card-header"><h2 class="card-title">Search Configuration</h2><span class="badge badge-neutral">Verified KB + override</span></div>
        <form id="sp-form" class="form-grid">
          <label class="field">Preferred Titles (comma-sep)<input name="preferred_titles" value="${esc(csvVal(sp.preferred_titles))}"></label>
          <label class="field">Keywords (comma-sep)<input name="search_keywords" value="${esc(csvVal(sp.search_keywords))}"></label>
          <label class="field">Cities<input name="preferred_cities" value="${esc(csvVal(sp.preferred_cities))}"></label>
          <label class="field">Countries<input name="preferred_countries" value="${esc(csvVal(sp.preferred_countries))}"></label>
          <label class="field">Work Modes (remote, hybrid, onsite)<input name="work_modes" value="${esc(csvVal(sp.work_modes))}"></label>
          <label class="field">Employment Types<input name="employment_types" value="${esc(csvVal(sp.employment_types))}"></label>
          <label class="field">Preferred Tech Stack<input name="preferred_tech_stack" value="${esc(csvVal(sp.preferred_tech_stack))}"></label>
          <label class="field">Excluded Keywords<input name="excluded_keywords" value="${esc(csvVal(sp.excluded_keywords))}"></label>
          <label class="field">Max Posting Age (days)<input name="max_posting_age_days" type="number" min="1" max="365" value="${esc(sp.max_posting_age_days ?? 30)}"></label>
          <div style="grid-column:1/-1" class="btn-row"><button class="btn btn-primary btn-sm" type="submit">Save Search Profile</button></div>
        </form>
      </section>

      <section class="card">
        <div class="card-header"><h2 class="card-title">Scan History &amp; Archive</h2><span class="badge badge-neutral">${esc(data.archived_count)} archived</span></div>
        ${data.recent_scans.length
          ? `<ul class="list-plain">${data.recent_scans.slice(0, 6).map((s) => `<li class="list-row"><span>${esc(formatDateTime(s.finished_at || s.started_at))}</span><span class="small muted">Fetched ${esc(s.stats?.fetched ?? 0)} • Added ${esc(s.stats?.added ?? 0)}</span></li>`).join('')}</ul>`
          : `<p class="muted small">No scans run yet. Automatic background scanning is disabled by default.</p>`}
      </section>
    </div>

    <section class="card section-gap">
      <div class="card-header"><h2 class="card-title">Configured Source Registry</h2><span class="small faint">${data.sources.length} sources reviewed</span></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Source</th><th>Type</th><th>Status</th><th>Rate Limit</th><th>Last Outcome</th><th>Action</th></tr></thead>
          <tbody>
            ${data.sources.map((s) => `<tr>
              <td><strong>${esc(s.display_name)}</strong><div class="small faint mono">${esc(s.id)}</div></td>
              <td>${esc(s.source_type)}</td>
              <td>${statusBadge(s.enabled ? 'active' : 'disabled')}</td>
              <td class="small">${esc(s.rate_limit?.min_interval_ms ?? 1500)} ms / max ${esc(s.rate_limit?.max_pages ?? 1)}p</td>
              <td class="small muted">${esc(s.state?.last_error || (s.state?.last_success_at ? formatDate(s.state.last_success_at) : 'Never'))}</td>
              <td>${s.trust_status === 'blocked' ? `<span class="badge badge-err">Blocked</span>` : `<button type="button" class="btn btn-sm" data-toggle="${esc(s.id)}" data-next="${s.enabled ? '0' : '1'}">${s.enabled ? 'Disable' : 'Enable'}</button>`}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;

  const split = (val) => String(val || '').split(',').map((x) => x.trim()).filter(Boolean);
  root.querySelector('#sp-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    try {
      await api('/api/discovery/search-profile', {
        method: 'PUT',
        body: {
          preferred_titles: split(fd.get('preferred_titles')),
          search_keywords: split(fd.get('search_keywords')),
          preferred_cities: split(fd.get('preferred_cities')),
          preferred_countries: split(fd.get('preferred_countries')),
          work_modes: split(fd.get('work_modes')),
          employment_types: split(fd.get('employment_types')),
          preferred_tech_stack: split(fd.get('preferred_tech_stack')),
          excluded_keywords: split(fd.get('excluded_keywords')),
          max_posting_age_days: Number(fd.get('max_posting_age_days') || 30),
        },
      });
      toast('Search profile saved.');
    } catch (err) { toast(err.message, 'err'); }
  };

  root.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/discovery/sources/${encodeURIComponent(btn.dataset.toggle)}`, { method: 'PATCH', body: { enabled: btn.dataset.next === '1' } });
        toast('Source updated.');
        renderDiscovery(root, navigate);
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  root.querySelector('#disc-scan').onclick = () => {
    openDialog({
      title: 'Run Manual Job Scan',
      bodyHtml: `<label class="field">Optional keyword filter<input id="scan-q" placeholder="e.g. Node.js backend"></label><label class="field mt-8">Optional location filter<input id="scan-loc" placeholder="e.g. Bengaluru or Remote"></label><label class="field mt-8">Max pages per source (1–5)<input id="scan-pages" type="number" min="1" max="5" value="2"></label>`,
      actions: [{
        label: 'Start Scan Task',
        cls: 'btn-primary',
        onClick: async (modal) => {
          const task = await api('/api/discovery/scan', {
            method: 'POST',
            body: {
              query: modal.querySelector('#scan-q').value,
              location: modal.querySelector('#scan-loc').value,
              maxPages: Number(modal.querySelector('#scan-pages').value || 2),
            },
          });
          toast(`Scan queued (${task.task_id}). Open Tasks drawer to track progress.`);
        },
      }],
    });
  };

  root.querySelector('#disc-import-url').onclick = () => {
    openDialog({
      title: 'Import Individual Job URL',
      bodyHtml: `<p class="small muted">Must be an HTTPS URL on an allowed host (LinkedIn, Glassdoor, Indeed, Naukri are refused).</p><label class="field">Job URL<input id="imp-url" type="url" placeholder="https://boards.greenhouse.io/..."></label>`,
      actions: [{
        label: 'Import',
        cls: 'btn-primary',
        onClick: async (modal) => {
          const res = await api('/api/jobs/import-url', { method: 'POST', body: { url: modal.querySelector('#imp-url').value } });
          toast(`Imported job ${res.job?.job_id || ''}.`);
        },
      }],
    });
  };

  root.querySelector('#disc-add-manual').onclick = () => {
    openDialog({
      title: 'Add Manual Job Entry',
      bodyHtml: `<div class="form-grid"><label class="field">Company *<input id="mj-co"></label><label class="field">Job Title *<input id="mj-title"></label><label class="field">Location<input id="mj-loc"></label><label class="field">Work Mode<select id="mj-wm"><option value="">Unspecified</option><option value="remote">Remote</option><option value="hybrid">Hybrid</option><option value="onsite">Onsite</option></select></label><label class="field">Application URL<input id="mj-url" type="url"></label><label class="field">Required Skills (comma-sep)<input id="mj-sk"></label></div><label class="field mt-8">Description<textarea id="mj-desc"></textarea></label>`,
      actions: [{
        label: 'Save Job',
        cls: 'btn-primary',
        onClick: async (modal) => {
          await api('/api/jobs/manual', {
            method: 'POST',
            body: {
              company: modal.querySelector('#mj-co').value,
              job_title: modal.querySelector('#mj-title').value,
              location: modal.querySelector('#mj-loc').value,
              work_mode: modal.querySelector('#mj-wm').value || null,
              job_url: modal.querySelector('#mj-url').value,
              required_skills: split(modal.querySelector('#mj-sk').value),
              description: modal.querySelector('#mj-desc').value,
            },
          });
          toast('Manual job added.');
        },
      }],
    });
  };
}

export async function renderJobs(root, navigate) {
  let state = { q: '', work_mode: '', eligibility: '', recommendation: '', source_id: '', page: 1 };

  async function draw() {
    const qs = new URLSearchParams(Object.entries(state).filter(([, v]) => v !== '' && v !== null));
    const data = await api(`/api/jobs?${qs.toString()}`);
    const totalPages = Math.max(1, Math.ceil(data.total / data.page_size));

    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Job Explorer</h1>
          <p class="page-desc">Paginated local job feed (${data.total} match${data.total === 1 ? '' : 'es'}). Click any job for provenance, eligibility, and matching evidence.</p>
        </div>
        <button class="btn btn-sm" id="je-add" type="button">Add Job</button>
      </div>

      <form id="je-filters" class="filter-bar card">
        <label class="field">Search<input name="q" value="${esc(state.q)}" placeholder="Title, company, skill…"></label>
        <label class="field">Work Mode<select name="work_mode"><option value="">All</option><option value="remote" ${state.work_mode === 'remote' ? 'selected' : ''}>Remote</option><option value="hybrid" ${state.work_mode === 'hybrid' ? 'selected' : ''}>Hybrid</option><option value="onsite" ${state.work_mode === 'onsite' ? 'selected' : ''}>Onsite</option></select></label>
        <label class="field">Eligibility<select name="eligibility"><option value="">All</option><option value="eligible" ${state.eligibility === 'eligible' ? 'selected' : ''}>Eligible</option><option value="needs_review" ${state.eligibility === 'needs_review' ? 'selected' : ''}>Needs Review</option><option value="not_eligible" ${state.eligibility === 'not_eligible' ? 'selected' : ''}>Not Eligible</option><option value="unevaluated" ${state.eligibility === 'unevaluated' ? 'selected' : ''}>Unevaluated</option></select></label>
        <label class="field">Source<input name="source_id" value="${esc(state.source_id)}" placeholder="e.g. arbeitnow"></label>
        <button class="btn btn-primary btn-sm" type="submit">Apply</button>
      </form>

      ${data.items.length
        ? `<div class="table-wrap"><table>
            <thead><tr><th>Role &amp; Company</th><th>Location / Mode</th><th>Source</th><th>Status</th><th>Eligibility</th><th>Score</th></tr></thead>
            <tbody>${data.items.map((j) => `<tr>
              <td><strong><a href="#/jobs/${encodeURIComponent(j.job_id)}">${esc(j.job_title)}</a></strong><div class="small muted">${esc(j.company)}</div></td>
              <td class="small">${esc(j.location || 'Unspecified')}<div class="faint">${esc(j.work_mode || '—')}</div></td>
              <td class="small mono">${esc(j.source_id)}</td>
              <td>${statusBadge(j.posting_status)}</td>
              <td>${j.evaluation?.eligibility_status ? statusBadge(j.evaluation.eligibility_status) : `<span class="small faint">Not evaluated</span>`}</td>
              <td>${j.evaluation?.match_score !== null && j.evaluation?.match_score !== undefined ? `<strong>${esc(j.evaluation.match_score)}</strong>` : '—'}</td>
            </tr>`).join('')}</tbody>
          </table></div>
          <div class="pagination"><span>Page ${data.page} of ${totalPages} (${data.total} total)</span><div class="btn-row"><button type="button" class="btn btn-sm" id="pg-prev" ${data.page <= 1 ? 'disabled' : ''}>Prev</button><button type="button" class="btn btn-sm" id="pg-next" ${data.page >= totalPages ? 'disabled' : ''}>Next</button></div></div>`
        : emptyState('No jobs discovered yet', 'Enable reviewed sources and run a manual scan in Job Discovery, or add a job manually.', `<button type="button" class="btn btn-primary btn-sm" id="je-go-disc">Go to Job Discovery</button>`)}
    `;

    root.querySelector('#je-filters').onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      state = { ...state, q: fd.get('q'), work_mode: fd.get('work_mode'), eligibility: fd.get('eligibility'), source_id: fd.get('source_id'), page: 1 };
      draw();
    };
    root.querySelector('#pg-prev')?.addEventListener('click', () => { state.page -= 1; draw(); });
    root.querySelector('#pg-next')?.addEventListener('click', () => { state.page += 1; draw(); });
    root.querySelector('#je-go-disc')?.addEventListener('click', () => navigate('/discovery'));
    root.querySelector('#je-add').onclick = () => navigate('/discovery');
  }
  await draw();
}

export async function renderJobDetail(root, jobId, navigate) {
  const { job, evaluation: ev, application: app, latest_package: pkg } = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">${esc(job.job_title)}</h1>
        <p class="page-desc">${esc(job.company)} • ${esc(job.location || 'Unspecified')} • ${esc(job.work_mode || '—')} • Source: <span class="mono">${esc(job.source_id)}</span></p>
      </div>
      <div class="btn-row">
        <button id="jd-eval" class="btn btn-sm" type="button">Evaluate Match</button>
        <button id="jd-resume" class="btn btn-sm" type="button">Tailor Resume Pack</button>
        <button id="jd-apply" class="btn btn-primary btn-sm" type="button">${app ? 'Open Application' : 'Prepare Application'}</button>
        ${/^https?:\/\//i.test(job.application_url || job.job_url || '') ? `<a class="btn btn-sm" href="${esc(job.application_url || job.job_url)}" target="_blank" rel="noopener noreferrer">Open Posting ↗</a>` : ''}
      </div>
    </div>

    <div class="grid grid-3">
      <div class="card"><div class="kpi-label">Eligibility</div><div class="mt-8">${ev ? statusBadge(ev.eligibility?.status) : statusBadge('unevaluated')}</div><div class="small muted mt-8">${esc(ev?.eligibility?.reason || 'Not evaluated yet.')}</div></div>
      <div class="card"><div class="kpi-label">Match Score (not hire probability)</div><div class="kpi-value">${ev?.match_score ?? '—'}</div><div class="small faint">Coverage: ${esc(ev?.evidence_coverage ?? 0)}% • Confidence: ${esc(ev?.match_confidence ?? 'n/a')}</div></div>
      <div class="card"><div class="kpi-label">Application &amp; Pack</div><div class="mt-8">${app ? statusBadge(app.state) : statusBadge('not_started')}</div><div class="small muted mt-8">Pack: ${esc(pkg?.package_id || 'None')}</div></div>
    </div>

    ${ev ? `<section class="card section-gap">
      <h2 class="card-title">Hard Eligibility Checks &amp; Skill Gaps</h2>
      <div class="grid grid-2 mt-8">
        <div><strong class="small">Matched Required</strong><p class="small">${(ev.matched_required_skills || []).map((s) => `<span class="badge badge-ok" style="margin:2px">${esc(s)}</span>`).join('') || 'None'}</p></div>
        <div><strong class="small">Missing Required Evidence</strong><p class="small">${(ev.missing_required_skills || []).map((s) => `<span class="badge badge-err" style="margin:2px">${esc(s)}</span>`).join('') || 'None'}</p></div>
      </div>
    </section>` : ''}

    <section class="card section-gap">
      <h2 class="card-title">Sanitized Posting Text</h2>
      <div class="pre-box mt-8">${esc(job.description || 'No description stored.')}</div>
    </section>
  `;

  root.querySelector('#jd-eval').onclick = async () => {
    const task = await api('/api/matching/evaluate', { method: 'POST', body: { jobIds: [job.job_id], useAi: false } });
    toast(`Deterministic evaluation started (${task.task_id}).`);
  };
  root.querySelector('#jd-resume').onclick = async () => {
    const task = await api('/api/resume/generate', { method: 'POST', body: { jobId: job.job_id, useAi: false, includeCoverLetter: true, buildPack: true } });
    toast(`Resume pack task queued (${task.task_id}).`);
  };
  root.querySelector('#jd-apply').onclick = async () => {
    if (app) return navigate('/copilot');
    await api('/api/applications/prepare', { method: 'POST', body: { jobId: job.job_id } });
    toast('Application record prepared.');
    navigate('/copilot');
  };
}

export async function renderMatching(root, navigate) {
  const data = await api('/api/matching/rankings?include_ineligible=true');
  const ranked = data.ranked || [];
  const evals = ranked.filter((r) => r.eligibility?.status !== 'not_eligible');
  const ineligible = data.ineligible || [];

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Job Matching &amp; Ranking</h1>
        <p class="page-desc">Deterministic eligibility vetoes cannot be overridden. Match scores measure evidence alignment — <strong>not</strong> probability of being hired.</p>
      </div>
      <div class="btn-row">
        <button id="m-run-det" class="btn btn-sm" type="button">Evaluate Active (Deterministic)</button>
        <button id="m-run-ai" class="btn btn-primary btn-sm" type="button">Evaluate with Local AI</button>
      </div>
    </div>

    <section class="card">
      <div class="card-header"><h2 class="card-title">Ranked Eligible &amp; Review Queue (${evals.length})</h2></div>
      ${evals.length
        ? `<div class="table-wrap"><table>
            <thead><tr><th>Job</th><th>Recommendation</th><th>Eligibility</th><th>Score</th><th>Coverage</th><th>Missing Skills</th><th>Actions</th></tr></thead>
            <tbody>${evals.map((e) => `<tr>
              <td><a href="#/jobs/${encodeURIComponent(e.job_id)}"><strong>${esc(e.job_title)}</strong></a><div class="small muted">${esc(e.company)}</div></td>
              <td>${statusBadge(e.recommendation)}</td>
              <td>${statusBadge(e.eligibility?.status)}</td>
              <td><strong>${esc(e.match_score ?? 'N/A')}</strong></td>
              <td style="min-width:110px">${progressBar(e.evidence_coverage || 0)}<div class="small faint">${esc(e.evidence_coverage ?? 0)}%</div></td>
              <td class="small">${esc((e.missing_required_skills || []).slice(0, 4).join(', ') || 'None')}</td>
              <td><button type="button" class="btn btn-sm" data-exp="${esc(e.job_id)}">Explain</button></td>
            </tr>`).join('')}</tbody>
          </table></div>`
        : emptyState('No evaluations yet', 'Discover or add jobs first, then run deterministic matching.')}
    </section>

    <section class="card section-gap">
      <div class="card-header"><h2 class="card-title">Deterministic Ineligible Vetoed (${ineligible.length})</h2><span class="badge badge-err">Locked</span></div>
      ${ineligible.length
        ? `<ul class="list-plain">${ineligible.map((e) => `<li class="list-row"><div><strong>${esc(e.company)} — ${esc(e.job_title)}</strong><div class="small muted">${esc(e.eligibility?.reason)}</div></div>${statusBadge('not_eligible')}</li>`).join('')}</ul>`
        : `<p class="muted small">No jobs vetoed by hard eligibility checks.</p>`}
    </section>
  `;

  root.querySelector('#m-run-det').onclick = async () => {
    try {
      const t = await api('/api/matching/evaluate', { method: 'POST', body: { useAi: false } });
      toast(`Deterministic evaluation started (${t.task_id}).`);
    } catch (err) { toast(err.message, 'err'); }
  };
  root.querySelector('#m-run-ai').onclick = async () => {
    try {
      const t = await api('/api/matching/evaluate', { method: 'POST', body: { useAi: true } });
      toast(`Sequential local AI matching started (${t.task_id}).`);
    } catch (err) { toast(err.message, 'err'); }
  };
  root.querySelectorAll('[data-exp]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ev = ranked.find((r) => r.job_id === btn.dataset.exp);
      if (!ev) return;
      const dims = Object.entries(ev.dimensions || {}).map(([k, d]) => `<tr><td>${esc(k)}</td><td>${esc(d.score ?? 'N/A')}</td><td>${esc(d.weight)}</td><td>${esc(d.contribution)}</td><td class="small">${esc(d.reasoning)}</td></tr>`).join('');
      openDialog({
        title: `Match Explanation — ${ev.company} (${ev.job_title})`,
        wide: true,
        bodyHtml: `<div class="notice">${esc(ev.eligibility?.reason || '')}</div><div class="table-wrap"><table><thead><tr><th>Dimension</th><th>Score</th><th>Weight</th><th>Contribution</th><th>Reasoning</th></tr></thead><tbody>${dims}</tbody></table></div>`,
        actions: [{ label: 'Review Missing Profile Info', onClick: () => navigate('/profile') }],
      });
    });
  });
}
