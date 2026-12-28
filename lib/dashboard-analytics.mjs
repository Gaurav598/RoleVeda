// @ts-check
/**
 * lib/dashboard-analytics.mjs — Deterministic Daily Briefing, Smart Task Center,
 * Career Analytics, Global Search & Safe CSV Export.
 *
 * Strict honesty rules:
 *   - Uses ONLY real locally persisted data (zero mock stats, zero sample jobs!).
 *   - Never divides by zero (rates return null + sample_size when denominator is 0).
 *   - Never treats missing application status as rejection.
 *   - CSV export neutralizes spreadsheet formula prefixes (=, +, -, @, \t, \r).
 */

import { normalizeSkill } from './skill-taxonomy.mjs';

const STRONG_RECS = new Set(['excellent_match', 'strong_match']);
const DAY_MS = 24 * 60 * 60 * 1000;

function safeRate(numerator, denominator) {
  if (!denominator || denominator <= 0) return { rate: null, numerator: numerator || 0, denominator: 0 };
  return {
    rate: Number(((numerator / denominator) * 100).toFixed(1)),
    numerator,
    denominator,
  };
}

function parseCutoff(range) {
  const now = Date.now();
  if (range === '7d') return now - 7 * DAY_MS;
  if (range === '30d') return now - 30 * DAY_MS;
  if (range === '90d') return now - 90 * DAY_MS;
  return 0;
}

function inRange(iso, cutoffMs) {
  if (!cutoffMs) return true;
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= cutoffMs;
}

export function neutralizeCsvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Compute Overview KPIs, Daily Briefing, Smart Action Queue, and Activity Feed.
 */
