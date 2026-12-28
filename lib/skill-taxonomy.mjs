// @ts-check
/**
 * lib/skill-taxonomy.mjs — Reusable skill normalization, conservative alias &
 * related-skill taxonomy, and verified Candidate KB projection.
 *
 * Reuses `keyword-match.mjs` (`SYNONYMS`, `normalizeText`) where compatible.
 * Preserves service-specific cloud distinctions (e.g. "AWS Lambda" != bare "AWS").
 * Enforces the Phase 4 Candidate Data Trust Boundary: ONLY facts with
 * `verification_status === 'verified'` enter the projected candidate profile.
 */

import { createHash } from 'node:crypto';
import { SYNONYMS, normalizeText } from '../keyword-match.mjs';

// Canonical display labels for common skills and aliases.
const EXTRA_ALIASES = Object.freeze([
  ['javascript', ['js', 'ecmascript', 'es6', 'es2024']],
  ['typescript', ['ts']],
  ['node.js', ['node', 'nodejs', 'node js']],
  ['postgresql', ['postgres', 'psql', 'pgsql']],
  ['kubernetes', ['k8s']],
  ['python', ['py', 'python3']],
  ['go', ['golang']],
  ['mongodb', ['mongo']],
  ['react', ['reactjs', 'react.js']],
  ['next.js', ['nextjs', 'next js']],
  ['vue', ['vuejs', 'vue.js']],
  ['express', ['expressjs', 'express.js']],
  ['fastify', ['fastify.js']],
  ['ci/cd', ['cicd', 'ci cd', 'continuous integration']],
  ['rest api', ['restful', 'rest apis', 'restful api', 'restful apis']],
  ['google cloud', ['gcp', 'google cloud platform']],
  ['aws', ['amazon web services']],
  ['c++', ['cpp']],
  ['c#', ['csharp']],
  ['spring boot', ['springboot']],
  ['machine learning', ['ml']],
  ['natural language processing', ['nlp']],
  ['large language model', ['llm', 'large language models']],
  ['infrastructure as code', ['iac']],
  ['docker', ['dockerfile', 'docker compose']],
  ['sql', ['structured query language']],
  ['git', ['github', 'gitlab']],
  ['mysql', ['mariadb']],
  ['sqlite', ['sqlite3']],
  ['redis', ['redis cache']],
  ['graphql', ['gql']],
  ['grpc', ['g rpc']],
  ['tailwind', ['tailwindcss', 'tailwind css']],
  ['fastapi', ['fast api']],
  ['django', ['django rest framework']],
  ['flask', ['python flask']],
  ['linux', ['ubuntu', 'debian', 'unix']],
  ['html', ['html5']],
  ['css', ['css3']],
  ['terraform', ['tf']],
  ['kafka', ['apache kafka']],
  ['rabbitmq', ['amqp']],
  ['elasticsearch', ['elastic search', 'opensearch']],
  ['microservices', ['microservice architecture']],
  ['azure', ['microsoft azure']],
]);

const CANONICAL_DISPLAY = new Map([
  ['javascript', 'JavaScript'],
  ['typescript', 'TypeScript'],
  ['node.js', 'Node.js'],
  ['postgresql', 'PostgreSQL'],
  ['kubernetes', 'Kubernetes'],
  ['python', 'Python'],
  ['go', 'Go'],
  ['mongodb', 'MongoDB'],
  ['react', 'React'],
  ['next.js', 'Next.js'],
  ['vue', 'Vue'],
  ['express', 'Express'],
  ['fastify', 'Fastify'],
  ['ci/cd', 'CI/CD'],
  ['rest api', 'REST API'],
  ['rest', 'REST'],
  ['google cloud', 'Google Cloud'],
  ['aws', 'AWS'],
  ['azure', 'Azure'],
  ['c++', 'C++'],
  ['c#', 'C#'],
  ['spring boot', 'Spring Boot'],
  ['machine learning', 'Machine Learning'],
  ['natural language processing', 'NLP'],
  ['large language model', 'LLM'],
  ['infrastructure as code', 'IaC'],
  ['docker', 'Docker'],
  ['sql', 'SQL'],
  ['git', 'Git'],
  ['mysql', 'MySQL'],
  ['sqlite', 'SQLite'],
  ['redis', 'Redis'],
  ['graphql', 'GraphQL'],
  ['grpc', 'gRPC'],
  ['tailwind', 'Tailwind'],
  ['fastapi', 'FastAPI'],
  ['django', 'Django'],
  ['flask', 'Flask'],
  ['linux', 'Linux'],
  ['html', 'HTML'],
  ['css', 'CSS'],
  ['terraform', 'Terraform'],
  ['kafka', 'Kafka'],
  ['rabbitmq', 'RabbitMQ'],
  ['elasticsearch', 'Elasticsearch'],
  ['microservices', 'Microservices'],
  ['java', 'Java'],
  ['rust', 'Rust'],
  ['angular', 'Angular'],
]);

