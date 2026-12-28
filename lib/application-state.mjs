// @ts-check
/**
 * lib/application-state.mjs — Application State Machine & Deterministic Preflight.
 *
 * Critical safeguards:
 *   - Autofill (`prefilled`) NEVER automatically transitions to `submitted_user_confirmed`.
 *   - `submitted_user_confirmed` requires explicit user confirmation.
 *   - Phase 4 `not_eligible` veto can NEVER be overridden.
 *   - Duplicate applications for the same job_id are prevented.
 *   - Potentially submitted applications are never blindly retried.
 */

import { atsVendorOf } from '../ats-vendor.mjs';

export const APPLICATION_STATES = Object.freeze([
  'discovered',
  'preflight_complete',
  'preparation_in_progress',
  'ready_for_review',
  'approved_for_prefill',
  'prefilled',
  'awaiting_user_submission',
  'submitted_user_confirmed',
  'submission_failed',
  'withdrawn',
  'rejected',
  'interview',
  'offer',
]);

export const PREFLIGHT_OUTCOMES = Object.freeze([
  'ready',
  'ready_with_warnings',
  'needs_user_input',
  'not_eligible',
  'already_applied',
  'job_unavailable',
]);

const ALLOWED_TRANSITIONS = Object.freeze({
  discovered: new Set(['preflight_complete', 'preparation_in_progress', 'withdrawn']),
  preflight_complete: new Set(['preparation_in_progress', 'ready_for_review', 'withdrawn']),
  preparation_in_progress: new Set(['ready_for_review', 'preflight_complete', 'withdrawn']),
  ready_for_review: new Set(['approved_for_prefill', 'preparation_in_progress', 'withdrawn']),
  approved_for_prefill: new Set(['prefilled', 'ready_for_review', 'submission_failed', 'withdrawn']),
  prefilled: new Set(['awaiting_user_submission', 'submission_failed', 'withdrawn']),
  awaiting_user_submission: new Set(['submitted_user_confirmed', 'submission_failed', 'withdrawn', 'approved_for_prefill']),
  submission_failed: new Set(['ready_for_review', 'approved_for_prefill', 'withdrawn']),
  submitted_user_confirmed: new Set(['interview', 'rejected', 'offer', 'withdrawn']),
  interview: new Set(['interview', 'rejected', 'offer', 'withdrawn']),
  rejected: new Set([]),
  offer: new Set(['withdrawn']),
  withdrawn: new Set([]),
});

export class ApplicationStateError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'ApplicationStateError';
    this.code = code;
  }
}

/**
 * Validate and perform an application state transition.
 */
export function transitionApplicationState(app, nextState, opts = {}) {
  const from = app?.state;
  if (!APPLICATION_STATES.includes(from)) {
    throw new ApplicationStateError('INVALID_CURRENT_STATE', `Unknown current state: "${from}"`);
  }
  if (!APPLICATION_STATES.includes(nextState)) {
    throw new ApplicationStateError('INVALID_NEXT_STATE', `Unknown target state: "${nextState}"`);
  }
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed || !allowed.has(nextState)) {
    throw new ApplicationStateError('INVALID_TRANSITION', `Transition "${from}" -> "${nextState}" is not permitted.`);
  }

  // Hard rule: never auto-submit!
  if (nextState === 'submitted_user_confirmed' && opts.userConfirmed !== true && !opts.confirmationEvidenceRef) {
    throw new ApplicationStateError(
      'USER_CONFIRMATION_REQUIRED',
      'Cannot mark application as submitted_user_confirmed without explicit user confirmation or confirmation evidence.',
    );
  }

  // Hard rule: never approve browser prefill without explicit user approval!
  if (nextState === 'approved_for_prefill' && opts.userApprovedPrefill !== true) {
    throw new ApplicationStateError(
      'PREFILL_APPROVAL_REQUIRED',
      'Cannot transition to approved_for_prefill without explicit user prefill approval.',
    );
  }

  // Hard rule: never retry a potentially submitted failure automatically!
  if (from === 'submission_failed' && (nextState === 'approved_for_prefill' || nextState === 'ready_for_review') && app.potentially_submitted && !opts.userVerifiedNotSubmitted) {
    throw new ApplicationStateError(
      'POTENTIALLY_SUBMITTED_BLOCK',
      'Previous attempt may have submitted. Confirm on the portal that no application was submitted before retrying.',
    );
  }

  const nowIso = opts.nowIso ?? new Date().toISOString();
  const next = {
    ...app,
    state: nextState,
    updated_at: nowIso,
    ...(nextState === 'submitted_user_confirmed' ? {
      submitted_at: opts.submittedAt ?? nowIso,
      confirmation_evidence_ref: opts.confirmationEvidenceRef ?? null,
    } : {}),
    ...(nextState === 'submission_failed' ? {
      potentially_submitted: Boolean(opts.potentiallySubmitted),
      last_failure_reason: String(opts.reason || 'unknown failure').slice(0, 400),
    } : {}),
  };
  return next;
}

