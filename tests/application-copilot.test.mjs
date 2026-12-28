import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  ApplicationStateError,
  runApplicationPreflight,
  transitionApplicationState,
} from '../lib/application-state.mjs';
import {
  categorizeQuestion,
  createAnswerRecord,
  findReusableApprovedAnswer,
  generateAnswersForFields,
  normalizeFormField,
  updateAnswerRecord,
  validateAnswerForField,
} from '../lib/answer-intelligence.mjs';
import {
  assertAutomationUrlAllowed,
  detectAccessRestriction,
  getAdapterHints,
  mapInspectedDomFields,
  selectAtsAdapter,
} from '../lib/ats-adapters.mjs';
import {
  closeActiveBrowser,
  getBrowserStatus,
  inspectForm,
  matchAnswersToFields,
  prefillForm,
} from '../lib/browser-copilot.mjs';
import {
  appendApplicationEvent,
  computeApplicationAnswersHash,
  createOrUpdateApplication,
  exportApplicationsCsv,
  loadAnswerBank,
  loadApplicationEvents,
  loadFollowups,
  scheduleFollowup,
  stripSensitiveKeys,
  transitionAndSaveApplication,
  updateFollowupStatus,
  upsertAnswerBankRecords,
} from '../lib/application-store.mjs';
import { findLocalBrowserExecutable } from '../lib/resume-studio.mjs';
import { projectVerifiedCandidate } from '../lib/skill-taxonomy.mjs';
import { addFact, createEmptyKnowledgeBase, reviewFact, saveKnowledgeBase } from '../lib/candidate-kb.mjs';
import { saveJobsAndIndex } from '../lib/job-store.mjs';
import { saveEvaluation } from '../lib/match-store.mjs';

function makeSyntheticKb() {
  const facts = [
    { fact_id: 'f_name', category: 'personal', field_key: 'full_name', value: 'Aarav Test', verification_status: 'verified', origin: 'user_manual' },
    { fact_id: 'f_email', category: 'personal', field_key: 'email', value: 'aarav.test@example.com', verification_status: 'verified', origin: 'user_manual' },
    { fact_id: 'f_phone', category: 'personal', field_key: 'phone', value: '+91 90000 00001', verification_status: 'verified', origin: 'user_manual' },
    { fact_id: 'f_city', category: 'personal', field_key: 'city', value: 'Bengaluru', verification_status: 'verified', origin: 'user_manual' },
    { fact_id: 'f_edu', category: 'education', field_key: 'degree', value: 'B.Tech in Computer Science (2026)', verification_status: 'verified', origin: 'user_manual' },
    { fact_id: 'f_skill1', category: 'skill', field_key: 'node', value: 'Node.js', verification_status: 'verified', origin: 'user_manual' },
    { fact_id: 'f_skill2', category: 'skill', field_key: 'pg', value: 'PostgreSQL', verification_status: 'verified', origin: 'user_manual' },
    { fact_id: 'f_exp1', category: 'experience', field_key: 'intern_2025', value: 'Backend Engineering Intern building Node.js REST APIs (2025)', verification_status: 'verified', origin: 'user_manual' },
    { fact_id: 'f_proj1', category: 'project', field_key: 'queue_lite', value: 'Built local SQLite job queue with retry logic in Node.js', verification_status: 'verified', origin: 'user_manual' },
    { fact_id: 'f_pending', category: 'skill', field_key: 'k8s', value: 'Kubernetes', verification_status: 'pending_review', origin: 'ai_extracted' },
  ];
  return {
    schema_version: 2,
    profile_version: 'kb-test-v1',
    personal: { fullName: 'Aarav Test', email: 'aarav.test@example.com' },
    facts,
  };
}

function makeSyntheticJob(overrides = {}) {
  return {
    job_id: 'job_synth_001',
    source_id: 'arbeitnow',
    source_job_id: 'gh-123',
    company: 'ExampleCorp',
    job_title: 'Backend Engineering Intern',
    job_url: 'https://boards.greenhouse.io/examplecorp/jobs/123',
    canonical_url: 'https://boards.greenhouse.io/examplecorp/jobs/123',
    application_url: 'https://boards.greenhouse.io/examplecorp/jobs/123',
    location: 'Bengaluru, India',
    country: 'India',
    work_mode: 'hybrid',
    employment_type: 'internship',
    description: 'Build REST APIs with Node.js and PostgreSQL.',
    required_skills: ['Node.js', 'PostgreSQL'],
    preferred_skills: [],
    posting_status: 'active',
    content_hash: 'hash_abc123',
    source_provenance: [{ source_id: 'arbeitnow', source_job_id: 'gh-123', url: 'https://boards.greenhouse.io/examplecorp/jobs/123', retrieved_at: '2026-12-28T00:00:00.000Z' }],
    validation_warnings: [],
    ...overrides,
  };
}

