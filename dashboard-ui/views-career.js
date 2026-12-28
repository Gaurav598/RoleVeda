// Views: Candidate Profile, Resume Studio, Application Copilot, Tracker, Interviews & Follow-ups

import {
  api,
  confirmDialog,
  emptyState,
  esc,
  formatDate,
  formatDateTime,
  kpiCard,
  openDialog,
  progressBar,
  statusBadge,
  toast,
} from './components.js';

export async function renderProfile(root) {
  let tab = 'pending_review';
  async function draw() {
    const p = await api('/api/profile');
    const allFacts = p.facts || [];
    const filtered = tab === 'all' ? allFacts : allFacts.filter((f) => f.verification_status === tab);

    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Candidate Profile &amp; Knowledge Base</h1>
          <p class="page-desc">Schema v${esc(p.schema_version)} • Only <strong>verified</strong> facts enter matching, resumes, cover letters, and answers.</p>
        </div>
        <div class="btn-row">
          <button id="kb-add" class="btn btn-sm" type="button">Add Fact</button>
          <button id="kb-import" class="btn btn-sm" type="button">Import Document</button>
          <button id="kb-backup" class="btn btn-primary btn-sm" type="button">Create Backup</button>
        </div>
      </div>

      ${(p.warnings || []).filter((w) => !w.resolved).length ? `<div class="notice notice-warn"><strong>${p.warnings.filter((w) => !w.resolved).length} contradiction warning(s):</strong> Inspect conflicting source facts before verifying.</div>` : ''}

      <div class="grid grid-4">
        ${kpiCard('Verified Facts', allFacts.filter((f) => f.verification_status === 'verified').length)}
        ${kpiCard('Pending Review', allFacts.filter((f) => f.verification_status === 'pending_review').length)}
        ${kpiCard('Rejected / Needs Update', allFacts.filter((f) => ['rejected', 'needs_update'].includes(f.verification_status)).length)}
        ${kpiCard('Source Documents', (p.sources || []).length, `${p.completeness?.score ?? 0}% completeness`)}
      </div>

      <div class="tabs section-gap">
        ${[['pending_review', 'Pending Review'], ['verified', 'Verified'], ['rejected', 'Rejected'], ['needs_update', 'Needs Update'], ['all', 'All Facts']].map(([id, lbl]) => `<button type="button" class="tab-btn ${tab === id ? 'active' : ''}" data-tab="${id}">${lbl}</button>`).join('')}
      </div>

      ${filtered.length
        ? `<div class="table-wrap"><table>
            <thead><tr><th>Category &amp; Key</th><th>Value</th><th>Source Evidence Excerpt</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>${filtered.map((f) => `<tr>
              <td><span class="badge badge-neutral">${esc(f.category)}</span><div class="small faint mono mt-8">${esc(f.field_key || '')}</div></td>
              <td>${esc(f.value)}</td>
              <td class="small muted"><div>${esc(String(f.supporting_excerpt || '').slice(0, 140))}</div><div class="faint">${esc(f.source_document)} (${esc(f.source_location || '')})</div></td>
              <td>${statusBadge(f.verification_status)}</td>
              <td class="btn-row">
                <button type="button" class="btn btn-ok btn-sm" data-act="verified" data-id="${esc(f.fact_id)}">Verify</button>
                <button type="button" class="btn btn-sm" data-act="edit" data-id="${esc(f.fact_id)}">Edit</button>
                <button type="button" class="btn btn-danger btn-sm" data-act="rejected" data-id="${esc(f.fact_id)}">Reject</button>
              </td>
            </tr>`).join('')}</tbody>
          </table></div>`
        : emptyState('No facts in this view', 'Import a resume/Markdown/JSON file or add a manual verified fact.')}
    `;

    root.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { tab = b.dataset.tab; draw(); }; });
    root.querySelector('#kb-backup').onclick = async () => {
      const r = await api('/api/profile/backup', { method: 'POST', body: {} });
      toast(`Backup created: ${r.backup_name}`);
    };
    root.querySelector('#kb-add').onclick = () => {
      openDialog({
        title: 'Add Manual Candidate Fact',
        bodyHtml: `<div class="form-grid">
          <label class="field">Category<select id="kf-cat"><option>personal</option><option>education</option><option selected>experience</option><option>project</option><option>open_source</option><option>skill</option><option>certification</option><option>achievement</option><option>preference</option><option>eligibility</option></select></label>
          <label class="field">Field Key<input id="kf-key" placeholder="e.g. skill.node"></label>
        </div><label class="field mt-8">Value<textarea id="kf-val"></textarea></label><label style="display:flex;gap:8px;align-items:center;margin-top:8px"><input id="kf-ver" type="checkbox" checked> Mark as verified immediately</label>`,
        actions: [{
          label: 'Save Fact',
          cls: 'btn-primary',
          onClick: async (m) => {
            await api('/api/profile/facts', { method: 'POST', body: { category: m.querySelector('#kf-cat').value, field_key: m.querySelector('#kf-key').value, value: m.querySelector('#kf-val').value, verify_immediately: m.querySelector('#kf-ver').checked } });
            toast('Fact saved.');
            draw();
          },
        }],
      });
    };
    root.querySelector('#kb-import').onclick = () => {
      openDialog({
        title: 'Import Profile Document (PDF/MD/TXT/JSON/YAML)',
        bodyHtml: `<p class="small muted">Extracted facts always arrive as <strong>pending_review</strong> for manual verification. Files never exceed 2 MiB.</p>
          <label class="field">Select file<input id="ki-file" type="file" accept=".pdf,.md,.txt,.json,.yml,.yaml"></label>
          <label style="display:flex;gap:8px;align-items:center;margin-top:10px"><input id="ki-ai" type="checkbox"> Also run local Ollama extraction (ornith-1.5:9b)</label>`,
        actions: [{
          label: 'Import',
          cls: 'btn-primary',
          onClick: async (m) => {
            const file = m.querySelector('#ki-file').files?.[0];
            if (!file) { toast('Pick a file first.', 'warn'); return false; }
            const buf = new Uint8Array(await file.arrayBuffer());
            let bin = '';
            buf.forEach((b) => { bin += String.fromCharCode(b); });
            const res = await api('/api/profile/import', { method: 'POST', body: { filename: file.name, contentBase64: btoa(bin), useAi: m.querySelector('#ki-ai').checked } });
            toast(res.skipped ? res.reason : `Imported ${res.addedFacts ?? 0} pending fact(s).`);
            draw();
          },
        }],
      });
    };
    root.querySelectorAll('[data-act]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.id;
        const act = btn.dataset.act;
        if (act === 'edit') {
          const fact = allFacts.find((f) => f.fact_id === id);
          openDialog({
            title: 'Edit Fact Value',
            bodyHtml: `<label class="field">Value<textarea id="ef-val">${esc(fact?.value || '')}</textarea></label><label class="field mt-8">New Status<select id="ef-st"><option value="verified">verified</option><option value="pending_review">pending_review</option><option value="needs_update">needs_update</option><option value="rejected">rejected</option></select></label>`,
            actions: [{
              label: 'Save',
              cls: 'btn-primary',
              onClick: async (m) => {
                await api(`/api/profile/facts/${encodeURIComponent(id)}`, { method: 'PATCH', body: { value: m.querySelector('#ef-val').value, status: m.querySelector('#ef-st').value } });
                toast('Fact updated.');
                draw();
              },
            }],
          });
          return;
        }
        await api(`/api/profile/facts/${encodeURIComponent(id)}`, { method: 'PATCH', body: { status: act } });
        toast(`Fact marked ${act}.`);
        draw();
      };
    });
  }
  await draw();
}

export async function renderResume(root) {
  const data = await api('/api/resume');
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Resume &amp; Document Studio</h1>
        <p class="page-desc">PDF, HTML, JSON, and Markdown exports active. <strong>DOCX export unavailable</strong> (deferred until dependency approved).</p>
      </div>
      <div class="btn-row">
        <button id="rs-gen" class="btn btn-primary btn-sm" type="button">Generate Tailored Pack</button>
        <button id="rs-backup" class="btn btn-sm" type="button">Backup Studio</button>
      </div>
    </div>

    <div class="grid grid-3">
      ${kpiCard('Master Facts Linked', data.master?.sections?.experience?.entries?.length ?? 0, data.master ? `Profile ${data.master.profile_version}` : 'No verified master yet')}
      ${kpiCard('Resume Variants', (data.variants || []).length, `${(data.templates || []).length} ATS templates`)}
      ${kpiCard('Generated Documents', (data.documents || []).length, `${(data.packages || []).length} packs`)}
    </div>

    <div class="grid grid-2 section-gap">
      <section class="card">
        <div class="card-header"><h2 class="card-title">Variants &amp; Templates</h2><button id="rs-new-var" class="btn btn-sm" type="button">Clone Variant</button></div>
        <ul class="list-plain">${(data.variants || []).map((v) => `<li class="list-row"><div><strong>${esc(v.name || v.variant_id)}</strong><div class="small faint">${esc(v.template_id || 'ats-classic')} • max ${esc(v.max_pages ?? 1)}p</div></div><span class="badge badge-neutral mono">${esc(v.variant_id)}</span></li>`).join('')}</ul>
      </section>
      <section class="card">
        <div class="card-header"><h2 class="card-title">Application Packs</h2></div>
        ${(data.packages || []).length
          ? `<ul class="list-plain">${data.packages.map((p) => `<li class="list-row"><div><strong>${esc(p.manifest?.company || '—')} — ${esc(p.manifest?.job_title || p.package_id)}</strong><div class="small faint">${esc(p.package_id)}</div></div>${statusBadge(p.manifest?.overall_status)}</li>`).join('')}</ul>`
          : `<p class="muted small">No packages built yet.</p>`}
      </section>
    </div>

    <section class="card section-gap">
      <div class="card-header"><h2 class="card-title">Generated Documents &amp; Quality Gates</h2></div>
      ${(data.documents || []).length
        ? `<div class="table-wrap"><table>
            <thead><tr><th>Document ID</th><th>Kind</th><th>Template</th><th>Verification</th><th>ATS Score</th><th>Actions</th></tr></thead>
            <tbody>${data.documents.map((d) => `<tr>
              <td class="mono small">${esc(d.doc_id)}</td>
              <td>${esc(d.kind)}</td>
              <td class="small">${esc(d.template_id || '—')}</td>
              <td>${statusBadge(d.status)}</td>
              <td>${d.ats_score !== null ? `<strong>${esc(d.ats_score)}</strong>/100 (${esc(d.ats_grade || '')})` : '—'}</td>
              <td class="btn-row">
                <button type="button" class="btn btn-sm" data-prev="${esc(d.doc_id)}" data-kind="${esc(d.kind)}">Preview</button>
                <button type="button" class="btn btn-sm" data-ver="${esc(d.doc_id)}" data-kind="${esc(d.kind)}">Re-Verify</button>
                ${d.has_pdf ? `<a class="btn btn-sm" href="/api/resume/documents/${encodeURIComponent(d.doc_id)}/asset?kind=${esc(d.kind)}&format=pdf" target="_blank" rel="noopener">PDF</a>` : ''}
                <a class="btn btn-sm" href="/api/resume/documents/${encodeURIComponent(d.doc_id)}/asset?kind=${esc(d.kind)}&format=json" target="_blank" rel="noopener">JSON</a>
              </td>
            </tr>`).join('')}</tbody>
          </table></div>`
        : emptyState('No documents generated yet', 'Verify candidate facts in Candidate Profile and generate a tailored pack for a discovered job.')}
    </section>
  `;

  root.querySelector('#rs-backup').onclick = async () => {
    const r = await api('/api/resume/backup', { method: 'POST', body: {} });
    toast(`Studio backup saved: ${r.backup_name}`);
  };
  root.querySelector('#rs-gen').onclick = async () => {
    const jobsData = await api('/api/jobs?page=1&page_size=50').catch(() => ({ items: [] }));
    const jobList = jobsData.items || [];
    const jobPicker = jobList.length
      ? `<label class="field">Target Job<select id="rg-job">${jobList.map((j) => `<option value="${esc(j.job_id)}">${esc(j.company)} — ${esc(j.job_title)} (${esc(j.job_id)})</option>`).join('')}</select></label>`
      : `<label class="field">Target Job ID<input id="rg-job" placeholder="Discover or add a job first"></label>`;
    openDialog({
      title: 'Generate Tailored Resume Pack',
      bodyHtml: `${jobPicker}
        <label class="field mt-8">Variant<select id="rg-var">${(data.variants || []).map((v) => `<option value="${esc(v.variant_id)}">${esc(v.name || v.variant_id)}</option>`).join('')}</select></label>
        <label class="field mt-8">Template<select id="rg-tpl">${(data.templates || []).map((t) => `<option value="${esc(t.template_id)}">${esc(t.display_name || t.template_id)}</option>`).join('')}</select></label>
        <label style="display:flex;gap:8px;align-items:center;margin-top:8px"><input id="rg-cl" type="checkbox" checked> Include Cover Letter</label>
        <label style="display:flex;gap:8px;align-items:center;margin-top:6px"><input id="rg-ai" type="checkbox"> Rewrite bullets with local AI (ornith-1.5:9b)</label>`,
      actions: [{
        label: 'Queue Generation',
        cls: 'btn-primary',
        onClick: async (m) => {
          const jid = m.querySelector('#rg-job').value.trim();
          if (!jid) { toast('Pick or enter a valid Job ID.', 'warn'); return false; }
          const t = await api('/api/resume/generate', { method: 'POST', body: { jobId: jid, variantId: m.querySelector('#rg-var').value, templateId: m.querySelector('#rg-tpl').value, includeCoverLetter: m.querySelector('#rg-cl').checked, useAi: m.querySelector('#rg-ai').checked, buildPack: true } });
          toast(`Generation queued (${t.task_id}). Open Tasks drawer to track progress.`);
        },
      }],
    });
  };
  root.querySelector('#rs-new-var').onclick = () => {
    openDialog({
      title: 'Clone Resume Variant',
      bodyHtml: `<label class="field">Source Variant<select id="rv-src">${(data.variants || []).map((v) => `<option value="${esc(v.variant_id)}">${esc(v.variant_id)}</option>`).join('')}</select></label>
        <label class="field mt-8">New Variant ID<input id="rv-id" placeholder="e.g. backend-custom"></label>
        <label class="field mt-8">Display Name<input id="rv-name" placeholder="Backend Custom"></label>`,
      actions: [{
        label: 'Clone',
        cls: 'btn-primary',
        onClick: async (m) => {
          await api('/api/resume/variants', { method: 'POST', body: { clone_from: m.querySelector('#rv-src').value, variant_id: m.querySelector('#rv-id').value.trim(), name: m.querySelector('#rv-name').value.trim() } });
          toast('Variant cloned.');
          renderResume(root);
        },
      }],
    });
  };
  root.querySelectorAll('[data-prev]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.prev;
      const kind = btn.dataset.kind;
      openDialog({
        title: `Sandboxed Preview — ${id}`,
        wide: true,
        bodyHtml: `<iframe class="preview-frame" sandbox="" src="/api/resume/documents/${encodeURIComponent(id)}/asset?kind=${esc(kind)}&format=html" title="Document preview"></iframe>`,
      });
    };
  });
  root.querySelectorAll('[data-ver]').forEach((btn) => {
    btn.onclick = async () => {
      const res = await api(`/api/resume/documents/${encodeURIComponent(btn.dataset.ver)}/verify`, { method: 'POST', body: { kind: btn.dataset.kind } });
      toast(`Verification status: ${res.status} (${(res.errors || []).length} error(s)).`, res.status === 'verified' ? 'ok' : 'warn');
    };
  });
}

