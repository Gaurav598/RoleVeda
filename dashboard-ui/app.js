// RoleVeda — Unified SPA Router, Command Palette, Theme & Global Search

import { api, esc, loadingState, openDialog, setCsrfToken, toast } from './components.js';
import { renderDiscovery, renderJobDetail, renderJobs, renderMatching, renderOverview } from './views-core.js';
import { renderCopilot, renderInterviews, renderProfile, renderResume, renderTracker } from './views-career.js';
import { renderAnalytics, renderSettings, renderSystem, renderTaskDrawer } from './views-system.js';

const ROUTES = [
  { path: '/overview', label: 'Overview', key: 'g o', render: renderOverview },
  { path: '/discovery', label: 'Job Discovery', key: 'g d', render: renderDiscovery },
  { path: '/jobs', label: 'Job Explorer', key: 'g j', render: renderJobs },
  { path: '/matching', label: 'Job Matching', key: 'g m', render: renderMatching },
  { path: '/profile', label: 'Candidate Profile', key: 'g p', render: renderProfile },
  { path: '/resume', label: 'Resume Studio', key: 'g r', render: renderResume },
  { path: '/copilot', label: 'Application Copilot', key: 'g c', render: renderCopilot },
  { path: '/tracker', label: 'Application Tracker', key: 'g t', render: renderTracker },
  { path: '/interviews', label: 'Interviews & Follow-ups', key: 'g i', render: renderInterviews },
  { path: '/analytics', label: 'Career Analytics', key: 'g a', render: renderAnalytics },
  { path: '/system', label: 'AI Models & System', key: 'g y', render: renderSystem },
  { path: '/settings', label: 'Settings', key: 'g ,', render: renderSettings },
];

export function navigate(route) {
  const target = route.startsWith('#') ? route : `#${route.startsWith('/') ? route : `/${route}`}`;
  if (location.hash === target) handleRoute();
  else location.hash = target;
}