test('Preflight evaluates all 6 outcomes and locks Phase 4 not_eligible veto', () => {
  const kb = makeSyntheticKb();
  const candidate = projectVerifiedCandidate(kb, { minVerifiedFacts: 1 });
  const job = makeSyntheticJob();
  const verifiedPkg = { doc_id: 'res_1', job_id: job.job_id, profile_version: candidate.profile_version, status: 'verified', ats_score: 94 };

  // ready
  const ready = runApplicationPreflight({
    job,
    candidate,
    matchReport: { eligibility: { status: 'eligible' }, match_score: 88, match_confidence: 'high' },
    resumePkg: verifiedPkg,
  });
  assert.equal(ready.outcome, 'ready');
  assert.equal(ready.ats_vendor, 'greenhouse');

  // ready_with_warnings (optional cover letter not required, missing match report warns)
  const warned = runApplicationPreflight({ job, candidate, matchReport: null, resumePkg: verifiedPkg });
  assert.equal(warned.outcome, 'ready_with_warnings');

  // needs_user_input (unverified resume blocks)
  const needsInput = runApplicationPreflight({
    job,
    candidate,
    matchReport: { eligibility: { status: 'eligible' } },
    resumePkg: { ...verifiedPkg, status: 'needs_review' },
  });
  assert.equal(needsInput.outcome, 'needs_user_input');

  // needs_user_input (mandatory cover letter missing)
  const needsCl = runApplicationPreflight({
    job,
    candidate,
    matchReport: { eligibility: { status: 'eligible' } },
    resumePkg: verifiedPkg,
    coverLetterRequired: true,
  });
  assert.equal(needsCl.outcome, 'needs_user_input');

  // not_eligible veto (NEVER overridable)
  const veto = runApplicationPreflight({
    job,
    candidate,
    matchReport: { eligibility: { status: 'not_eligible', reason: 'Requires 5+ years experience.' } },
    resumePkg: verifiedPkg,
  });
  assert.equal(veto.outcome, 'not_eligible');

  // already_applied
  const dup = runApplicationPreflight({
    job,
    candidate,
    matchReport: { eligibility: { status: 'eligible' } },
    resumePkg: verifiedPkg,
    existingApplications: [{ application_id: 'app_old', job_id: job.job_id, state: 'submitted_user_confirmed' }],
  });
  assert.equal(dup.outcome, 'already_applied');

  // job_unavailable (closed or past deadline)
  assert.equal(runApplicationPreflight({ job: makeSyntheticJob({ posting_status: 'closed' }), candidate }).outcome, 'job_unavailable');
  assert.equal(runApplicationPreflight({ job, candidate, resumePkg: verifiedPkg, deadline: '2020-01-01' }).outcome, 'job_unavailable');
});