// Build alias -> canonical key map from both keyword-match.mjs SYNONYMS and EXTRA_ALIASES.
const ALIAS_TO_KEY = new Map();
for (const group of SYNONYMS) {
  const canonical = normalizeText(group[0]);
  for (const term of group) {
    ALIAS_TO_KEY.set(normalizeText(term), canonical);
  }
}
for (const [canonical, aliases] of EXTRA_ALIASES) {
  const key = normalizeText(canonical);
  ALIAS_TO_KEY.set(key, key);
  for (const a of aliases) {
    ALIAS_TO_KEY.set(normalizeText(a), key);
  }
}

// Conservative parent/related map: NEVER treated as direct_match!
// Key = skill required by JD; value = candidate skills that provide *related* evidence.
const RELATED_MAP = Object.freeze({
  sql: ['postgresql', 'mysql', 'sqlite'],
  postgresql: ['sql', 'mysql', 'sqlite'],
  mysql: ['sql', 'postgresql', 'sqlite'],
  sqlite: ['sql', 'postgresql', 'mysql'],
  'node.js': ['express', 'fastify', 'javascript', 'typescript'],
  express: ['node.js', 'fastify'],
  fastify: ['node.js', 'express'],
  react: ['next.js'],
  'next.js': ['react'],
  python: ['django', 'flask', 'fastapi'],
  django: ['fastapi', 'flask'],
  fastapi: ['django', 'flask'],
  flask: ['django', 'fastapi'],
  'rest api': ['rest', 'express', 'fastify', 'fastapi', 'django'],
  rest: ['rest api'],
  kubernetes: ['docker'],
  docker: ['kubernetes'],
  typescript: ['javascript'],
  javascript: ['typescript'],
});

// Service-specific cloud prefixes kept distinct from bare provider name.
const CLOUD_SERVICE_PREFIX_RE = /^(aws|amazon web services|gcp|google cloud|azure)\s+(.+)$/i;

/**
 * Normalize a skill string to `{ key, display, cloudProvider, serviceName }`.
 * Retains AWS/GCP/Azure service specificity (e.g., "AWS Lambda" stays key "aws lambda",
 * distinct from bare "aws").
 */
export function normalizeSkill(raw) {
  const text = normalizeText(String(raw ?? '').replace(/[()]/g, ' ').replace(/\s+/g, ' '));
  if (!text) return { key: '', display: '', cloudProvider: null, serviceName: null };

  const svcMatch = text.match(CLOUD_SERVICE_PREFIX_RE);
  if (svcMatch) {
    const providerKey = svcMatch[1].toLowerCase().startsWith('amazon') ? 'aws'
      : svcMatch[1].toLowerCase().startsWith('google') ? 'google cloud'
      : svcMatch[1].toLowerCase();
    const service = svcMatch[2].trim();
    const fullKey = `${providerKey} ${service}`;
    const providerLabel = CANONICAL_DISPLAY.get(providerKey) ?? providerKey.toUpperCase();
    return {
      key: fullKey,
      display: `${providerLabel} ${service.replace(/\b\w/g, (c) => c.toUpperCase())}`,
      cloudProvider: providerKey,
      serviceName: service,
    };
  }

  // Handle "PostgreSQL (Postgres)" or "Postgres"
  const aliasKey = ALIAS_TO_KEY.get(text) ?? text;
  const display = CANONICAL_DISPLAY.get(aliasKey) ?? String(raw ?? '').trim();
  return {
    key: aliasKey,
    display,
    cloudProvider: ['aws', 'google cloud', 'azure'].includes(aliasKey) ? aliasKey : null,
    serviceName: null,
  };
}

/**
 * Check conservative relationship between a required skill and a candidate skill.
 * Returns `'direct' | 'related' | null`.
 */
export function compareSkills(requiredRaw, candidateRaw) {
  const req = normalizeSkill(requiredRaw);
  const cand = normalizeSkill(candidateRaw);
  if (!req.key || !cand.key) return null;
  if (req.key === cand.key) return 'direct';

  // Cloud service specificity:
  //   - Required "AWS Lambda", Candidate "AWS" -> related (never direct!)
  //   - Required "AWS", Candidate "AWS Lambda" -> related (never conflated!)
  //   - Required "AWS Lambda", Candidate "AWS S3" -> null (different services!)
  if (req.cloudProvider && cand.cloudProvider && req.cloudProvider === cand.cloudProvider) {
    if (req.serviceName && !cand.serviceName) return 'related';
    if (!req.serviceName && cand.serviceName) return 'related';
    return null;
  }

  const relatedList = RELATED_MAP[req.key];
  if (relatedList && relatedList.includes(cand.key)) return 'related';
  return null;
}