export function buildOverviewAndBriefing({
  jobs = [],
  evaluations = {},
  kb = { facts: [] },
  documents = [],
  applications = [],
  events = [],
  followups = [],
  interviews = [],
  lastScanAt = null,
  nowMs = Date.now(),
} = {}) {
  const activeJobs = jobs.filter((j) => ['new', 'active', 'refreshed'].includes(j.posting_status));
  const lastScanMs = lastScanAt ? Date.parse(lastScanAt) : 0;
  const newSinceScan = lastScanMs
    ? jobs.filter((j) => j.first_seen_at && Date.parse(j.first_seen_at) >= lastScanMs)
    : jobs.filter((j) => j.posting_status === 'new');

  const evalList = Object.values(evaluations ?? {});
  const strongMatches = evalList.filter((e) => STRONG_RECS.has(e.recommendation));
  const needsReview = evalList.filter((e) => e.eligibility?.status === 'needs_review' || e.recommendation === 'needs_review');
  const ineligible = evalList.filter((e) => e.eligibility?.status === 'not_eligible' || e.recommendation === 'not_eligible');

  const appsByState = {};
  for (const a of applications) {
    appsByState[a.state] = (appsByState[a.state] ?? 0) + 1;
  }

  const dueFollowups = followups.filter((f) => f.status === 'pending' && f.due_date && Date.parse(`${f.due_date}T23:59:59Z`) <= nowMs + 7 * DAY_MS);
  const upcomingInterviews = interviews.filter((i) => i.status !== 'completed' && i.status !== 'cancelled' && i.scheduled_at && Date.parse(i.scheduled_at) >= nowMs - DAY_MS);
  const pendingFacts = (kb?.facts ?? []).filter((f) => f.verification_status === 'pending_review');
  const contradictionCount = (kb?.warnings ?? []).filter((w) => !w.resolved).length;
  const docsNeedingReview = documents.filter((d) => d.status !== 'verified');
  const appsRequiringAction = applications.filter((a) => ['ready_for_review', 'approved_for_prefill', 'awaiting_user_submission', 'submission_failed'].includes(a.state));

  // Missing skills frequency across target evaluations
  const missingSkillCounts = new Map();
  for (const ev of evalList) {
    for (const sk of ev.missing_required_skills ?? []) {
      const k = normalizeSkill(sk)?.display || String(sk);
      missingSkillCounts.set(k, (missingSkillCounts.get(k) ?? 0) + 1);
    }
  }
  const topMissingSkills = [...missingSkillCounts.entries()]
    .map(([skill, count]) => ({ skill, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  // Recent outcomes
  const recentOutcomeChanges = events
    .filter((e) => e.type === 'state_transition' && ['submitted_user_confirmed', 'interview', 'offer', 'rejected', 'withdrawn'].includes(e.to))
    .slice(-10)
    .reverse();

  // Approaching deadlines (from jobs that expose a deadline field if present)
  const approachingDeadlines = activeJobs
    .filter((j) => j.deadline && Date.parse(j.deadline) >= nowMs && Date.parse(j.deadline) <= nowMs + 7 * DAY_MS)
    .slice(0, 10)
    .map((j) => ({ job_id: j.job_id, company: j.company, job_title: j.job_title, deadline: j.deadline }));

  // Deterministic Smart Task Center (advisory only — never auto-executes!)
  const smartTasks = [];
  if (pendingFacts.length > 0) smartTasks.push({ id: 'verify_facts', severity: 'warning', title: `Review ${pendingFacts.length} pending candidate fact(s)`, route: '/profile', action_label: 'Review facts' });
  if (contradictionCount > 0) smartTasks.push({ id: 'contradictions', severity: 'warning', title: `Resolve ${contradictionCount} profile contradiction warning(s)`, route: '/profile', action_label: 'Inspect warnings' });
  if (docsNeedingReview.length > 0) smartTasks.push({ id: 'review_docs', severity: 'warning', title: `${docsNeedingReview.length} generated document(s) need factual review`, route: '/resume', action_label: 'Open Resume Studio' });
  if (appsRequiringAction.length > 0) smartTasks.push({ id: 'apps_action', severity: 'info', title: `${appsRequiringAction.length} application(s) awaiting review or submission`, route: '/copilot', action_label: 'Open Copilot' });
  if (dueFollowups.length > 0) smartTasks.push({ id: 'due_followups', severity: 'info', title: `${dueFollowups.length} follow-up reminder(s) due within 7 days`, route: '/interviews', action_label: 'View reminders' });
  if (upcomingInterviews.length > 0) smartTasks.push({ id: 'upcoming_interviews', severity: 'accent', title: `${upcomingInterviews.length} upcoming interview(s) scheduled`, route: '/interviews', action_label: 'Prepare' });
  if (newSinceScan.length > 0) smartTasks.push({ id: 'new_jobs', severity: 'info', title: `${newSinceScan.length} new job(s) ready for evaluation`, route: '/jobs', action_label: 'Explore jobs' });
  if (topMissingSkills.length > 0) smartTasks.push({ id: 'skill_gaps', severity: 'neutral', title: `Top missing skill: ${topMissingSkills[0].skill} (${topMissingSkills[0].count} target job(s))`, route: '/analytics', action_label: 'View skill gaps' });

  const activity = [
    ...events.slice(-15).map((e) => ({ at: e.at, kind: 'application', summary: `${e.type}${e.to ? ` → ${e.to}` : ''}`, ref: e.application_id ?? null })),
    ...documents.slice(0, 8).map((d) => ({ at: d.saved_at, kind: 'document', summary: `Document ${d.doc_id} (${d.kind}, ${d.status})`, ref: d.doc_id })),
    ...evalList.slice(0, 8).map((e) => ({ at: e.evaluated_at, kind: 'match', summary: `Evaluated ${e.company} — ${e.job_title} (${e.recommendation})`, ref: e.job_id })),
  ]
    .filter((x) => x.at)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 20);

  return {
    generated_at: new Date(nowMs).toISOString(),
    data_source: 'local_persisted_only',
    kpis: {
      active_jobs: activeJobs.length,
      total_jobs: jobs.length,
      new_since_last_scan: newSinceScan.length,
      excellent_and_strong_matches: strongMatches.length,
      jobs_needing_review: needsReview.length,
      ineligible_jobs: ineligible.length,
      total_applications: applications.length,
      applications_by_state: appsByState,
      upcoming_followups: dueFollowups.length,
      upcoming_interviews: upcomingInterviews.length,
      pending_candidate_facts: pendingFacts.length,
      pending_application_answers: applications.reduce((acc, a) => acc + (a.pending_answer_count ?? 0), 0),
      resumes_awaiting_review: docsNeedingReview.length,
    },
    briefing: {
      new_high_relevance: strongMatches
        .sort((a, b) => (b.match_score ?? 0) - (a.match_score ?? 0))
        .slice(0, 5)
        .map((e) => ({ job_id: e.job_id, company: e.company, job_title: e.job_title, match_score: e.match_score, recommendation: e.recommendation })),
      approaching_deadlines: approachingDeadlines,
      followups_due: dueFollowups.slice(0, 8),
      interviews_approaching: upcomingInterviews.slice(0, 8),
      applications_requiring_action: appsRequiringAction.slice(0, 8).map((a) => ({ application_id: a.application_id, company: a.company, job_title: a.job_title, state: a.state })),
      pending_profile_facts: pendingFacts.length,
      frequently_missing_skills: topMissingSkills,
      recent_outcome_changes: recentOutcomeChanges,
    },
    smart_tasks: smartTasks,
    activity,
  };
}

/**
 * Full Career Analytics computed strictly from local records with zero div-by-zero.
 */
export function buildCareerAnalytics({
  jobs = [],
  evaluations = {},
  kb = { facts: [] },
  documents = [],
  applications = [],
  events = [],
  followups = [],
  interviews = [],
  range = 'all',
} = {}) {
  const cutoff = parseCutoff(range);
  const fJobs = jobs.filter((j) => inRange(j.first_seen_at ?? j.posted_at, cutoff));
  const fEvals = Object.values(evaluations ?? {}).filter((e) => inRange(e.evaluated_at, cutoff));
  const fApps = applications.filter((a) => inRange(a.created_at ?? a.updated_at, cutoff));
  const fFollowups = followups.filter((f) => inRange(f.created_at, cutoff));
  const fDocs = documents.filter((d) => inRange(d.saved_at, cutoff));

  // Jobs discovered over time (daily buckets YYYY-MM-DD)
  const discoveredByDay = new Map();
  const bySource = new Map();
  const byLocation = new Map();
  const byRole = new Map();
  for (const j of fJobs) {
    const day = String(j.first_seen_at ?? j.posted_at ?? '').slice(0, 10) || 'unknown';
    discoveredByDay.set(day, (discoveredByDay.get(day) ?? 0) + 1);
    bySource.set(j.source_id || 'unknown', (bySource.get(j.source_id || 'unknown') ?? 0) + 1);
    byLocation.set(j.location || 'Unspecified', (byLocation.get(j.location || 'Unspecified') ?? 0) + 1);
    byRole.set(j.employment_type || 'Unspecified', (byRole.get(j.employment_type || 'Unspecified') ?? 0) + 1);
  }

  const eligibleCount = fEvals.filter((e) => e.eligibility?.status === 'eligible').length;
  const ineligibleCount = fEvals.filter((e) => e.eligibility?.status === 'not_eligible').length;
  const needsReviewCount = fEvals.filter((e) => e.eligibility?.status === 'needs_review').length;

  // Funnel (missing status is NEVER counted as rejected!)
  const prepared = fApps.length;
  const submitted = fApps.filter((a) => ['submitted_user_confirmed', 'interview', 'offer', 'rejected'].includes(a.state)).length;
  const responded = fApps.filter((a) => ['interview', 'offer', 'rejected'].includes(a.state)).length;
  const interviewed = fApps.filter((a) => ['interview', 'offer'].includes(a.state)).length;
  const offers = fApps.filter((a) => a.state === 'offer').length;
  const rejected = fApps.filter((a) => a.state === 'rejected').length;
  const withdrawn = fApps.filter((a) => a.state === 'withdrawn').length;

  // Average days to first response (submitted -> interview/offer/rejected event)
  const responseDays = [];
  for (const app of fApps) {
    if (!app.submitted_at) continue;
    const respEv = events.find((e) => e.application_id === app.application_id && e.type === 'state_transition' && ['interview', 'offer', 'rejected'].includes(e.to));
    if (!respEv?.at) continue;
    const diff = (Date.parse(respEv.at) - Date.parse(app.submitted_at)) / DAY_MS;
    if (Number.isFinite(diff) && diff >= 0) responseDays.push(diff);
  }
  const avgDaysToResponse = responseDays.length
    ? Number((responseDays.reduce((a, b) => a + b, 0) / responseDays.length).toFixed(1))
    : null;

  // Skill gap analytics
  const missingReq = new Map();
  const missingWeighted = new Map(); // ai-job-search /upskill near-miss weighting: (100 - score) / 100
  const weakEvidence = new Map();
  const requestedAll = new Map();
  for (const ev of fEvals) {
    const score = Number.isFinite(ev.match_score) ? Math.max(0, Math.min(100, ev.match_score)) : 50;
    const gapWeight = Number(((100 - score) / 100).toFixed(2));
    for (const reqItem of ev.skill_match?.required ?? []) {
      const label = normalizeSkill(reqItem.skill)?.display || String(reqItem.skill);
      requestedAll.set(label, (requestedAll.get(label) ?? 0) + 1);
      if (reqItem.classification === 'no_evidence' || reqItem.classification === 'unverified') {
        missingReq.set(label, (missingReq.get(label) ?? 0) + 1);
        missingWeighted.set(label, Number(((missingWeighted.get(label) ?? 0) + gapWeight).toFixed(2)));
      } else if (reqItem.classification === 'partial_match' || reqItem.classification === 'related_match') {
        weakEvidence.set(label, (weakEvidence.get(label) ?? 0) + 1);
      }
    }
  }

  // Verified KB skill origin breakdown (projects-only vs professional experience)
  const verifiedFacts = (kb?.facts ?? []).filter((f) => f.verification_status === 'verified');
  const expText = verifiedFacts.filter((f) => f.category === 'experience').map((f) => String(f.value ?? '').toLowerCase()).join(' ');
  const projText = verifiedFacts.filter((f) => f.category === 'project').map((f) => String(f.value ?? '').toLowerCase()).join(' ');
  const verifiedSkills = verifiedFacts.filter((f) => f.category === 'skill');
  const projectOnlySkills = [];
  const experienceBackedSkills = [];
  for (const sf of verifiedSkills) {
    const label = String(sf.value ?? '').trim();
    const low = label.toLowerCase();
    const inExp = expText.includes(low);
    const inProj = projText.includes(low);
    if (inExp) experienceBackedSkills.push(label);
    else if (inProj) projectOnlySkills.push(label);
  }

  const topMap = (m, max = 10) => [...m.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count).slice(0, max);

  const followupsCompleted = fFollowups.filter((f) => f.status === 'completed').length;
  const atsTrend = fDocs
    .filter((d) => Number.isFinite(d.ats_score))
    .map((d) => ({ doc_id: d.doc_id, at: d.saved_at, ats_score: d.ats_score }))
    .slice(0, 20);

  return {
    range,
    generated_at: new Date().toISOString(),
    sample_sizes: {
      jobs: fJobs.length,
      evaluations: fEvals.length,
      applications: fApps.length,
      documents: fDocs.length,
      response_samples: responseDays.length,
    },
    job_pipeline: {
      discovered_over_time: [...discoveredByDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, count]) => ({ date, count })),
      evaluated: fEvals.length,
      strong_matches: fEvals.filter((e) => STRONG_RECS.has(e.recommendation)).length,
      eligible: eligibleCount,
      not_eligible: ineligibleCount,
      needs_review: needsReviewCount,
      by_source: topMap(bySource),
      by_location: topMap(byLocation),
      by_role_type: topMap(byRole),
    },
    application_funnel: {
      prepared,
      submitted,
      responded,
      interview: interviewed,
      offer: offers,
      rejected,
      withdrawn,
      no_response_yet: Math.max(0, submitted - responded),
    },
    conversions: {
      application_to_response: safeRate(responded, submitted),
      response_to_interview: safeRate(interviewed, responded),
      interview_to_offer: safeRate(offers, interviewed),
      avg_days_to_response: avgDaysToResponse,
    },
    skill_gaps: {
      frequently_missing: topMap(missingReq),
      weak_evidence: topMap(weakEvidence),
      most_requested: topMap(requestedAll),
      project_only_skills: projectOnlySkills.slice(0, 20),
      experience_backed_skills: experienceBackedSkills.slice(0, 20),
      learning_priorities: [...missingWeighted.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([skill, weighted_score]) => ({
          skill,
          target_jobs: missingReq.get(skill) ?? 0,
          weighted_score,
          reason: `Missing verified evidence in ${missingReq.get(skill) ?? 0} evaluated job(s) (near-miss weight ${weighted_score})`,
        })),
    },
    personal_performance: {
      applications_activity: fApps.length,
      followups_total: fFollowups.length,
      followups_completed: followupsCompleted,
      followup_completion_rate: safeRate(followupsCompleted, fFollowups.length),
      document_quality_trend: atsTrend,
      interview_records: interviews.filter((i) => inRange(i.scheduled_at ?? i.created_at, cutoff)).length,
    },
  };
}