test('Question categorization, sensitive demographic guard, and strict validation (no silent truncation)', () => {
  const kb = makeSyntheticKb();
  const candidate = projectVerifiedCandidate(kb, { minVerifiedFacts: 1 });

  assert.equal(categorizeQuestion('First Name *'), 'first_name');
  assert.equal(categorizeQuestion('Expected Salary (CTC)'), 'salary_expectations');
  assert.equal(categorizeQuestion('Voluntary Race / Ethnicity'), 'demographic_sensitive');
  assert.equal(categorizeQuestion('Do you have a disability?'), 'demographic_sensitive');
  assert.equal(categorizeQuestion('Why do you want to work at our company?'), 'why_this_company');

  const essay = normalizeFormField({ field_id: 'why', original_label: 'Why this role?', required: true, input_type: 'textarea', max_length: 20 });
  const tooLong = createAnswerRecord({
    category: 'why_this_role',
    originalQuestion: 'Why this role?',
    text: 'This answer is definitely longer than twenty characters.',
    evidenceFactIds: ['f_exp1'],
    profileVersion: candidate.profile_version,
  });
  const vLong = validateAnswerForField(essay, tooLong, candidate);
  assert.equal(vLong.valid, false);
  assert.equal(vLong.char_count, 56);
  assert.equal(vLong.errors[0].code, 'CHAR_LIMIT_EXCEEDED');

  // Email, URL, select option, rejected, outdated, invalid evidence ID
  const emailField = normalizeFormField({ field_id: 'em', original_label: 'Email', required: true, input_type: 'email' });
  assert.equal(validateAnswerForField(emailField, { draft_answer: 'not-an-email', approval_state: 'pending_review' }, candidate).errors[0].code, 'INVALID_EMAIL');

  const selectField = normalizeFormField({ field_id: 'wm', original_label: 'Work Mode', input_type: 'select', options: ['Remote', 'Hybrid'] });
  assert.equal(validateAnswerForField(selectField, { draft_answer: 'Mars', approval_state: 'pending_review' }, candidate).errors[0].code, 'INVALID_OPTION');

  const rejected = updateAnswerRecord(tooLong, { action: 'reject' });
  assert.ok(validateAnswerForField(essay, rejected, candidate).errors.some((e) => e.code === 'ANSWER_REJECTED'));

  const badEv = createAnswerRecord({ category: 'why_this_role', originalQuestion: 'Why this role?', text: 'Hi', evidenceFactIds: ['f_nonexistent'] });
  assert.ok(validateAnswerForField(essay, badEv, candidate).errors.some((e) => e.code === 'INVALID_EVIDENCE_ID'));

  const sensField = normalizeFormField({ field_id: 'race', original_label: 'Race / Ethnicity', input_type: 'select', options: ['Decline'] });
  assert.equal(validateAnswerForField(sensField, { draft_answer: 'Decline', approval_state: 'pending_review' }, candidate).errors[0].code, 'SENSITIVE_FIELD_UNAPPROVED');
});

test('Answer Bank reuses approved answers, invalidates outdated facts, never auto-approves drafts, and preserves history', () => {
  const kb = makeSyntheticKb();
  const candidate = projectVerifiedCandidate(kb, { minVerifiedFacts: 1 });
  const field = normalizeFormField({ field_id: 'why_role', original_label: 'Why this role?', required: true, input_type: 'textarea' });

  // Attempt to force auto-approval of AI draft -> downgraded to pending_review!
  const draft = createAnswerRecord({
    category: 'why_this_role',
    originalQuestion: 'Why this role?',
    text: 'I built Node.js APIs as an intern.',
    answerKind: 'ai_draft_subjective',
    evidenceFactIds: ['f_exp1'],
    profileVersion: candidate.profile_version,
    approvalState: 'approved',
  });
  assert.equal(draft.approval_state, 'pending_review');

  const approved = updateAnswerRecord(draft, { action: 'approve' });
  assert.equal(approved.approval_state, 'approved');
  assert.equal(findReusableApprovedAnswer([approved], field, candidate).hit?.answer_id, approved.answer_id);

  // Similar but DIFFERENT question must NOT reuse blindly
  const differentField = normalizeFormField({ field_id: 'why_co', original_label: 'Why this role in Singapore specifically?', input_type: 'textarea' });
  assert.equal(findReusableApprovedAnswer([approved], differentField, candidate).hit, null);

  // Remove cited fact -> flagged outdated!
  const kbWithoutExp = { ...kb, facts: kb.facts.filter((f) => f.fact_id !== 'f_exp1') };
  const candidateChanged = projectVerifiedCandidate(kbWithoutExp, { minVerifiedFacts: 1 });
  const staleCheck = findReusableApprovedAnswer([approved], field, candidateChanged);
  assert.equal(staleCheck.hit, null);
  assert.deepEqual(staleCheck.outdated, [approved.answer_id]);

  // Editing an approved answer reverts to pending_review while keeping full history
  const edited = updateAnswerRecord(approved, { action: 'edit', text: 'Updated truthful answer.' });
  assert.equal(edited.approval_state, 'pending_review');
  assert.equal(edited.history.length, 3);
});