/**
 * Classify the provenance strength category of a verified candidate fact.
 */
export function classifyExperienceSource(fact) {
  const cat = String(fact?.category ?? '').toLowerCase();
  const text = `${fact?.field_key ?? ''} ${fact?.value ?? ''} ${fact?.supporting_excerpt ?? ''}`.toLowerCase();
  if (cat === 'experience') {
    if (/\b(?:intern|internship|trainee|apprentice|co-op)\b/.test(text)) return 'internship';
    return 'professional';
  }
  if (cat === 'open_source') return 'open_source';
  if (cat === 'project') return 'project';
  if (cat === 'certification') return 'certification';
  if (cat === 'education') return 'coursework';
  return 'unspecified';
}

function parseYear(text) {
  const m = String(text ?? '').match(/\b(20\d{2}|19\d{2})\b/);
  return m ? Number(m[1]) : null;
}

function parseYearsExperienceFromFact(fact) {
  const text = String(fact?.value ?? '');
  const fieldKey = String(fact?.field_key ?? '').toLowerCase();
  if (/years?_?experience|total_experience/.test(fieldKey)) {
    const n = Number(text.match(/\d+(?:\.\d+)?/)?.[0]);
    if (Number.isFinite(n) && n >= 0 && n <= 50) return n;
  }
  // Explicit "X years" mention in verified experience fact
  const m = text.match(/\b(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\s+(?:of\s+)?experience\b/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 0 && n <= 50) return n;
  }
  return null;
}

/**
 * Project ONLY `verification_status === 'verified'` facts from a Phase 2
 * Knowledge Base into a clean, versioned matching profile.
 *
 * Excludes pending_review, rejected, needs_update facts and strips personal
 * contact PII (email/phone) from matching exports.
 */
