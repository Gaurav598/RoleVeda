// @ts-check
/**
 * lib/job-dedup.mjs — Multi-signal job deduplication, cross-provider merging,
 * repost detection, and uncertain-match review queue.
 */

import { foldForKey, sha256Hex } from './job-schema.mjs';

const REPOST_GAP_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const MIN_DESC_FOR_HASH_MATCH = 120;
const UNCERTAIN_TITLE_SIMILARITY = 0.65;

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'in', 'at', 'of', 'a', 'an', 'to', 'role', 'job']);

function tokensOf(text) {
  return new Set(
    foldForKey(text)
      .split(' ')
      .filter((t) => t.length > 1 && !STOP_WORDS.has(t)),
  );
}

function jaccardSimilarity(a, b) {
  const sa = tokensOf(a);
  const sb = tokensOf(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) {
    if (sb.has(t)) inter++;
  }
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function locationsCompatible(locA, locB) {
  const a = foldForKey(locA);
  const b = foldForKey(locB);
  if (!a || !b) return true;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  return jaccardSimilarity(a, b) >= 0.5;
}

function mergeProvenance(existing, incoming) {
  const list = Array.isArray(existing) ? [...existing] : [];
  for (const p of Array.isArray(incoming) ? incoming : []) {
    const key = `${p.source_id}|${p.source_job_id ?? ''}|${p.source_url ?? ''}`;
    if (!list.some((x) => `${x.source_id}|${x.source_job_id ?? ''}|${x.source_url ?? ''}` === key)) {
      list.push(p);
    }
  }
  return list;
}

function mergeUnique(a, b) {
  const seen = new Set();
  const out = [];
  for (const item of [...(a ?? []), ...(b ?? [])]) {
    const k = String(item).toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/**
 * Determine whether incoming posting is an exact duplicate, a repost, an
 * uncertain match, or a distinct opening relative to an existing record.
 */
export function classifyPair(existing, incoming) {
  // 1. Exact same source + source_job_id
  if (
    existing.source_id === incoming.source_id
    && existing.source_job_id
    && incoming.source_job_id
    && existing.source_job_id === incoming.source_job_id
  ) {
    return { kind: 'exact', signal: 'source_job_id' };
  }

  // 2. Exact canonical URL
  if (existing.canonical_url && incoming.canonical_url && existing.canonical_url === incoming.canonical_url) {
    return { kind: 'exact', signal: 'canonical_url' };
  }

  const sameCompany = foldForKey(existing.company) !== ''
    && foldForKey(existing.company) !== 'unknown'
    && foldForKey(existing.company) === foldForKey(incoming.company);
  const sameTitle = foldForKey(existing.job_title) === foldForKey(incoming.job_title);
  const sameLocation = foldForKey(existing.location) === foldForKey(incoming.location);

  // Never collapse two different explicit requisition IDs from the same source!
  const conflictingSameSourceIds = existing.source_id === incoming.source_id
    && existing.source_job_id
    && incoming.source_job_id
    && existing.source_job_id !== incoming.source_job_id;

  // 3. Repost check: same company + title + location, materially newer posting date
  // or prior listing was already expired/closed.
  if (sameCompany && sameTitle && sameLocation) {
    const prevPosted = Date.parse(existing.posted_at ?? '');
    const nextPosted = Date.parse(incoming.posted_at ?? '');
    const prevSeen = Date.parse(existing.last_seen_at ?? existing.first_seen_at ?? '');
    const isMateriallyNewer = Number.isFinite(nextPosted) && (
      (Number.isFinite(prevPosted) && nextPosted - prevPosted >= REPOST_GAP_MS)
      || (Number.isFinite(prevSeen) && ['expired', 'closed'].includes(existing.posting_status) && nextPosted > prevSeen)
    );
    if (isMateriallyNewer || (conflictingSameSourceIds && ['expired', 'closed'].includes(existing.posting_status))) {
      return { kind: 'repost', signal: isMateriallyNewer ? 'newer_posted_at' : 'reopened_after_close' };
    }
    if (conflictingSameSourceIds) {
      return { kind: 'uncertain', signal: 'same_company_title_location_diff_req_id', score: 0.9 };
    }
    // Cross-source exact composite match
    if (existing.source_id !== incoming.source_id) {
      return { kind: 'exact', signal: 'cross_source_company_title_location' };
    }
    // Same source, no conflicting IDs, identical tuple + matching description hash
    if (existing.content_hash === incoming.content_hash) {
      return { kind: 'exact', signal: 'content_hash' };
    }
    return { kind: 'uncertain', signal: 'same_company_title_location_diff_body', score: 0.85 };
  }

  // 4. Content hash match (cross-source only when description is substantial)
  if (
    !conflictingSameSourceIds
    && existing.content_hash
    && incoming.content_hash
    && existing.content_hash === incoming.content_hash
    && (existing.description?.length ?? 0) >= MIN_DESC_FOR_HASH_MATCH
    && (incoming.description?.length ?? 0) >= MIN_DESC_FOR_HASH_MATCH
    && sameCompany
    && locationsCompatible(existing.location, incoming.location)
  ) {
    return { kind: 'exact', signal: 'content_hash' };
  }

  // 5. Uncertain near-duplicate candidate (same company, similar title, compatible location)
  if (sameCompany && locationsCompatible(existing.location, incoming.location) && !conflictingSameSourceIds) {
    const sim = jaccardSimilarity(existing.job_title, incoming.job_title);
    if (sim >= UNCERTAIN_TITLE_SIMILARITY && existing.job_id !== incoming.job_id) {
      return { kind: 'uncertain', signal: 'similar_title_same_company', score: Number(sim.toFixed(3)) };
    }
  }

  return { kind: 'distinct', signal: null };
}

/**
 * Merge incoming posting fields into an existing canonical record without
 * overwriting populated fields with null/empty values.
 */
export function mergeJobRecords(existing, incoming, { isRepost = false } = {}) {
  const pick = (a, b) => (a !== null && a !== undefined && a !== '' ? a : (b ?? null));
  const merged = {
    ...existing,
    company: existing.company && existing.company !== 'Unknown' ? existing.company : incoming.company,
    job_title: existing.job_title && existing.job_title !== 'Untitled Role' ? existing.job_title : incoming.job_title,
    location: pick(existing.location, incoming.location),
    country: pick(existing.country, incoming.country),
    work_mode: pick(existing.work_mode, incoming.work_mode),
    employment_type: pick(existing.employment_type, incoming.employment_type),
    seniority: pick(existing.seniority, incoming.seniority),
    experience_min: pick(existing.experience_min, incoming.experience_min),
    experience_max: pick(existing.experience_max, incoming.experience_max),
    salary_min: pick(existing.salary_min, incoming.salary_min),
    salary_max: pick(existing.salary_max, incoming.salary_max),
    salary_currency: pick(existing.salary_currency, incoming.salary_currency),
    description: (existing.description?.length ?? 0) >= (incoming.description?.length ?? 0)
      ? existing.description
      : incoming.description,
    required_skills: mergeUnique(existing.required_skills, incoming.required_skills),
    preferred_skills: mergeUnique(existing.preferred_skills, incoming.preferred_skills),
    education_requirements: pick(existing.education_requirements, incoming.education_requirements),
    work_authorization: pick(existing.work_authorization, incoming.work_authorization),
    application_url: pick(existing.application_url, incoming.application_url),
    posted_at: isRepost ? pick(incoming.posted_at, existing.posted_at) : pick(existing.posted_at, incoming.posted_at),
    last_seen_at: incoming.last_seen_at > existing.last_seen_at ? incoming.last_seen_at : existing.last_seen_at,
    last_checked_at: incoming.last_checked_at > existing.last_checked_at ? incoming.last_checked_at : existing.last_checked_at,
    source_provenance: mergeProvenance(existing.source_provenance, incoming.source_provenance),
    merged_sources: mergeUnique(existing.merged_sources ?? [existing.source_id], incoming.merged_sources ?? [incoming.source_id]),
    validation_warnings: mergeUnique(existing.validation_warnings, incoming.validation_warnings),
    consecutive_failures: 0,
  };
  if (isRepost) {
    merged.posting_status = 'refreshed';
    merged.repost_of = existing.job_id;
  } else if (existing.posting_status === 'new') {
    merged.posting_status = 'active';
  }
  return merged;
}

/**
 * Ingest a batch of normalized jobs into existing job records + uncertain match queue.
 */
export function deduplicateBatch(existingJobs, incomingJobs, existingUncertain = []) {
  const records = existingJobs.map((j) => ({ ...j }));
  const uncertain = existingUncertain.map((u) => ({ ...u }));
  const uncertainKeys = new Set(uncertain.map((u) => u.pair_id));

  let added = 0;
  let merged = 0;
  let reposted = 0;
  let flaggedUncertain = 0;
  const separatedPairs = new Set(
    uncertain.filter((u) => u.resolution === 'separate').map((u) => u.pair_id),
  );

  for (const incoming of incomingJobs) {
    let matchedExact = null;
    let matchedRepost = null;
    const candidates = [];

    for (let i = 0; i < records.length; i++) {
      const existing = records[i];
      if (existing.posting_status === 'duplicate') continue;
      const cls = classifyPair(existing, incoming);
      if (cls.kind === 'exact') {
        matchedExact = { index: i, signal: cls.signal };
        break;
      }
      if (cls.kind === 'repost') {
        matchedRepost = { index: i, signal: cls.signal };
      } else if (cls.kind === 'uncertain') {
        candidates.push({ existing, signal: cls.signal, score: cls.score });
      }
    }

    if (matchedExact) {
      records[matchedExact.index] = mergeJobRecords(records[matchedExact.index], incoming, { isRepost: false });
      merged++;
      continue;
    }

    if (matchedRepost) {
      const prev = records[matchedRepost.index];
      const repostRecord = {
        ...incoming,
        job_id: incoming.job_id === prev.job_id
          ? `job_${sha256Hex(`${prev.job_id}|repost|${incoming.posted_at ?? incoming.first_seen_at}`).slice(0, 16)}`
          : incoming.job_id,
        posting_status: 'refreshed',
        repost_of: prev.job_id,
        source_provenance: mergeProvenance([], incoming.source_provenance),
        merged_sources: mergeUnique([incoming.source_id], []),
      };
      records.push(repostRecord);
      reposted++;
      continue;
    }

    records.push({ ...incoming, posting_status: incoming.posting_status || 'new' });
    added++;

    for (const cand of candidates) {
      const ids = [cand.existing.job_id, incoming.job_id].sort();
      const pairId = `dup_${sha256Hex(ids.join('|')).slice(0, 12)}`;
      if (uncertainKeys.has(pairId) || separatedPairs.has(pairId)) continue;
      uncertainKeys.add(pairId);
      uncertain.push({
        pair_id: pairId,
        job_id_a: cand.existing.job_id,
        job_id_b: incoming.job_id,
        company: cand.existing.company,
        title_a: cand.existing.job_title,
        title_b: incoming.job_title,
        signal: cand.signal,
        score: cand.score ?? null,
        resolution: 'pending',
        detected_at: incoming.first_seen_at,
      });
      flaggedUncertain++;
    }
  }

  return {
    records,
    uncertain,
    stats: { added, merged, reposted, flagged_uncertain: flaggedUncertain },
  };
}

/**
 * Scan the existing records list in place to find any unrecorded uncertain/exact duplicates.
 */
export function analyzeExistingDuplicates(jobs, existingUncertain = []) {
  const uncertain = [...existingUncertain];
  const seenPairs = new Set(uncertain.map((u) => u.pair_id));
  const found = [];

  for (let i = 0; i < jobs.length; i++) {
    for (let j = i + 1; j < jobs.length; j++) {
      const a = jobs[i];
      const b = jobs[j];
      if (a.posting_status === 'duplicate' || b.posting_status === 'duplicate') continue;
      const cls = classifyPair(a, b);
      if (cls.kind === 'exact' || cls.kind === 'uncertain') {
        const ids = [a.job_id, b.job_id].sort();
        const pairId = `dup_${sha256Hex(ids.join('|')).slice(0, 12)}`;
        if (seenPairs.has(pairId)) continue;
        seenPairs.add(pairId);
        const entry = {
          pair_id: pairId,
          job_id_a: a.job_id,
          job_id_b: b.job_id,
          company: a.company,
          title_a: a.job_title,
          title_b: b.job_title,
          signal: cls.signal,
          score: cls.score ?? (cls.kind === 'exact' ? 1 : null),
          kind: cls.kind,
          resolution: 'pending',
          detected_at: new Date().toISOString(),
        };
        uncertain.push(entry);
        found.push(entry);
      }
    }
  }
  return { uncertain, newlyFound: found };
}

/**
 * Apply human resolution (`merge` or `separate`) to an uncertain duplicate pair.
 */
export function resolveDuplicatePair(jobs, uncertain, pairId, action) {
  const pair = uncertain.find((u) => u.pair_id === pairId);
  if (!pair) throw new Error(`Duplicate pair not found: ${pairId}`);
  if (action !== 'merge' && action !== 'separate') {
    throw new Error(`Invalid duplicate resolution action: ${action} (expected merge|separate)`);
  }
  const nextJobs = jobs.map((j) => ({ ...j }));
  const nextUncertain = uncertain.map((u) => (u.pair_id === pairId ? { ...u, resolution: action, resolved_at: new Date().toISOString() } : { ...u }));

  if (action === 'merge') {
    const idxA = nextJobs.findIndex((j) => j.job_id === pair.job_id_a);
    const idxB = nextJobs.findIndex((j) => j.job_id === pair.job_id_b);
    if (idxA === -1 || idxB === -1) {
      throw new Error(`Cannot merge ${pairId}: one or both job IDs no longer exist`);
    }
    nextJobs[idxA] = mergeJobRecords(nextJobs[idxA], nextJobs[idxB], { isRepost: false });
    nextJobs[idxB] = { ...nextJobs[idxB], posting_status: 'duplicate', duplicate_of: nextJobs[idxA].job_id };
  }
  return { jobs: nextJobs, uncertain: nextUncertain, resolved: nextUncertain.find((u) => u.pair_id === pairId) };
}