function applyTheme(theme) {
  const resolved = theme === 'light' || theme === 'dark'
    ? theme
    : (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  document.documentElement.setAttribute('data-theme', resolved);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0b0d12' : '#f1f4f8');
  try { localStorage.setItem('roleveda:theme', resolved); } catch {}
}

function currentRoutePath() {
  const raw = location.hash.replace(/^#/, '') || '/overview';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

async function handleRoute() {
  const fullPath = currentRoutePath();
  const main = document.getElementById('main-content');
  const crumbs = document.getElementById('breadcrumbs');
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.classList.remove('open');

  // Dynamic detail route: /jobs/:id
  const jobMatch = fullPath.match(/^\/jobs\/([^/?#]+)$/);
  if (jobMatch) {
    highlightNav('/jobs');
    crumbs.innerHTML = `<a href="#/jobs">Job Explorer</a> <span>/</span> <span>${esc(decodeURIComponent(jobMatch[1]))}</span>`;
    main.innerHTML = loadingState('Loading job detail…');
    try { await renderJobDetail(main, decodeURIComponent(jobMatch[1]), navigate); }
    catch (err) { main.innerHTML = `<div class="notice notice-err">${esc(err.message)}</div>`; }
    return;
  }

  const basePath = fullPath.split('?')[0];
  const def = ROUTES.find((r) => r.path === basePath) || ROUTES[0];
  highlightNav(def.path);
  crumbs.innerHTML = `<a href="#/overview">RoleVeda</a> <span>/</span> <span>${esc(def.label)}</span>`;
  main.innerHTML = loadingState(`Loading ${def.label}…`);
  try {
    await def.render(main, navigate, fullPath);
  } catch (err) {
    main.innerHTML = `<div class="notice notice-err"><strong>Failed to load ${esc(def.label)}:</strong> ${esc(err.message)}</div>`;
  }
}

function highlightNav(path) {
  document.querySelectorAll('#nav-list .nav-item').forEach((el) => {
    const active = el.getAttribute('data-route') === path;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
}

async function refreshTaskBadge() {
  try {
    const data = await api('/api/tasks');
    const active = (data.queue?.running || 0) + (data.queue?.pending || 0);
    const badge = document.getElementById('task-badge');
    if (badge) {
      badge.textContent = String(active);
      badge.className = `badge ${active > 0 ? 'badge-warn' : 'badge-neutral'}`;
    }
    return data;
  } catch { return null; }
}

function openCommandPalette() {
  const bodyHtml = `<input id="palette-input" type="search" placeholder="Jump to section…" aria-label="Command palette search" style="width:100%;margin-bottom:10px">
    <ul id="palette-list" class="list-plain">${ROUTES.map((r) => `<li><button type="button" class="list-row" style="width:100%;cursor:pointer;color:var(--fg)" data-go="${esc(r.path)}"><span>${esc(r.label)}</span><span class="badge badge-neutral mono">${esc(r.key)}</span></button></li>`).join('')}</ul>`;
  const close = openDialog({ title: 'Command Palette', bodyHtml });
  const input = document.getElementById('palette-input');
  const list = document.getElementById('palette-list');
  input?.focus();
  input?.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    list.querySelectorAll('li').forEach((li) => {
      li.classList.toggle('hidden', q && !li.textContent.toLowerCase().includes(q));
    });
  });
  list?.querySelectorAll('[data-go]').forEach((btn) => {
    btn.addEventListener('click', () => { close(); navigate(btn.getAttribute('data-go')); });
  });
}

function wireGlobalSearch() {
  const input = document.getElementById('global-search');
  const box = document.getElementById('search-results');
  let timer = null;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    timer = setTimeout(async () => {
      try {
        const res = await api(`/api/search?q=${encodeURIComponent(q)}`);
        if (!res.results.length) {
          box.innerHTML = `<div class="small muted" style="padding:8px 10px">No matching local records.</div>`;
        } else {
          box.innerHTML = res.results.map((r) => `<button type="button" class="search-result-item" role="option" data-route="${esc(r.route)}"><div><strong>${esc(r.title)}</strong></div><div class="search-result-meta">${esc(r.type)} • ${esc(r.subtitle || '')}</div></button>`).join('');
          box.querySelectorAll('[data-route]').forEach((btn) => {
            btn.addEventListener('click', () => { box.classList.add('hidden'); input.value = ''; navigate(btn.getAttribute('data-route')); });
          });
        }
        box.classList.remove('hidden');
      } catch (err) { toast(err.message, 'err'); }
    }, 180);
  });
  document.addEventListener('click', (e) => {
    if (!input.contains(e.target) && !box.contains(e.target)) box.classList.add('hidden');
  });
}

function wireKeyboardShortcuts() {
  let gPending = false;
  let gTimer = null;
  const gMap = { o: '/overview', d: '/discovery', j: '/jobs', m: '/matching', p: '/profile', r: '/resume', c: '/copilot', t: '/tracker', i: '/interviews', a: '/analytics', y: '/system', ',': '/settings' };
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCommandPalette(); return; }
    const tag = document.activeElement?.tagName?.toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag)) return;
    if (e.key === '/') { e.preventDefault(); document.getElementById('global-search')?.focus(); return; }
    if (e.key.toLowerCase() === 'g') {
      gPending = true;
      clearTimeout(gTimer);
      gTimer = setTimeout(() => { gPending = false; }, 1000);
      return;
    }
    if (gPending && gMap[e.key.toLowerCase()]) {
      e.preventDefault();
      gPending = false;
      navigate(gMap[e.key.toLowerCase()]);
    }
  });
}

async function init() {
  try { applyTheme(localStorage.getItem('roleveda:theme') || 'dark'); } catch { applyTheme('dark'); }

  try {
    const sess = await api('/api/session');
    setCsrfToken(sess.csrf_token);
  } catch {
    document.getElementById('main-content').innerHTML = `<div class="notice notice-err"><strong>Session expired or missing.</strong> Open the one-time bootstrap URL printed by the local server launcher.</div>`;
    return;
  }

  document.getElementById('btn-theme').onclick = () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    api('/api/settings', { method: 'PUT', body: { theme: next } }).catch(() => {});
  };
  document.getElementById('btn-palette').onclick = openCommandPalette;
  document.getElementById('btn-menu').onclick = () => document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('btn-logout').onclick = async () => {
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  };

  const drawer = document.getElementById('task-drawer');
  document.getElementById('btn-tasks').onclick = async () => {
    drawer.classList.remove('hidden');
    await renderTaskDrawer(document.getElementById('task-drawer-body'), refreshTaskBadge);
  };
  document.getElementById('btn-close-tasks').onclick = () => drawer.classList.add('hidden');

  wireGlobalSearch();
  wireKeyboardShortcuts();
  window.addEventListener('hashchange', handleRoute);

  await refreshTaskBadge();
  await handleRoute();
}

init();
