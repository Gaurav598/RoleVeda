// Views: Career Analytics, AI Models & System Monitor, Settings, Task Drawer

import {
  api,
  esc,
  formatDateTime,
  formatRate,
  kpiCard,
  progressBar,
  statusBadge,
  svgBarChart,
  toast,
} from './components.js';

export async function renderAnalytics(root) {
  let range = 'all';
  async function draw() {
    const a = await api(`/api/analytics?range=${range}`);
    const f = a.application_funnel;
    const c = a.conversions;

    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Career Analytics</h1>
          <p class="page-desc">Computed strictly from real local data (sample: ${a.sample_sizes.jobs} jobs, ${a.sample_sizes.evaluations} evals, ${a.sample_sizes.applications} apps). Missing statuses are never counted as rejections.</p>
        </div>
        <div class="btn-row">
          <select id="an-range" aria-label="Date range">
            ${[['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['90d', 'Last 90 days'], ['all', 'All time']].map(([v, l]) => `<option value="${v}" ${range === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <a class="btn btn-sm" href="/api/analytics/export?range=${range}&format=csv">CSV</a>
          <a class="btn btn-sm" href="/api/analytics/export?range=${range}&format=json">JSON</a>
        </div>
      </div>

      <div class="grid grid-4">
        ${kpiCard('App → Response', formatRate(c.application_to_response))}
        ${kpiCard('Response → Interview', formatRate(c.response_to_interview))}
        ${kpiCard('Interview → Offer', formatRate(c.interview_to_offer))}
        ${kpiCard('Avg Days to Response', c.avg_days_to_response !== null ? `${c.avg_days_to_response}d` : 'N/A', `n=${a.sample_sizes.response_samples}`)}
      </div>

      <div class="grid grid-2 section-gap">
        <section class="card">
          <h2 class="card-title">Application Funnel</h2>
          ${svgBarChart([
            { label: 'Prepared', count: f.prepared },
            { label: 'Submitted', count: f.submitted },
            { label: 'No response yet', count: f.no_response_yet },
            { label: 'Interview', count: f.interview },
            { label: 'Offer', count: f.offer },
            { label: 'Rejected', count: f.rejected },
            { label: 'Withdrawn', count: f.withdrawn },
          ], { title: 'Application funnel' })}
        </section>
        <section class="card">
          <h2 class="card-title">Opportunities by Source</h2>
          ${svgBarChart(a.job_pipeline.by_source, { title: 'Jobs by source' })}
        </section>
      </div>

      <div class="grid grid-2 section-gap">
        <section class="card">
          <h2 class="card-title">Frequently Missing Required Skills</h2>
          ${svgBarChart(a.skill_gaps.frequently_missing, { title: 'Missing required skills' })}
        </section>
        <section class="card">
          <h2 class="card-title">Experience vs. Project-Only Skills</h2>
          <div class="small mt-8"><strong>Experience-backed:</strong> ${esc(a.skill_gaps.experience_backed_skills.join(', ') || 'None verified yet')}</div>
          <div class="small mt-12"><strong>Project-only:</strong> ${esc(a.skill_gaps.project_only_skills.join(', ') || 'None verified yet')}</div>
          <div class="small mt-12"><strong>Follow-up completion:</strong> ${esc(formatRate(a.personal_performance.followup_completion_rate))}</div>
        </section>
      </div>
    `;
    root.querySelector('#an-range').onchange = (e) => { range = e.target.value; draw(); };
  }
  await draw();
}

export async function renderSystem(root) {
  let probe = false;
  async function draw() {
    const s = await api(`/api/system${probe ? '?probe=true' : ''}`);
    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">AI Models &amp; System Monitor</h1>
          <p class="page-desc">Read-only local diagnostics. Opening this page never downloads, loads, or benchmarks models automatically.</p>
        </div>
        <button id="sys-probe" class="btn btn-primary btn-sm" type="button">Check Local Ollama Health</button>
      </div>

      <div class="grid grid-4">
        ${kpiCard('Ollama Status', !s.ollama.probed ? 'Not probed' : s.ollama.reachable ? 'Online' : 'Offline', s.ollama.endpoint)}
        ${kpiCard('Selected Model', s.ollama.selected_model, `num_ctx: ${s.ollama.num_ctx}`)}
        ${kpiCard('RAM Free / Total', `${s.hardware.free_ram_gb} GB`, `of ${s.hardware.total_ram_gb} GB • Node ${s.server.node_version}`)}
        ${kpiCard('GPU VRAM', s.hardware.gpu ? `${s.hardware.gpu.memory_used_mib} / ${s.hardware.gpu.memory_total_mib} MiB` : 'Unavailable', s.hardware.gpu?.name || 'No nvidia-smi')}
      </div>

      <div class="grid grid-2 section-gap">
        <section class="card">
          <h2 class="card-title">Provider Enablement Policy (Dual-Gate)</h2>
          <div class="table-wrap mt-8"><table><thead><tr><th>Provider</th><th>Scope</th><th>Status</th><th>Secrets Exposed</th></tr></thead><tbody>
            ${(s.providers || []).map((p) => `<tr><td class="mono">${esc(p.id)}</td><td>${p.local ? 'Local' : 'Remote Cloud'}</td><td>${statusBadge(p.enabled ? 'active' : 'disabled')}</td><td class="small faint">Never</td></tr>`).join('')}
          </tbody></table></div>
        </section>

        <section class="card">
          <h2 class="card-title">Queue, Disk &amp; Server</h2>
          <ul class="list-plain mt-8">
            <li class="list-row"><span>Bind Interface</span><span class="mono">${esc(s.server.bind_host)}</span></li>
            <li class="list-row"><span>Legacy Web App (<code>web/</code>)</span>${statusBadge('disabled')}</li>
            <li class="list-row"><span>AI Inference Busy</span>${statusBadge(s.queue.ai_busy ? 'running' : 'ok')}</li>
            <li class="list-row"><span>Process RSS Memory</span><span>${esc(s.server.rss_mb)} MB</span></li>
            <li class="list-row"><span>Disk Free</span><span>${s.hardware.disk ? `${esc(s.hardware.disk.free_gb)} / ${esc(s.hardware.disk.total_gb)} GB` : 'Unavailable'}</span></li>
            <li class="list-row"><span>Loaded Ollama Models</span><span class="small">${s.ollama.loaded_models.length ? esc(s.ollama.loaded_models.map((m) => m.name).join(', ')) : 'None loaded'}</span></li>
          </ul>
          ${s.ollama.error ? `<div class="notice notice-warn mt-12">${esc(s.ollama.error)}<div class="small mt-8">Running inside Docker? Ollama runs on your Windows host at <code>127.0.0.1:11434</code>. Run <code>npm.cmd run dashboard</code> natively on Windows for RTX GPU inference.</div></div>` : ''}
        </section>
      </div>
    `;
    root.querySelector('#sys-probe').onclick = () => { probe = true; draw(); };
  }
  await draw();
}

export async function renderSettings(root) {
  const s = await api('/api/settings');
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Settings</h1>
        <p class="page-desc">Validated local preferences. Cloud providers and security guards cannot be bypassed from the UI.</p>
      </div>
    </div>

    <form id="set-form" class="card">
      <div class="form-grid">
        <label class="field">Theme<select name="theme"><option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>Dark</option><option value="light" ${s.theme === 'light' ? 'selected' : ''}>Light</option><option value="system" ${s.theme === 'system' ? 'selected' : ''}>System</option></select></label>
        <label class="field">Approved Local Model<select name="default_model"><option value="ornith-1.5:9b" ${s.default_model === 'ornith-1.5:9b' ? 'selected' : ''}>ornith-1.5:9b (Primary)</option><option value="nanbeige/Nanbeige4.3-3B:q4_k_m" ${s.default_model === 'nanbeige/Nanbeige4.3-3B:q4_k_m' ? 'selected' : ''}>nanbeige/Nanbeige4.3-3B:q4_k_m (Aux)</option></select></label>
        <label class="field">Context Window (2048–8192)<input name="num_ctx" type="number" min="2048" max="8192" step="512" value="${esc(s.num_ctx)}"></label>
        <label class="field">Default Resume Variant<input name="default_resume_variant" value="${esc(s.default_resume_variant)}"></label>
        <label class="field">Excellent Match Threshold<input name="excellent" type="number" min="0" max="100" value="${esc(s.match_thresholds.excellent)}"></label>
        <label class="field">Strong Match Threshold<input name="strong" type="number" min="0" max="100" value="${esc(s.match_thresholds.strong)}"></label>
        <label class="field">Moderate Match Threshold<input name="moderate" type="number" min="0" max="100" value="${esc(s.match_thresholds.moderate)}"></label>
      </div>
      <div class="btn-row mt-12">
        <label style="display:flex;gap:8px;align-items:center"><input name="think_default" type="checkbox" ${s.think_default ? 'checked' : ''}> Default to thinking mode (slower)</label>
        <label style="display:flex;gap:8px;align-items:center"><input name="unload_after_work" type="checkbox" ${s.unload_after_work ? 'checked' : ''}> Unload model after heavy work</label>
      </div>
      <div class="mt-12"><button class="btn btn-primary btn-sm" type="submit">Save Settings</button></div>
    </form>

    <section class="card section-gap">
      <h2 class="card-title">Read-Only Security &amp; Storage Policy</h2>
      <ul class="list-plain mt-8">
        <li class="list-row"><span>Server Bind Host</span><span class="mono">${esc(s.read_only_info.bind_host)}</span></li>
        <li class="list-row"><span>Cloud Providers Enabled</span>${statusBadge('disabled')}</li>
        <li class="list-row"><span>DOCX Export</span><span class="badge badge-neutral">Deferred / Unavailable</span></li>
        <li class="list-row"><span>Credentials in Browser Storage</span><span class="badge badge-ok">Never stored</span></li>
      </ul>
    </section>
  `;

  root.querySelector('#set-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    try {
      const updated = await api('/api/settings', {
        method: 'PUT',
        body: {
          theme: fd.get('theme'),
          default_model: fd.get('default_model'),
          num_ctx: Number(fd.get('num_ctx')),
          default_resume_variant: fd.get('default_resume_variant'),
          think_default: fd.get('think_default') === 'on',
          unload_after_work: fd.get('unload_after_work') === 'on',
          match_thresholds: {
            excellent: Number(fd.get('excellent')),
            strong: Number(fd.get('strong')),
            moderate: Number(fd.get('moderate')),
          },
        },
      });
      if (updated.theme === 'light' || updated.theme === 'dark') {
        document.documentElement.setAttribute('data-theme', updated.theme);
        try { localStorage.setItem('roleveda:theme', updated.theme); } catch {}
      }
      toast('Settings saved.');
    } catch (err) { toast(err.message, 'err'); }
  };
}

export async function renderTaskDrawer(container, refreshBadge) {
  const data = await refreshBadge();
  const tasks = data?.tasks || [];
  container.innerHTML = `
    <div class="btn-row" style="margin-bottom:12px">
      <button id="td-refresh" class="btn btn-sm" type="button">Refresh</button>
      <span class="small muted">${data?.queue?.ai_busy ? 'AI task active (single-flight lock)' : 'AI queue idle'}</span>
    </div>
    ${tasks.length
      ? `<ul class="list-plain">${tasks.map((t) => `<li class="card" style="padding:10px 12px">
          <div style="display:flex;justify-content:space-between;gap:8px"><strong>${esc(t.label)}</strong>${statusBadge(t.state)}</div>
          <div class="small faint mt-8">${esc(t.message || '')} • ${esc(formatDateTime(t.started_at))}</div>
          ${t.state === 'running' ? `${progressBar(t.progress || 15)}<button class="btn btn-danger btn-sm mt-8" data-cancel="${esc(t.task_id)}" type="button">Cancel</button>` : ''}
          ${t.error ? `<div class="small" style="color:var(--err);margin-top:6px">${esc(t.error)}</div>` : ''}
        </li>`).join('')}</ul>`
      : `<p class="muted small">No background tasks recorded yet.</p>`}
  `;
  container.querySelector('#td-refresh').onclick = () => renderTaskDrawer(container, refreshBadge);
  container.querySelectorAll('[data-cancel]').forEach((btn) => {
    btn.onclick = async () => {
      await api(`/api/tasks/${encodeURIComponent(btn.dataset.cancel)}/cancel`, { method: 'POST', body: {} });
      toast('Cancellation requested.');
      renderTaskDrawer(container, refreshBadge);
    };
  });
}
