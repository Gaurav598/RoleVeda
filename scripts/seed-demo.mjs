#!/usr/bin/env node
// @ts-check
/**
 * scripts/seed-demo.mjs — Seeds a 100% synthetic demo dataset into data/
 * (or /app/data inside Docker). Never touches or reads real personal files.
 */

import { addFact, createEmptyKnowledgeBase, reviewFact, saveKnowledgeBase } from '../lib/candidate-kb.mjs';
import { normalizeJobRecord } from '../lib/job-schema.mjs';
import { saveJobsAndIndex } from '../lib/job-store.mjs';
import { evaluateSingleJob, loadProjectedCandidate } from '../lib/match-pipeline.mjs';
import { loadMatchingConfig } from '../lib/match-scoring.mjs';
import { createApplicationPack } from '../lib/resume-studio.mjs';
import { createOrUpdateApplication, scheduleFollowup, transitionAndSaveApplication, upsertAnswerBankRecords } from '../lib/application-store.mjs';
import { createAnswerRecord, updateAnswerRecord } from '../lib/answer-intelligence.mjs';
import { createDashboardServices } from '../lib/dashboard-services.mjs';

const kbDir = process.env.ROLEVEDA_KB_DIR || 'data/knowledge-base';
const jobsDir = process.env.ROLEVEDA_JOBS_DIR || 'data/jobs';
const docsDir = process.env.ROLEVEDA_DOCS_DIR || 'data/documents';
const appsDir = process.env.ROLEVEDA_APPS_DIR || 'data/applications';
const dashDir = process.env.ROLEVEDA_DASH_DIR || 'data/dashboard';

const kb = createEmptyKnowledgeBase();
const verifiedItems = [
  ['personal', 'full_name', 'Demo Candidate'],
  ['personal', 'email', 'demo.candidate@example.com'],
  ['personal', 'phone', '+91 90000 00000'],
  ['personal', 'city', 'Bengaluru'],
  ['personal', 'country', 'India'],
  ['personal', 'github', 'https://github.com/example-demo'],
  ['education', 'degree', 'B.Tech in Computer Science (2026)'],
  ['experience', 'intern_2025', 'Backend Engineering Intern at SampleSoft (2025): Built Node.js REST APIs and SQLite queues.'],
  ['project', 'task_engine', 'LocalTask: Built a fault-tolerant job scheduler using Node.js, SQLite, and REST APIs.'],
  ['project', 'shop_api', 'MiniStore API: Developed Express + PostgreSQL e-commerce API with JWT auth and tests.'],
  ['skill', 'node', 'Node.js'],
  ['skill', 'js', 'JavaScript'],
  ['skill', 'pg', 'PostgreSQL'],
  ['skill', 'sqlite', 'SQLite'],
  ['skill', 'rest', 'REST API'],
  ['skill', 'git', 'Git'],
];
for (const [category, field_key, value] of verifiedItems) {
  const added = addFact(kb, { category, field_key, value, source_document: 'synthetic-demo-cv.md', source_location: 'demo', supporting_excerpt: value, origin: 'user_manual' });
  reviewFact(kb, added.fact.fact_id, { status: 'verified' });
}
addFact(kb, { category: 'skill', field_key: 'docker', value: 'Docker', source_document: 'synthetic-demo-cv.md', source_location: 'demo', supporting_excerpt: 'Docker (demo)', origin: 'ai_extracted' });
addFact(kb, { category: 'skill', field_key: 'redis', value: 'Redis', source_document: 'synthetic-demo-cv.md', source_location: 'demo', supporting_excerpt: 'Redis (demo)', origin: 'ai_extracted' });
saveKnowledgeBase(kb, kbDir);

const now = new Date().toISOString();
const rawJobs = [
  { source_id: 'manual', source_job_id: 'demo-1', company: 'DemoCorp', job_title: 'Backend Engineering Intern', job_url: 'https://boards.greenhouse.io/democorp/jobs/101', application_url: 'https://boards.greenhouse.io/democorp/jobs/101', location: 'Bengaluru, India', country: 'India', work_mode: 'hybrid', employment_type: 'internship', description: 'Build scalable Node.js REST APIs, PostgreSQL schemas, and reliable background workers. Exposure to Docker and Kubernetes is a plus.', required_skills: ['Node.js', 'PostgreSQL', 'REST API'], preferred_skills: ['Docker', 'Kubernetes'], posted_at: now },
  { source_id: 'arbeitnow', source_job_id: 'demo-2', company: 'SampleStack', job_title: 'Junior Full Stack Developer', job_url: 'https://jobs.lever.co/samplestack/202', application_url: 'https://jobs.lever.co/samplestack/202', location: 'Remote, India', country: 'India', work_mode: 'remote', employment_type: 'full-time', description: 'Work across JavaScript, Node.js, React, and PostgreSQL. Must be fluent in German for client syncs.', required_skills: ['JavaScript', 'Node.js', 'React', 'PostgreSQL'], preferred_skills: ['TypeScript'], posted_at: now },
  { source_id: 'jobicy', source_job_id: 'demo-3', company: 'TestCloud Systems', job_title: 'Senior Principal Architect (8+ yrs)', job_url: 'https://jobs.ashbyhq.com/testcloud/303', application_url: 'https://jobs.ashbyhq.com/testcloud/303', location: 'Remote', country: 'India', work_mode: 'remote', employment_type: 'full-time', experience_min: 8, description: 'Requires 8+ years experience leading distributed Kubernetes, Go, and Terraform infrastructure.', required_skills: ['Kubernetes', 'Go', 'Terraform'], preferred_skills: ['AWS'], posted_at: now },
  { source_id: 'manual', source_job_id: 'demo-4', company: 'AlphaData Labs', job_title: 'Software Engineer — APIs', job_url: 'https://careers.example.com/jobs/404', application_url: 'https://careers.example.com/jobs/404', location: 'Pune, India', country: 'India', work_mode: 'onsite', employment_type: 'full-time', description: 'Maintain REST APIs in Node.js and SQLite/PostgreSQL services with automated unit tests.', required_skills: ['Node.js', 'SQLite', 'PostgreSQL', 'Git'], preferred_skills: ['Docker'], posted_at: now },
];
const normJobs = rawJobs.map((j) => normalizeJobRecord(j, { sourceId: j.source_id }));
saveJobsAndIndex(normJobs, { dataDir: jobsDir, updateArchive: false });