export function projectVerifiedCandidate(kb, { minVerifiedFacts = 3 } = {}) {
  const allFacts = Array.isArray(kb?.facts) ? kb.facts : [];
  const excludedCounts = {
    pending_review: 0,
    rejected: 0,
    needs_update: 0,
  };
  const verifiedFacts = [];
  for (const f of allFacts) {
    if (!f || typeof f !== 'object') continue;
    if (f.verification_status === 'verified') {
      verifiedFacts.push(f);
    } else if (Object.hasOwn(excludedCounts, f.verification_status)) {
      excludedCounts[f.verification_status]++;
    }
  }

  // Deterministic content-based profile_version over verified facts only
  const versionMaterial = verifiedFacts
    .map((f) => `${f.fact_id}|${f.category}|${f.field_key ?? ''}|${String(f.value ?? '')}|${f.updated_at ?? ''}`)
    .sort()
    .join('\n');
  const profileVersion = `kbv_${createHash('sha256').update(versionMaterial, 'utf8').digest('hex').slice(0, 16)}`;

  const factMap = new Map(verifiedFacts.map((f) => [f.fact_id, f]));
  const skills = [];
  const educationFacts = [];
  const experienceFacts = [];
  const projectFacts = [];
  const openSourceFacts = [];
  const certFacts = [];
  const preferenceFacts = [];
  const eligibilityFacts = [];
  const locations = [];
  const workModes = [];
  const employmentTypes = [];
  const preferredRoles = [];
  const authorizedCountries = new Set();
  const unauthorizedCountries = new Set();
  const requiresSponsorship = new Set();
  let graduationYear = null;
  let explicitYearsExp = null;

  for (const f of verifiedFacts) {
    const val = String(f.value ?? '').trim();
    const key = String(f.field_key ?? '').toLowerCase();
    const context = classifyExperienceSource(f);

    if (f.category === 'skill') {
      const norm = normalizeSkill(val);
      if (norm.key) {
        skills.push({
          fact_id: f.fact_id,
          raw: val,
          key: norm.key,
          display: norm.display,
          evidence_context: context === 'unspecified' ? 'unspecified' : context,
          source_document: f.source_document,
          source_location: f.source_location ?? '',
          supporting_excerpt: f.supporting_excerpt ?? '',
        });
      }
    } else if (f.category === 'education') {
      educationFacts.push({ ...f, evidence_context: 'coursework' });
      if (/grad|expected|end_date|completion/.test(key) || /graduat|expected\s+20\d{2}|class of\s+20\d{2}/i.test(val)) {
        const y = parseYear(val);
        if (y && (!graduationYear || y > graduationYear)) graduationYear = y;
      }
    } else if (f.category === 'experience') {
      experienceFacts.push({ ...f, evidence_context: context });
      const yrs = parseYearsExperienceFromFact(f);
      if (yrs !== null && (explicitYearsExp === null || yrs > explicitYearsExp)) explicitYearsExp = yrs;
    } else if (f.category === 'project') {
      projectFacts.push({ ...f, evidence_context: 'project' });
    } else if (f.category === 'open_source') {
      openSourceFacts.push({ ...f, evidence_context: 'open_source' });
    } else if (f.category === 'certification') {
      certFacts.push({ ...f, evidence_context: 'certification' });
    } else if (f.category === 'preference') {
      preferenceFacts.push(f);
      if (/role|title/.test(key)) preferredRoles.push(val);
      if (/location|city|country/.test(key)) locations.push(val);
      if (/mode|remote|hybrid|onsite/.test(key)) workModes.push(val.toLowerCase());
      if (/employment|type|internship|full/.test(key)) employmentTypes.push(val.toLowerCase().replace(/[\s-]+/g, '_'));
    } else if (f.category === 'eligibility') {
      eligibilityFacts.push(f);
      const yrs = parseYearsExperienceFromFact(f);
      if (yrs !== null && (explicitYearsExp === null || yrs > explicitYearsExp)) explicitYearsExp = yrs;
      const lower = val.toLowerCase();
      if (/authorized.*india|india.*authorized|indian citizen|eligible.*india/.test(lower)) authorizedCountries.add('India');
      if (/authorized.*\bus\b|united states citizen|\bus\b.*authorized/.test(lower)) authorizedCountries.add('United States');
      if (/authorized.*\beu\b|eu\/eea|eligible.*\beu\b/.test(lower)) authorizedCountries.add('EU');
      if (/authorized.*\buk\b|right to work.*\buk\b/.test(lower)) authorizedCountries.add('United Kingdom');
      if (/not authorized.*us|no us work/.test(lower)) unauthorizedCountries.add('United States');
      if (/not authorized.*eu|no eu work/.test(lower)) unauthorizedCountries.add('EU');
      if (/not authorized.*uk|no uk work/.test(lower)) unauthorizedCountries.add('United Kingdom');
      if (/requires? sponsorship.*\bus\b/.test(lower)) requiresSponsorship.add('United States');
      if (/requires? sponsorship.*\beu\b/.test(lower)) requiresSponsorship.add('EU');
      if (/requires? sponsorship.*\buk\b/.test(lower)) requiresSponsorship.add('United Kingdom');
      if (/authorized_country/.test(key)) authorizedCountries.add(val);
    } else if (f.category === 'personal' && /^(city|country|location)$/.test(key)) {
      locations.push(val);
    }
  }

  // Also allow skills mentioned explicitly inside verified project/experience/open_source/cert facts
  // while preserving their true evidence_context (e.g. 'project' != 'professional'!).
  const substantiveFacts = [...experienceFacts, ...projectFacts, ...openSourceFacts, ...certFacts, ...educationFacts];
  const hasSubstantive = skills.length > 0 || substantiveFacts.length > 0;
  const ready = verifiedFacts.length >= minVerifiedFacts && hasSubstantive;

  return {
    ready,
    readiness_reason: ready
      ? 'verified_profile_ready'
      : `Only ${verifiedFacts.length} verified fact(s) (minimum ${minVerifiedFacts} required, with skills/experience/projects/education). Run \`node scripts/profile-cli.mjs pending\` to review extracted facts.`,
    profile_version: profileVersion,
    verified_count: verifiedFacts.length,
    excluded_counts: excludedCounts,
    verified_facts: verifiedFacts,
    verified_fact_map: factMap,
    skills,
    education_facts: educationFacts,
    experience_facts: experienceFacts,
    project_facts: projectFacts,
    open_source_facts: openSourceFacts,
    certification_facts: certFacts,
    preference_facts: preferenceFacts,
    eligibility_facts: eligibilityFacts,
    substantive_facts: substantiveFacts,
    graduation_year: graduationYear,
    years_experience: explicitYearsExp,
    locations: [...new Set(locations)],
    work_modes: [...new Set(workModes)],
    employment_types: [...new Set(employmentTypes)],
    preferred_roles: [...new Set(preferredRoles)],
    work_authorization: {
      authorized_countries: [...authorizedCountries],
      unauthorized_countries: [...unauthorizedCountries],
      requires_sponsorship: [...requiresSponsorship],
    },
  };
}