test('ATS adapters, prohibited hosts, CAPTCHA/MFA detection, and safe DOM field mapping', () => {
  assert.equal(selectAtsAdapter('https://boards.greenhouse.io/acme/jobs/1'), 'greenhouse');
  assert.equal(selectAtsAdapter('https://jobs.lever.co/acme/2'), 'lever');
  assert.equal(selectAtsAdapter('https://jobs.ashbyhq.com/acme/3'), 'ashby');
  assert.equal(selectAtsAdapter('https://acme.wd1.myworkdayjobs.com/careers/4'), 'workday');
  assert.equal(selectAtsAdapter('https://careers.example.com/apply'), 'generic');
  assert.equal(getAdapterHints('workday').multi_step, true);

  assert.throws(() => assertAutomationUrlAllowed('https://www.linkedin.com/jobs/view/123'), /prohibited/i);
  assert.throws(() => assertAutomationUrlAllowed('https://www.naukri.com/job-listings-1'), /prohibited/i);
  assert.throws(() => assertAutomationUrlAllowed('http://remote.example.com/apply'), /HTTPS/i);
  assert.equal(assertAutomationUrlAllowed('http://127.0.0.1:4321/form').isLoopback, true);

  assert.equal(detectAccessRestriction({ iframeSrcs: ['https://www.google.com/recaptcha/api2/anchor'] }).kind, 'captcha');
  assert.equal(detectAccessRestriction({ bodyText: 'Please verify you are human' }).kind, 'captcha_or_bot_gate');
  assert.equal(detectAccessRestriction({ bodyText: 'Enter the verification code sent to your phone' }).kind, 'auth_or_mfa');
  assert.equal(detectAccessRestriction({ hasPasswordInput: true }).kind, 'login_wall');
  assert.equal(detectAccessRestriction({ bodyText: 'First Name * Email *' }).restricted, false);

  const mapped = mapInspectedDomFields([
    { tag: 'input', type: 'text', id: 'first_name', label: 'First Name *', required: true },
    { tag: 'input', type: 'submit', id: 'btn_submit', label: 'Submit Application' },
    { tag: 'input', type: 'password', id: 'pwd', label: 'Password' },
    { tag: 'input', type: 'hidden', id: 'csrf', label: 'CSRF' },
  ]);
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].field_id, 'first_name');
});

test('State machine enforces user confirmation, prefill approval, and crash-safe retry block', () => {
  const base = { application_id: 'app_1', job_id: 'job_1', state: 'ready_for_review' };
  assert.throws(() => transitionApplicationState(base, 'approved_for_prefill'), (e) => e instanceof ApplicationStateError && e.code === 'PREFILL_APPROVAL_REQUIRED');

  const approved = transitionApplicationState(base, 'approved_for_prefill', { userApprovedPrefill: true });
  const prefilled = transitionApplicationState(approved, 'prefilled');
  const awaiting = transitionApplicationState(prefilled, 'awaiting_user_submission');

  // Cannot transition directly to submitted without explicit confirmation!
  assert.throws(() => transitionApplicationState(awaiting, 'submitted_user_confirmed'), (e) => e.code === 'USER_CONFIRMATION_REQUIRED');
  // Cannot jump directly from prefilled -> submitted!
  assert.throws(() => transitionApplicationState(prefilled, 'submitted_user_confirmed', { userConfirmed: true }), (e) => e.code === 'INVALID_TRANSITION');

  const submitted = transitionApplicationState(awaiting, 'submitted_user_confirmed', { userConfirmed: true, confirmationEvidenceRef: 'receipt-001' });
  assert.equal(submitted.state, 'submitted_user_confirmed');
  assert.equal(submitted.confirmation_evidence_ref, 'receipt-001');

  const interview = transitionApplicationState(submitted, 'interview');
  assert.equal(transitionApplicationState(interview, 'offer').state, 'offer');

  // Potentially submitted failure cannot be retried without user verification
  const failed = transitionApplicationState(awaiting, 'submission_failed', { potentiallySubmitted: true, reason: 'Network drop after click' });
  assert.throws(() => transitionApplicationState(failed, 'approved_for_prefill', { userApprovedPrefill: true }), (e) => e.code === 'POTENTIALLY_SUBMITTED_BLOCK');
  assert.equal(transitionApplicationState(failed, 'approved_for_prefill', { userApprovedPrefill: true, userVerifiedNotSubmitted: true }).state, 'approved_for_prefill');
});