export async function renderCopilot(root) {
  const [{ items: apps }, browser] = await Promise.all([api('/api/applications'), api('/api/browser/status')]);

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Application Copilot</h1>
        <p class="page-desc">Human-in-the-loop preflight, answer review, and visible isolated browser prefill. <strong>Final Submit / Apply / Send is always manual.</strong></p>
      </div>
      <div class="btn-row">
        <span class="badge ${browser.active ? 'badge-warn' : 'badge-neutral'}">Browser: ${browser.active ? 'Active' : 'Idle'} (${browser.chrome_available ? 'Chrome ready' : 'Chrome missing'})</span>
        ${browser.active ? `<button id="cp-close-browser" class="btn btn-danger btn-sm" type="button">Close Browser</button>` : ''}
      </div>
    </div>

    ${apps.length
      ? `<div class="grid grid-2">${apps.map((a) => `<article class="card">
          <div class="card-header"><div><h2 class="card-title">${esc(a.company)} — ${esc(a.job_title)}</h2><div class="small faint mono">${esc(a.application_id)} • ${esc(a.ats_provider)}</div></div>${statusBadge(a.state)}</div>
          <div class="small muted">Preflight: ${statusBadge(a.preflight_outcome || 'pending')} • Pending answers: <strong>${esc(a.pending_answer_count || 0)}</strong></div>
          <div class="btn-row mt-12">
            <button class="btn btn-sm" data-open="${esc(a.application_id)}" type="button">Review Answers</button>
            <button class="btn btn-sm" data-inspect="${esc(a.application_id)}" type="button">Inspect Form</button>
            ${a.state === 'ready_for_review' && a.preflight_outcome !== 'not_eligible' ? `<button class="btn btn-primary btn-sm" data-approve-fill="${esc(a.application_id)}" type="button">Approve Prefill</button>` : ''}
            ${a.state === 'approved_for_prefill' ? `<button class="btn btn-primary btn-sm" data-fill="${esc(a.application_id)}" type="button">Prefill (No Submit)</button>` : ''}
            ${a.state === 'awaiting_user_submission' ? `<button class="btn btn-ok btn-sm" data-submitted="${esc(a.application_id)}" type="button">Confirm Submitted</button>` : ''}
          </div>
        </article>`).join('')}</div>`
      : emptyState('No applications prepared yet', 'Open any job in Job Explorer and click "Prepare Application" to run preflight and draft answers.')}
  `;

  root.querySelector('#cp-close-browser')?.addEventListener('click', async () => {
    await api('/api/browser/close', { method: 'POST', body: {} });
    toast('Browser closed.');
    renderCopilot(root);
  });

  async function openAnswerReview(appId) {
    const detail = await api(`/api/applications/${encodeURIComponent(appId)}`);
    const rows = (detail.answers || []).map((m) => {
      const a = m.answer;
      const val = a ? String(a.approved_answer ?? a.draft_answer ?? '') : '';
      const over = m.field.max_length && val.length > m.field.max_length;
      return `<tr>
        <td><strong>${esc(m.field.original_label)}</strong><div class="small faint">${esc(m.field.normalized_type)} · <span style="${over ? 'color:var(--err);font-weight:700' : ''}">${esc(val.length)}${m.field.max_length ? `/${esc(m.field.max_length)}` : ''} chars</span></div></td>
        <td>${a ? statusBadge(a.approval_state) : statusBadge('unanswered')}</td>
        <td class="small">${a ? `<textarea data-ans-txt="${esc(a.answer_id)}" style="min-height:48px;font-size:12px">${esc(val)}</textarea>` : '—'}</td>
        <td class="btn-row">${a ? `<button type="button" class="btn btn-sm" data-ans-save="${esc(a.answer_id)}">Save</button><button type="button" class="btn btn-ok btn-sm" data-ans-ok="${esc(a.answer_id)}">Approve</button><button type="button" class="btn btn-danger btn-sm" data-ans-no="${esc(a.answer_id)}">Reject</button>` : ''}</td>
      </tr>`;
    }).join('');
    openDialog({
      title: `Answer Review — ${detail.application.company}`,
      wide: true,
      bodyHtml: rows ? `<div class="table-wrap"><table><thead><tr><th>Question</th><th>State</th><th>Draft / Value (Editable)</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="muted">No form fields inspected yet. Click "Inspect Form" first.</p>`,
    });
    document.querySelectorAll('[data-ans-save]').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.ansSave;
        const txt = document.querySelector(`[data-ans-txt="${id}"]`)?.value ?? '';
        await api(`/api/applications/answers/${encodeURIComponent(id)}`, { method: 'PATCH', body: { action: 'edit', text: txt } });
        toast('Answer saved (pending review).');
        await openAnswerReview(appId);
        renderCopilot(root);
      };
    });
    document.querySelectorAll('[data-ans-ok]').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.ansOk;
        const txt = document.querySelector(`[data-ans-txt="${id}"]`)?.value;
        await api(`/api/applications/answers/${encodeURIComponent(id)}`, { method: 'PATCH', body: { action: 'approve', text: txt } });
        toast('Answer approved.');
        await openAnswerReview(appId);
        renderCopilot(root);
      };
    });
    document.querySelectorAll('[data-ans-no]').forEach((b) => {
      b.onclick = async () => {
        await api(`/api/applications/answers/${encodeURIComponent(b.dataset.ansNo)}`, { method: 'PATCH', body: { action: 'reject' } });
        toast('Answer rejected.');
        await openAnswerReview(appId);
        renderCopilot(root);
      };
    });
  }

  root.querySelectorAll('[data-open]').forEach((btn) => {
    btn.onclick = () => openAnswerReview(btn.dataset.open);
  });

  root.querySelectorAll('[data-inspect]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const res = await api(`/api/browser/${encodeURIComponent(btn.dataset.inspect)}/inspect`, { method: 'POST', body: {} });
        toast(res.status === 'handoff_required' ? `Handoff required: ${res.restriction?.reason}` : `Inspected ${res.fields?.length ?? 0} field(s).`, res.status === 'handoff_required' ? 'warn' : 'ok');
      } catch (err) { toast(err.message, 'err'); }
    };
  });

  root.querySelectorAll('[data-approve-fill]').forEach((btn) => {
    btn.onclick = async () => {
      const ok = await confirmDialog({ title: 'Approve Browser Prefill?', message: 'This marks the application ready for visible browser prefill. The copilot will never click Submit / Apply / Send.' });
      if (!ok) return;
      await api(`/api/applications/${encodeURIComponent(btn.dataset.approveFill)}/transition`, { method: 'POST', body: { next_state: 'approved_for_prefill', userApprovedPrefill: true } });
      toast('Approved for prefill.');
      renderCopilot(root);
    };
  });

  root.querySelectorAll('[data-fill]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const res = await api(`/api/browser/${encodeURIComponent(btn.dataset.fill)}/prefill`, { method: 'POST', body: { userApprovedPrefill: true } });
        toast(res.status === 'handoff_required' ? res.restriction?.reason : `Prefilled ${res.prefilled?.length ?? 0} field(s); skipped ${res.skipped?.length ?? 0}. Submit manually.`);
        renderCopilot(root);
      } catch (err) { toast(err.message, 'err'); }
    };
  });

  root.querySelectorAll('[data-submitted]').forEach((btn) => {
    btn.onclick = async () => {
      const ok = await confirmDialog({ title: 'Confirm Manual Submission', message: 'Confirm that YOU manually submitted this application on the employer portal. A +7 day follow-up draft will be scheduled.' });
      if (!ok) return;
      await api(`/api/applications/${encodeURIComponent(btn.dataset.submitted)}/transition`, { method: 'POST', body: { next_state: 'submitted_user_confirmed', userConfirmed: true } });
      toast('Marked submitted (user confirmed).');
      renderCopilot(root);
    };
  });
}

export async function renderTracker(root) {
  let mode = 'kanban';
  async function draw() {
    const { items: apps } = await api('/api/applications');
    const cols = [
      ['Prepare / Review', ['discovered', 'preflight_complete', 'preparation_in_progress', 'ready_for_review', 'approved_for_prefill', 'prefilled', 'awaiting_user_submission']],
      ['Submitted', ['submitted_user_confirmed']],
      ['Interview', ['interview']],
      ['Offer', ['offer']],
      ['Closed', ['rejected', 'withdrawn', 'submission_failed']],
    ];

    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Application Tracker</h1>
          <p class="page-desc">${apps.length} record(s) backed by the Phase 6 state machine (no duplicates).</p>
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-sm ${mode === 'kanban' ? 'btn-primary' : ''}" id="tr-kanban">Kanban</button>
          <button type="button" class="btn btn-sm ${mode === 'list' ? 'btn-primary' : ''}" id="tr-list">List</button>
          <a class="btn btn-sm" href="/api/applications/export?format=csv">Export CSV</a>
        </div>
      </div>

      ${!apps.length ? emptyState('No tracked applications yet', 'Prepare an application from Job Explorer to populate your tracker.') : mode === 'kanban'
        ? `<div class="kanban">${cols.map(([label, states]) => {
          const group = apps.filter((a) => states.includes(a.state));
          return `<div class="kanban-col"><div class="kanban-head"><span>${esc(label)}</span><span>${group.length}</span></div>${group.map((a) => `<div class="kanban-card"><strong>${esc(a.company)}</strong><div class="small muted">${esc(a.job_title)}</div><div class="mt-8">${statusBadge(a.state)}</div>${a.followup_date ? `<div class="small faint mt-8">Follow-up: ${esc(a.followup_date)}</div>` : ''}<div class="btn-row mt-8"><button class="btn btn-sm" type="button" data-tr-manage="${esc(a.application_id)}">Update</button></div></div>`).join('')}</div>`;
        }).join('')}</div>`
        : `<div class="table-wrap"><table><thead><tr><th>Company &amp; Role</th><th>ATS</th><th>State</th><th>Submitted</th><th>Follow-up</th><th>Action</th></tr></thead><tbody>${apps.map((a) => `<tr><td><strong>${esc(a.company)}</strong><div class="small muted">${esc(a.job_title)}</div></td><td class="small mono">${esc(a.ats_provider)}</td><td>${statusBadge(a.state)}</td><td class="small">${esc(formatDate(a.submitted_at))}</td><td class="small">${esc(a.followup_date || '—')}</td><td><button class="btn btn-sm" type="button" data-tr-manage="${esc(a.application_id)}">Update</button></td></tr>`).join('')}</tbody></table></div>`}
    `;
    root.querySelector('#tr-kanban').onclick = () => { mode = 'kanban'; draw(); };
    root.querySelector('#tr-list').onclick = () => { mode = 'list'; draw(); };
    root.querySelectorAll('[data-tr-manage]').forEach((btn) => {
      btn.onclick = () => {
        const app = apps.find((x) => x.application_id === btn.dataset.trManage);
        if (!app) return;
        const allowedNext = ['interview', 'offer', 'rejected', 'withdrawn'];
        openDialog({
          title: `Update Application — ${app.company}`,
          bodyHtml: `<div class="small muted" style="margin-bottom:10px">Current state: ${statusBadge(app.state)}</div>
            <label class="field">Transition State (validated by state machine)<select id="tr-next"><option value="">— Keep current state —</option>${allowedNext.map((s) => `<option value="${s}">${s}</option>`).join('')}</select></label>
            <label class="field mt-8">Notes<textarea id="tr-notes">${esc(app.notes || '')}</textarea></label>`,
          actions: [{
            label: 'Save Changes',
            cls: 'btn-primary',
            onClick: async (m) => {
              const nextState = m.querySelector('#tr-next').value;
              const notes = m.querySelector('#tr-notes').value;
              await api(`/api/applications/${encodeURIComponent(app.application_id)}/notes`, { method: 'PATCH', body: { notes } });
              if (nextState) {
                try {
                  await api(`/api/applications/${encodeURIComponent(app.application_id)}/transition`, { method: 'POST', body: { next_state: nextState } });
                } catch (err) {
                  toast(`Notes saved, but transition blocked: ${err.message}`, 'warn');
                  draw();
                  return;
                }
              }
              toast('Application updated.');
              draw();
            },
          }],
        });
      };
    });
  }
  await draw();
}