/**
 * Global bounded search over real local records.
 */
export function runGlobalSearch(query, { jobs = [], applications = [], documents = [], kb = { facts: [] }, followups = [], limit = 25 } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return { query: '', total: 0, results: [] };
  const results = [];
  const push = (type, id, title, subtitle, route) => {
    if (results.length < limit) results.push({ type, id, title, subtitle, route });
  };
  for (const j of jobs) {
    if (`${j.company} ${j.job_title} ${j.location} ${(j.required_skills ?? []).join(' ')}`.toLowerCase().includes(q)) {
      push('job', j.job_id, `${j.company} — ${j.job_title}`, j.location || j.source_id, `/jobs/${encodeURIComponent(j.job_id)}`);
    }
  }
  for (const a of applications) {
    if (`${a.company} ${a.job_title} ${a.state} ${a.ats_provider}`.toLowerCase().includes(q)) {
      push('application', a.application_id, `${a.company} — ${a.job_title}`, `Application • ${a.state}`, `/tracker`);
    }
  }
  for (const d of documents) {
    if (`${d.doc_id} ${d.kind} ${d.status} ${d.job_id ?? ''}`.toLowerCase().includes(q)) {
      push('document', d.doc_id, `${d.doc_id} (${d.kind})`, `Status: ${d.status}`, `/resume`);
    }
  }
  for (const f of kb?.facts ?? []) {
    if (`${f.category} ${f.field_key ?? ''} ${f.value ?? ''}`.toLowerCase().includes(q)) {
      push('fact', f.fact_id, `[${f.category}] ${String(f.value ?? '').slice(0, 70)}`, f.verification_status, `/profile`);
    }
  }
  for (const fu of followups) {
    if (`${fu.kind} ${fu.notes ?? ''} ${fu.draft_message ?? ''}`.toLowerCase().includes(q)) {
      push('followup', fu.followup_id, `Follow-up (${fu.due_date})`, `${fu.status} • ${fu.kind}`, `/interviews`);
    }
  }
  return { query: q, total: results.length, results };
}