test('Mocked Ollama draft generation: think:false, num_ctx:8192, strips fake fact IDs, unloads in finally, zero cloud fallback', async () => {
  const kb = makeSyntheticKb();
  const candidate = projectVerifiedCandidate(kb, { minVerifiedFacts: 1 });
  const job = makeSyntheticJob();
  const fields = [
    normalizeFormField({ field_id: 'email', original_label: 'Email', required: true, input_type: 'email' }),
    normalizeFormField({ field_id: 'salary', original_label: 'Expected Salary', required: false, input_type: 'number' }),
    normalizeFormField({ field_id: 'why_role', original_label: 'Why this role?', required: true, input_type: 'textarea' }),
  ];

  const calls = [];
  let unloaded = 0;
  const mockClient = {
    async chat(req) {
      calls.push(req);
      return {
        text: JSON.stringify({
          answer: 'My Node.js internship experience building REST APIs aligns directly with this backend role.',
          evidence_fact_ids: ['f_exp1', 'f_hallucinated_999'],
        }),
        json: {
          answer: 'My Node.js internship experience building REST APIs aligns directly with this backend role.',
          evidence_fact_ids: ['f_exp1', 'f_hallucinated_999'],
        },
      };
    },
    async unloadModel() { unloaded += 1; },
  };

  const gen = await generateAnswersForFields({ fields, kb, candidate, job, useAi: true, think: false, client: mockClient });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].think, false);
  assert.equal(calls[0].numCtx, 8192);
  assert.equal(unloaded, 1);

  const salary = gen.results.find((r) => r.field.field_id === 'salary').answer;
  assert.equal(salary.answer_kind, 'requires_user_input');
  assert.equal(salary.draft_answer, '');

  const why = gen.results.find((r) => r.field.field_id === 'why_role').answer;
  assert.equal(why.approval_state, 'pending_review');
  assert.deepEqual(why.evidence_fact_ids, ['f_exp1']); // hallucinated ID stripped!

  // Failing Ollama falls back to local deterministic draft and still unloads
  let unloadedOnFail = 0;
  const failingClient = {
    async chat() { throw new Error('Ollama timeout'); },
    async unloadModel() { unloadedOnFail += 1; },
  };
  const genFail = await generateAnswersForFields({ fields: [fields[2]], kb, candidate, job, useAi: true, client: failingClient });
  assert.equal(unloadedOnFail, 1);
  assert.equal(genFail.results[0].answer.approval_state, 'pending_review');
  assert.ok(genFail.results[0].answer.draft_answer.length > 0);
});