export async function renderInterviews(root) {
  const data = await api('/api/interviews');
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Interviews &amp; Follow-ups</h1>
        <p class="page-desc">Local schedule, verified STAR evidence hints, debriefs, follow-up drafts (<strong>zero auto-emails</strong>), and local .ICS export.</p>
      </div>
      <button id="iv-add" class="btn btn-primary btn-sm" type="button">Add Interview</button>
    </div>

    <div class="grid grid-2">
      <section class="card">
        <h2 class="card-title">Interviews (${(data.interviews || []).length})</h2>
        ${(data.interviews || []).length
          ? `<ul class="list-plain mt-8">${data.interviews.map((i) => `<li class="list-row"><div><strong>${esc(i.company)} — ${esc(i.role)}</strong><div class="small muted">${esc(i.round)} • ${esc(formatDateTime(i.scheduled_at))}</div></div><div class="btn-row">${statusBadge(i.status)}<a class="btn btn-sm" href="/api/interviews/${encodeURIComponent(i.interview_id)}/ics">.ICS</a><button class="btn btn-sm" type="button" data-debrief="${esc(i.interview_id)}">Prep/Debrief</button></div></li>`).join('')}</ul>`
          : `<p class="muted small mt-8">No interviews scheduled yet.</p>`}
      </section>

      <section class="card">
        <h2 class="card-title">Follow-up Reminders &amp; Drafts (${(data.followups || []).length})</h2>
        ${(data.followups || []).length
          ? `<ul class="list-plain mt-8">${data.followups.map((f) => `<li class="list-row"><div><strong>${esc(f.kind.replace(/_/g, ' '))}</strong><div class="small muted">Due ${esc(f.due_date)} • Draft only (auto_send: false)</div></div><div class="btn-row">${statusBadge(f.status)}${f.status === 'pending' ? `<button class="btn btn-ok btn-sm" data-fu="completed" data-id="${esc(f.followup_id)}" type="button">Done</button><button class="btn btn-sm" data-fu="dismissed" data-id="${esc(f.followup_id)}" type="button">Dismiss</button>` : ''}</div></li>`).join('')}</ul>`
          : `<p class="muted small mt-8">No follow-up reminders yet. Marking an application submitted automatically schedules a +7d draft.</p>`}
      </section>
    </div>

    <section class="card section-gap">
      <h2 class="card-title">Verified STAR Evidence Bank (from Candidate KB)</h2>
      ${(data.verified_evidence_stories || []).length
        ? `<ul class="list-plain mt-8">${data.verified_evidence_stories.slice(0, 10).map((s) => `<li class="list-row"><div><span class="badge badge-ok">${esc(s.category)}</span> ${esc(s.value)}</div><span class="small faint">${esc(s.source_document)}</span></li>`).join('')}</ul>`
        : `<p class="muted small mt-8">Verify experience/project/achievement facts in Candidate Profile to surface grounded STAR story prompts here.</p>`}
    </section>
  `;

  root.querySelector('#iv-add').onclick = () => {
    openDialog({
      title: 'Schedule Local Interview Entry',
      bodyHtml: `<div class="form-grid"><label class="field">Company<input id="iv-co"></label><label class="field">Role<input id="iv-role"></label><label class="field">Round<input id="iv-rnd" value="Technical Screen"></label><label class="field">Date &amp; Time<input id="iv-dt" type="datetime-local"></label><label class="field">Duration (min)<input id="iv-dur" type="number" min="15" max="240" value="60"></label><label class="field">Meeting URL (https://)<input id="iv-url" type="url"></label></div><label class="field mt-8">Prep Notes<textarea id="iv-notes"></textarea></label>`,
      actions: [{
        label: 'Save Interview',
        cls: 'btn-primary',
        onClick: async (m) => {
          const dt = m.querySelector('#iv-dt').value;
          await api('/api/interviews', { method: 'POST', body: { company: m.querySelector('#iv-co').value, role: m.querySelector('#iv-role').value, round: m.querySelector('#iv-rnd').value, scheduled_at: dt ? new Date(dt).toISOString() : new Date().toISOString(), duration_minutes: Number(m.querySelector('#iv-dur').value || 60), meeting_url: m.querySelector('#iv-url').value, prep_notes: m.querySelector('#iv-notes').value } });
          toast('Interview saved locally.');
          renderInterviews(root);
        },
      }],
    });
  };
  root.querySelectorAll('[data-debrief]').forEach((btn) => {
    btn.onclick = () => {
      const iv = (data.interviews || []).find((x) => x.interview_id === btn.dataset.debrief);
      openDialog({
        title: `Prep & Debrief — ${iv.company}`,
        bodyHtml: `<label class="field">Prep Notes<textarea id="db-prep">${esc(iv.prep_notes || '')}</textarea></label><label class="field mt-8">Debrief Notes<textarea id="db-notes">${esc(iv.debrief_notes || '')}</textarea></label><label class="field mt-8">Status<select id="db-st"><option value="scheduled" ${iv.status === 'scheduled' ? 'selected' : ''}>scheduled</option><option value="completed" ${iv.status === 'completed' ? 'selected' : ''}>completed</option><option value="cancelled" ${iv.status === 'cancelled' ? 'selected' : ''}>cancelled</option></select></label>`,
        actions: [{
          label: 'Save',
          cls: 'btn-primary',
          onClick: async (m) => {
            await api(`/api/interviews/${encodeURIComponent(iv.interview_id)}`, { method: 'PATCH', body: { prep_notes: m.querySelector('#db-prep').value, debrief_notes: m.querySelector('#db-notes').value, status: m.querySelector('#db-st').value } });
            toast('Interview updated.');
            renderInterviews(root);
          },
        }],
      });
    };
  });
  root.querySelectorAll('[data-fu]').forEach((btn) => {
    btn.onclick = async () => {
      await api(`/api/followups/${encodeURIComponent(btn.dataset.id)}`, { method: 'PATCH', body: { status: btn.dataset.fu } });
      toast(`Follow-up marked ${btn.dataset.fu}.`);
      renderInterviews(root);
    };
  });
}