const cfg = loadMatchingConfig();
const candidate = loadProjectedCandidate(kbDir, cfg);
const evalMap = {};
for (const j of normJobs) {
  const res = await evaluateSingleJob({ job: j, candidate, config: cfg, jobsDataDir: jobsDir, useAi: false, persist: true });
  evalMap[j.job_id] = res.evaluation;
}

const pack = await createApplicationPack({ kb, job: normJobs[0], matchReport: evalMap[normJobs[0].job_id], docsDir, useAi: false, renderPdf: false });

const app1 = createOrUpdateApplication({
  application_id: 'app_demo_001',
  job_id: normJobs[0].job_id,
  company: normJobs[0].company,
  job_title: normJobs[0].job_title,
  application_url: normJobs[0].application_url,
  ats_provider: 'greenhouse',
  state: 'ready_for_review',
  preflight_outcome: 'ready',
  resume_package_id: pack.package_id,
  resume_doc_id: pack.resume.doc_id,
  cover_letter_doc_id: pack.cover.doc_id,
}, appsDir);

const ans1 = updateAnswerRecord(createAnswerRecord({
  category: 'why_this_role',
  originalQuestion: 'Why are you interested in this role?',
  text: 'I built Node.js REST APIs and SQLite job queues during my backend internship and want to apply those skills to DemoCorp backend services.',
  answerKind: 'ai_draft_subjective',
  evidenceFactIds: kb.facts.filter((f) => f.category === 'experience').map((f) => f.fact_id),
  profileVersion: candidate.profile_version,
}), { action: 'approve' });
const ans2 = createAnswerRecord({
  category: 'salary_expectations',
  originalQuestion: 'Expected Stipend / Salary',
  text: '',
  answerKind: 'requires_user_input',
  evidenceFactIds: [],
  profileVersion: candidate.profile_version,
});
upsertAnswerBankRecords([ans1, ans2], appsDir);
createOrUpdateApplication({ ...app1, answer_bank_refs: [ans1.answer_id, ans2.answer_id] }, appsDir);

const app2 = createOrUpdateApplication({
  application_id: 'app_demo_002',
  job_id: normJobs[3].job_id,
  company: normJobs[3].company,
  job_title: normJobs[3].job_title,
  application_url: normJobs[3].application_url,
  ats_provider: 'generic',
  state: 'ready_for_review',
  preflight_outcome: 'ready_with_warnings',
}, appsDir);
let s2 = transitionAndSaveApplication(app2.application_id, 'approved_for_prefill', { userApprovedPrefill: true }, appsDir);
s2 = transitionAndSaveApplication(s2.application_id, 'prefilled', {}, appsDir);
s2 = transitionAndSaveApplication(s2.application_id, 'awaiting_user_submission', {}, appsDir);
s2 = transitionAndSaveApplication(s2.application_id, 'submitted_user_confirmed', { userConfirmed: true, note: 'Synthetic demo submission' }, appsDir);
s2 = transitionAndSaveApplication(s2.application_id, 'interview', { note: 'Synthetic demo interview invite' }, appsDir);
scheduleFollowup({ applicationId: s2.application_id, daysAfter: 3, company: normJobs[3].company, jobTitle: normJobs[3].job_title }, appsDir);

const svc = createDashboardServices({ kbDir, jobsDir, docsDir, appsDir, dashboardDir: dashDir });
svc.createInterview({
  application_id: s2.application_id,
  company: normJobs[3].company,
  role: normJobs[3].job_title,
  round: 'Backend Technical Round',
  scheduled_at: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
  duration_minutes: 60,
  meeting_url: 'https://meet.example.com/demo-interview',
  prep_notes: 'Review LocalTask SQLite queue architecture and REST API error handling.',
});

console.log(JSON.stringify({ seeded: true, kb_facts: kb.facts.length, jobs: normJobs.length, evals: Object.keys(evalMap).length, resume_pack: pack.package_id, applications: 2, interviews: 1 }));