test('Application store: duplicate guard, secret scrubbing, audit trail, follow-ups (no auto-email), CSV export, answers hash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-phase6-store-'));
  try {
    const app1 = createOrUpdateApplication({
      application_id: 'app_dup_1',
      job_id: 'job_dup',
      company: 'ExampleCorp',
      job_title: 'Backend Intern',
      application_url: 'https://boards.greenhouse.io/examplecorp/jobs/1',
      ats_provider: 'greenhouse',
      state: 'ready_for_review',
      answers_content_hash: computeApplicationAnswersHash({
        fieldMappings: [{ field: normalizeFormField({ field_id: 'em', original_label: 'Email', input_type: 'email' }), answer: { draft_answer: 'a@example.com' } }],
      }),
    }, dir);
    assert.match(app1.answers_content_hash, /^sha256:/);

    const app2 = transitionAndSaveApplication(app1.application_id, 'approved_for_prefill', { userApprovedPrefill: true }, dir);
    const app3 = transitionAndSaveApplication(app2.application_id, 'prefilled', {}, dir);
    const app4 = transitionAndSaveApplication(app3.application_id, 'awaiting_user_submission', {}, dir);
    transitionAndSaveApplication(app4.application_id, 'submitted_user_confirmed', { userConfirmed: true }, dir);

    assert.throws(() => createOrUpdateApplication({ application_id: 'app_dup_2', job_id: 'job_dup', company: 'ExampleCorp', job_title: 'Backend Intern' }, dir), (e) => e.code === 'DUPLICATE_APPLICATION');

    // Secret scrubbing on audit events
    appendApplicationEvent({ type: 'test', cookie: 'secret-cookie', password: 'secret', token: 'tok', safe_key: 'ok' }, dir);
    const events = loadApplicationEvents(null, dir);
    const last = events[events.length - 1];
    assert.equal(last.safe_key, 'ok');
    assert.equal('cookie' in last, false);
    assert.equal('password' in last, false);
    assert.equal('token' in last, false);
    assert.deepEqual(stripSensitiveKeys({ api_key: 'x', ok: 1 }), { ok: 1 });

    // Follow-up draft (never auto-emails!)
    const fup = scheduleFollowup({ applicationId: app1.application_id, daysAfter: 7 }, dir);
    assert.equal(fup.auto_send, false);
    assert.match(fup.draft_message, /Following up/);
    assert.equal(updateFollowupStatus(fup.followup_id, 'completed', dir).status, 'completed');
    assert.equal(loadFollowups(dir)[0].status, 'completed');

    const csv = exportApplicationsCsv(dir);
    assert.match(csv, /app_dup_1/);
    assert.match(csv, /submitted_user_confirmed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Live local Playwright + system Chrome smoke test on synthetic HTML form (never clicks Submit, detects CAPTCHA)', async (t) => {
  const browserExe = findLocalBrowserExecutable();
  if (!browserExe) {
    t.skip('No system Chrome/Edge executable available');
    return;
  }

  const ghHtml = readFileSync(resolve('test-fixtures/applications/synthetic-form-greenhouse.html'), 'utf8');
  const capHtml = readFileSync(resolve('test-fixtures/applications/synthetic-form-captcha.html'), 'utf8');

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/captcha' ? capHtml : ghHtml);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDocs = mkdtempSync(join(tmpdir(), 'ca-phase6-docs-'));
  const tmpApps = mkdtempSync(join(tmpdir(), 'ca-phase6-apps-'));
  const fakePdf = join(tmpDocs, 'resume-synth.pdf');
  writeFileSync(fakePdf, '%PDF-1.4\n%synthetic\n', 'utf8');

  try {
    // 1. CAPTCHA page triggers immediate human handoff
    const capRes = await inspectForm(`${baseUrl}/captcha`, { headlessForLocalTest: true, appsDir: tmpApps });
    assert.equal(capRes.status, 'handoff_required');
    assert.equal(capRes.restriction.restricted, true);

    // 2. Inspect synthetic Greenhouse form (Submit button excluded)
    const insp = await inspectForm(`${baseUrl}/form`, { headlessForLocalTest: true, appsDir: tmpApps });
    assert.equal(insp.status, 'inspected');
    assert.ok(insp.fields.some((f) => f.field_id === 'first_name'));
    assert.ok(insp.fields.some((f) => f.field_id === 'why_role' && f.max_length === 200));
    assert.equal(insp.fields.some((f) => f.field_id === 'submit_app'), false);

    // 3. Prefill refuses without approval
    await assert.rejects(() => prefillForm(`${baseUrl}/form`, [], { headlessForLocalTest: true, userApprovedPrefill: false }), /approval/i);

    // 4. Approved prefill fills safe fields, uploads verified PDF, skips unapproved demographic, NEVER submits!
    const kb = makeSyntheticKb();
    const candidate = projectVerifiedCandidate(kb, { minVerifiedFacts: 1 });
    const answers = [
      { field_id: 'first_name', category: 'first_name', original_question: 'First Name', approved_answer: 'Aarav', approval_state: 'approved', evidence_fact_ids: ['f_name'] },
      { field_id: 'last_name', category: 'last_name', original_question: 'Last Name', approved_answer: 'Test', approval_state: 'approved', evidence_fact_ids: ['f_name'] },
      { field_id: 'email', category: 'email', original_question: 'Email', approved_answer: 'aarav.test@example.com', approval_state: 'approved', evidence_fact_ids: ['f_email'] },
      { field_id: 'phone', category: 'phone', original_question: 'Phone', approved_answer: '+91 90000 00001', approval_state: 'approved', evidence_fact_ids: ['f_phone'] },
      { field_id: 'why_role', category: 'why_this_role', original_question: 'Why this role?', approved_answer: 'Built Node.js REST APIs as an intern.', approval_state: 'approved', evidence_fact_ids: ['f_exp1'] },
      { field_id: 'work_mode', category: 'unknown_custom', original_question: 'Preferred Work Mode', approved_answer: 'Hybrid', approval_state: 'approved', evidence_fact_ids: [] },
      // Unapproved demographic field MUST be skipped!
      { field_id: 'race_ethnicity', category: 'demographic_sensitive', original_question: 'Voluntary Race / Ethnicity (Demographic)', draft_answer: 'Other', approval_state: 'pending_review', evidence_fact_ids: [] },
    ];
    const mappings = matchAnswersToFields(insp.fields, answers).map((m) => (
      m.field.input_type === 'file'
        ? { field: m.field, attachment_path: fakePdf, attachment_verified: true }
        : m
    ));

    const fillRes = await prefillForm(`${baseUrl}/form`, mappings, {
      headlessForLocalTest: true,
      userApprovedPrefill: true,
      appState: 'approved_for_prefill',
      candidate,
      allowedDocsRoot: tmpDocs,
      appsDir: tmpApps,
      verifyReadback: true,
    });

    assert.equal(fillRes.status, 'prefilled');
    assert.equal(fillRes.submit_clicked, false);
    assert.equal(fillRes.readback.submit_count, 0);
    assert.equal(fillRes.readback.values.first_name, 'Aarav');
    assert.equal(fillRes.readback.values.last_name, 'Test');
    assert.equal(fillRes.readback.values.email, 'aarav.test@example.com');
    assert.equal(fillRes.readback.values.work_mode, 'Hybrid');
    assert.equal(fillRes.readback.values.race_ethnicity, ''); // skipped!
    assert.ok(fillRes.skipped.some((s) => s.field_id === 'race_ethnicity' && s.reason.includes('sensitive')));
    assert.ok(fillRes.prefilled.some((p) => p.field_id === 'resume_file' && p.kind === 'file'));
    assert.equal(getBrowserStatus(tmpApps).active, false);
  } finally {
    await closeActiveBrowser(tmpApps).catch(() => {});
    server.close();
    rmSync(tmpDocs, { recursive: true, force: true });
    rmSync(tmpApps, { recursive: true, force: true });
  }
});