/**
 * Deterministic application readiness preflight.
 * Optional missing fields produce warnings, NEVER hard blocks.
 * Phase 4 `not_eligible` vetoes are NEVER overridable.
 */
export function runApplicationPreflight({
  job,
  candidate,
  matchReport = null,
  resumePkg = null,
  existingApplications = [],
  missingRequiredAnswers = [],
  coverLetterRequired = false,
  deadline = null,
  nowMs = Date.now(),
} = {}) {
  const checks = [];
  const blocking = [];
  const warnings = [];
  const fixes = [];

  const add = (id, status, message, fix = null) => {
    checks.push({ id, status, message, fix });
    if (status === 'fail') {
      blocking.push({ id, message });
      if (fix) fixes.push(fix);
    } else if (status === 'warn') {
      warnings.push({ id, message });
      if (fix) fixes.push(fix);
    }
  };

  // 1. Job availability
  if (!job || ['closed', 'expired'].includes(job.posting_status)) {
    add('job_available', 'fail', `Job posting is unavailable (status: ${job?.posting_status ?? 'missing'}).`, 'Refresh job posting or pick an active listing.');
    return { outcome: 'job_unavailable', checks, blocking_reasons: blocking, warnings, actionable_fixes: fixes, ats_vendor: null };
  }
  if (job.posting_status === 'unreachable' || job.posting_status === 'possibly_expired') {
    add('job_available', 'warn', `Job posting status is "${job.posting_status}". Verify link manually before applying.`, `Run \`node scripts/jobs-cli.mjs jobs refresh ${job.job_id}\`.`);
  } else {
    add('job_available', 'pass', `Job posting is active (${job.posting_status}).`);
  }

  // 2. Duplicate / already applied check
  const prev = (existingApplications ?? []).find((a) => a.job_id === job.job_id && ['submitted_user_confirmed', 'interview', 'offer'].includes(a.state));
  if (prev) {
    add('duplicate_application', 'fail', `Already applied to this job (${prev.application_id}, state: ${prev.state}).`, 'Review existing application history instead of re-applying.');
    return { outcome: 'already_applied', checks, blocking_reasons: blocking, warnings, actionable_fixes: fixes, ats_vendor: atsVendorOf(job.application_url || job.job_url || '') };
  }
  add('duplicate_application', 'pass', 'No prior submitted application found for this job.');

  // 3. URL & ATS source match
  const appUrl = job.application_url || job.job_url || '';
  let atsVendor = null;
  if (!appUrl || !/^https?:\/\//i.test(appUrl)) {
    add('url_valid', 'fail', 'Job lacks a valid http(s) application URL.', 'Update job record with the official application URL.');
  } else {
    atsVendor = atsVendorOf(appUrl);
    const hostMismatch = job.job_url && job.application_url && (() => {
      try {
        const jh = new URL(job.job_url).hostname.replace(/^www\./, '');
        const ah = new URL(job.application_url).hostname.replace(/^www\./, '');
        return jh !== ah && !ah.endsWith('greenhouse.io') && !ah.endsWith('lever.co') && !ah.endsWith('ashbyhq.com') && !ah.endsWith('myworkdayjobs.com');
      } catch { return false; }
    })();
    if (hostMismatch) add('url_valid', 'warn', `Application URL host differs from source listing URL host (ATS: ${atsVendor}).`, 'Verify the application URL belongs to the official employer.');
    else add('url_valid', 'pass', `Application URL present (detected ATS: ${atsVendor}).`);
  }

  // 4. Candidate readiness & verified facts
  if (!candidate?.ready) {
    add('candidate_profile', 'fail', candidate?.readiness_reason || 'Candidate profile lacks sufficient verified facts.', 'Run `node scripts/profile-cli.mjs pending` and verify required facts.');
  } else {
    add('candidate_profile', 'pass', `Candidate profile ready (${candidate.verified_count} verified facts, version ${candidate.profile_version}).`);
  }

  if ((candidate?.excluded_counts?.needs_update ?? 0) > 0) {
    add('expired_facts', 'warn', `${candidate.excluded_counts.needs_update} candidate fact(s) marked needs_update.`, 'Review outdated facts via `scripts/profile-cli.mjs pending`.');
  }

  // 5. Phase 4 Eligibility (NEVER overridable!)
  if (matchReport?.eligibility?.status === 'not_eligible') {
    add('eligibility', 'fail', `Phase 4 deterministic eligibility veto: ${matchReport.eligibility.reason}`, 'Do not apply unless job requirements change; deterministic eligibility failure cannot be overridden.');
    return { outcome: 'not_eligible', checks, blocking_reasons: blocking, warnings, actionable_fixes: fixes, ats_vendor: atsVendor };
  }
  if (!matchReport) {
    add('match_report', 'warn', 'No Phase 4 match report exists yet.', `Run \`node scripts/match-cli.mjs ${job.job_id}\`.`);
  } else if (matchReport.eligibility?.status === 'needs_review') {
    add('eligibility', 'warn', `Eligibility needs review: ${matchReport.eligibility.reason}`, 'Verify missing eligibility requirements before submitting.');
  } else {
    add('eligibility', 'pass', `Eligible (score: ${matchReport.match_score ?? 'N/A'}, confidence: ${matchReport.match_confidence ?? 'unknown'}).`);
  }

  // 6. Resume document & verification status
  if (!resumePkg) {
    add('resume_document', 'fail', 'No tailored resume generated for this job.', `Run \`node scripts/resume-cli.mjs resume generate ${job.job_id}\`.`);
  } else {
    if (resumePkg.job_id && resumePkg.job_id !== job.job_id) {
      add('resume_job_match', 'fail', `Resume document targets "${resumePkg.job_id}", not "${job.job_id}".`, 'Generate or select the matching resume package.');
    }
    if (resumePkg.profile_version && candidate?.profile_version && resumePkg.profile_version !== candidate.profile_version) {
      add('resume_freshness', 'warn', 'Resume was generated against an older candidate profile_version.', `Regenerate via \`node scripts/resume-cli.mjs resume generate ${job.job_id}\`.`);
    }
    if (resumePkg.status !== 'verified') {
      add('resume_verified', 'fail', `Resume verification status is "${resumePkg.status}" (must be "verified").`, `Fix errors reported by \`node scripts/resume-cli.mjs resume verify ${resumePkg.doc_id}\`.`);
    } else {
      add('resume_verified', 'pass', `Resume verified (${resumePkg.doc_id}).`);
    }
    const atsScore = resumePkg.ats_score ?? null;
    if (atsScore !== null && atsScore < 70) {
      add('resume_ats', 'warn', `Resume ATS score is ${atsScore}/100.`, `Review \`node scripts/resume-cli.mjs resume ats-check ${resumePkg.doc_id}\`.`);
    } else if (atsScore !== null) {
      add('resume_ats', 'pass', `Resume ATS score: ${atsScore}/100.`);
    }
  }

  // 7. Cover letter check (only blocks when explicitly required!)
  if (coverLetterRequired && !resumePkg?.cover_letter_doc_id) {
    add('cover_letter', 'fail', 'Job requires a cover letter, but none is attached.', `Run \`node scripts/resume-cli.mjs cover-letter generate ${job.job_id}\`.`);
  } else if (!resumePkg?.cover_letter_doc_id) {
    add('cover_letter', 'pass', 'No mandatory cover letter required (optional).');
  } else {
    add('cover_letter', 'pass', `Cover letter attached (${resumePkg.cover_letter_doc_id}).`);
  }

  // 8. Deadline check
  if (deadline) {
    const dlMs = Date.parse(deadline);
    if (Number.isFinite(dlMs) && dlMs < nowMs) {
      add('deadline', 'fail', `Application deadline passed (${deadline}).`, 'Confirm whether posting still accepts late submissions.');
      return { outcome: 'job_unavailable', checks, blocking_reasons: blocking, warnings, actionable_fixes: fixes, ats_vendor: atsVendor };
    }
    if (Number.isFinite(dlMs) && dlMs - nowMs < 3 * 24 * 60 * 60 * 1000) {
      add('deadline', 'warn', `Application deadline is within 3 days (${deadline}).`);
    }
  }

  // 9. Missing required answers
  if (missingRequiredAnswers.length > 0) {
    add('required_answers', 'fail', `${missingRequiredAnswers.length} required application question(s) need answers: ${missingRequiredAnswers.join(', ')}`, 'Provide missing answers via `scripts/apply-cli.mjs answers edit`.');
  } else {
    add('required_answers', 'pass', 'No unanswered required questions flagged.');
  }

  let outcome = 'ready';
  if (blocking.length > 0) outcome = 'needs_user_input';
  else if (warnings.length > 0) outcome = 'ready_with_warnings';

  return {
    outcome,
    ats_vendor: atsVendor,
    checks,
    blocking_reasons: blocking,
    warnings,
    actionable_fixes: fixes,
  };
}
