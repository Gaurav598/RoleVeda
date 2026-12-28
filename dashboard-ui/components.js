// Reusable UI Component System & Safe Authenticated API Client

let csrfToken = '';

export function setCsrfToken(token) {
  csrfToken = String(token || '');
}

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatRate(metric) {
  if (!metric || metric.rate === null || metric.rate === undefined) return 'N/A (n=0)';
  return `${metric.rate}% (${metric.numerator}/${metric.denominator})`;
}

export async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && csrfToken) {
    headers['X-RoleVeda-CSRF'] = csrfToken;
  }
  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function toast(message, kind = 'ok') {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.setAttribute('role', kind === 'err' ? 'alert' : 'status');
  el.textContent = String(message);
  root.appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 6000 : 3800);
}

export function statusBadge(status) {
  const s = String(status || 'unknown').toLowerCase();
  let cls = 'badge-neutral';
  if (['verified', 'eligible', 'ready', 'excellent_match', 'strong_match', 'completed', 'offer', 'submitted_user_confirmed', 'approved', 'active', 'ok'].includes(s)) cls = 'badge-ok';
  else if (['pending_review', 'needs_review', 'ready_with_warnings', 'needs_user_input', 'moderate_match', 'running', 'scheduled', 'interview', 'awaiting_user_submission', 'approved_for_prefill', 'prefilled', 'draft', 'outdated', 'new'].includes(s)) cls = 'badge-warn';
  else if (['rejected', 'not_eligible', 'failed', 'error', 'submission_failed', 'expired', 'closed', 'weak_match', 'cancelled'].includes(s)) cls = 'badge-err';
  else if (['info', 'discovered', 'preflight_complete', 'preparation_in_progress', 'ready_for_review'].includes(s)) cls = 'badge-info';
  return `<span class="badge ${cls}">${esc(s.replace(/_/g, ' '))}</span>`;
}

export function kpiCard(label, value, sub = '') {
  return `<div class="kpi-card"><div class="kpi-label">${esc(label)}</div><div class="kpi-value">${esc(value)}</div>${sub ? `<div class="kpi-sub">${esc(sub)}</div>` : ''}</div>`;
}

export function emptyState(title, message, actionHtml = '') {
  return `<div class="empty-state"><h3>${esc(title)}</h3><p>${esc(message)}</p>${actionHtml}</div>`;
}

export function loadingState(message = 'Loading…') {
  return `<div class="loading-card" role="status">${esc(message)}</div>`;
}

export function progressBar(pct) {
  const safe = Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : 0;
  return `<div class="progress-track" role="progressbar" aria-valuenow="${safe}" aria-valuemin="0" aria-valuemax="100"><div class="progress-fill" style="width:${safe}%"></div></div>`;
}

export function svgBarChart(items, { title = 'Chart', maxBars = 8 } = {}) {
  const rows = (items || []).slice(0, maxBars);
  if (!rows.length) return `<p class="muted small">No data recorded yet.</p>`;
  const maxVal = Math.max(1, ...rows.map((r) => Number(r.count ?? r.value ?? 0)));
  const rowH = 28;
  const height = rows.length * rowH + 10;
  const gid = `rv-bar-${Math.random().toString(36).slice(2, 8)}`;
  const bars = rows.map((r, i) => {
    const val = Number(r.count ?? r.value ?? 0);
    const trackW = 206;
    const w = Math.max(val > 0 ? 4 : 0, Math.round((val / maxVal) * trackW));
    const y = i * rowH + 5;
    const label = String(r.label ?? r.skill ?? r.date ?? '').slice(0, 22);
    return `<g>
      <text x="0" y="${y + 14}" class="chart-bar-label">${esc(label)}</text>
      <rect x="148" y="${y + 4}" width="${trackW}" height="12" rx="6" fill="var(--surface-alt)" stroke="var(--hairline)"></rect>
      ${w > 0 ? `<rect x="148" y="${y + 4}" width="${w}" height="12" rx="6" fill="url(#${gid})"></rect>` : ''}
      <text x="364" y="${y + 14}" class="chart-bar-val">${esc(val)}</text>
    </g>`;
  }).join('');
  return `<svg class="chart-svg" viewBox="0 0 398 ${height}" role="img" aria-label="${esc(title)}"><title>${esc(title)}</title><defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#2563eb"/><stop offset="100%" stop-color="#60a5fa"/></linearGradient></defs>${bars}</svg>`;
}

export function openDialog({ title, bodyHtml, wide = false, actions = [] }) {
  const root = document.getElementById('modal-root');
  if (!root) return () => {};
  const close = () => {
    root.classList.add('hidden');
    root.innerHTML = '';
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  root.innerHTML = `<div class="modal ${wide ? 'modal-wide' : ''}">
    <h2>${esc(title)}</h2>
    <div class="modal-body">${bodyHtml}</div>
    <div class="modal-actions">${actions.map((a, i) => `<button type="button" class="btn ${a.cls || ''}" data-act="${i}">${esc(a.label)}</button>`).join('')}<button type="button" class="btn btn-ghost" data-close="1">Close</button></div>
  </div>`;
  root.classList.remove('hidden');
  root.onclick = (e) => { if (e.target === root) close(); };
  root.querySelector('[data-close="1"]')?.addEventListener('click', close);
  root.querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.getAttribute('data-act'));
      const res = await actions[idx]?.onClick?.(root, close);
      if (res !== false) close();
    });
  });
  return close;
}

export function confirmDialog({ title, message, confirmLabel = 'Confirm', confirmCls = 'btn-primary' }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
    const root = document.getElementById('modal-root');
    if (!root) return resolve(false);
    root.innerHTML = `<div class="modal">
      <h2>${esc(title)}</h2>
      <p class="muted">${esc(message)}</p>
      <div class="modal-actions">
        <button type="button" class="btn btn-ghost" id="dlg-cancel">Cancel</button>
        <button type="button" class="btn ${confirmCls}" id="dlg-confirm">${esc(confirmLabel)}</button>
      </div>
    </div>`;
    root.classList.remove('hidden');
    const close = (val) => { root.classList.add('hidden'); root.innerHTML = ''; finish(val); };
    root.querySelector('#dlg-cancel').onclick = () => close(false);
    root.querySelector('#dlg-confirm').onclick = () => close(true);
    root.onclick = (e) => { if (e.target === root) close(false); };
  });
}