test('CLI smoke test (`scripts/apply-cli.mjs`) and .gitignore privacy checks', () => {
  const root = mkdtempSync(join(tmpdir(), 'ca-phase6-cli-'));
  const kbDir = join(root, 'kb');
  const jobsDir = join(root, 'jobs');
  const docsDir = join(root, 'docs');
  const appsDir = join(root, 'apps');

  try {
    const kb = createEmptyKnowledgeBase();
    for (const f of makeSyntheticKb().facts) {
      const added = addFact(kb, {
        category: f.category,
        field_key: f.field_key,
        value: f.value,
        source_document: 'synthetic-cv.md',
        source_location: 'line 1',
        supporting_excerpt: String(f.value),
        origin: f.origin,
      });
      if (f.verification_status === 'verified') {
        reviewFact(kb, added.fact.fact_id, { status: 'verified' });
      }
    }
    saveKnowledgeBase(kb, kbDir);
    const job = makeSyntheticJob();
    saveJobsAndIndex([job], { dataDir: jobsDir, updateArchive: false });
    saveEvaluation({ job_id: job.job_id, job_content_hash: job.content_hash, profile_version: kb.profile_version ?? '', scoring_version: '1.0', prompt_schema_version: '1.0', eligibility: { status: 'eligible', reason: 'All passed' }, match_score: 85, match_confidence: 'high', evaluated_at: new Date().toISOString() }, { jobsDataDir: jobsDir });

    const runCli = (...args) => JSON.parse(execFileSync(process.execPath, [
      resolve('scripts/apply-cli.mjs'),
      ...args,
      '--kb-dir', kbDir,
      '--jobs-dir', jobsDir,
      '--docs-dir', docsDir,
      '--apps-dir', appsDir,
      '--json',
    ], { encoding: 'utf8' }));

    const prep = runCli('prepare', job.job_id, '--from-file', resolve('test-fixtures/applications/synthetic-questions.json'));
    const appId = prep.application.application_id;
    assert.equal(prep.application.state, 'ready_for_review');
    assert.ok(loadAnswerBank(appsDir).length >= 5);

    const approveRes = runCli('answers', 'approve', appId);
    assert.ok(approveRes.approved_ids.length >= 4);

    // Ensure sensitive field wasn't auto-approved by bulk app approve
    const sensRec = loadAnswerBank(appsDir).find((r) => r.category === 'demographic_sensitive');
    assert.notEqual(sensRec.approval_state, 'approved');

    const rev = runCli('review', appId, '--approve-prefill');
    assert.equal(rev.state, 'approved_for_prefill');

    const hist = runCli('history');
    assert.equal(hist.applications.length, 1);
    assert.ok(hist.events.length >= 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // .gitignore check
  const checkIgnored = (p) => {
    try { execFileSync('git', ['check-ignore', '-q', p]); return true; } catch { return false; }
  };
  assert.equal(checkIgnored('data/applications/applications.json'), true);
  assert.equal(checkIgnored('data/browser-profile/Default/Cookies'), true);
  assert.equal(checkIgnored('package-lock.json'), false);
});
