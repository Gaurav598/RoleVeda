# Career Agent — Job Matching & Ranking Engine

**Status:** Phase 4 Complete  
**CLI:** `scripts/match-cli.mjs`  
**Config:** `config/matching.json`  
**Modules:** `lib/skill-taxonomy.mjs`, `lib/eligibility-engine.mjs`, `lib/match-scoring.mjs`, `lib/semantic-matcher.mjs`, `lib/match-store.mjs`, `lib/match-pipeline.mjs`

---

## 1. Architecture Flow

```
Candidate KB (data/knowledge-base/profile.json)
  → Verified Fact Projection (ONLY verification_status === 'verified'; zero pending/rejected)
  → Readiness Validation (insufficient_profile_data if < min_verified_facts)
  → Job Record Selection (data/jobs/normalized/jobs.json)
  → Hard Eligibility Engine (deterministic: passed / failed / unverified; veto locked)
  → Skill Normalization & Matching (direct / related / partial / no_evidence / unverified)
  → Optional Advisory Embedding Retrieval (nomic-embed-text:latest, <=4,500 chars)
  → Optional Local AI Semantic Analysis (ornith-1.5:9b, 8K ctx, JSON schema + evidence check)
  → Deterministic Weighted Score (6 dimensions summing to 100) + Coverage + Confidence
  → Atomic Evaluation Store + Append-Only History + PII-free JSON/MD Reports
  → Ranking (not_eligible strictly excluded from normal recommendations)
```

---

## 2. Exact CLI Commands

```powershell
# 1. Check candidate readiness (verified facts only)
node scripts/match-cli.mjs profile-check

# 2. Evaluate a single job (deterministic only — zero GPU)
node scripts/match-cli.mjs <job_id>

# 3. Evaluate a single job with local Ornith 9B semantic analysis (auto-unloads afterward)
node scripts/match-cli.mjs <job_id> --with-ai
node scripts/match-cli.mjs <job_id> --with-ai --think   # complex ambiguity reasoning

# 4. Optional advisory embedding retrieval (nomic-embed-text:latest)
node scripts/match-cli.mjs <job_id> --with-embeddings --with-ai

# 5. Evaluate all active jobs (reuses valid cached results; sequential AI queue)
node scripts/match-cli.mjs --all
node scripts/match-cli.mjs --all --with-ai

# 6. List evaluations needing human review
node scripts/match-cli.mjs --pending-review

# 7. Explain, inspect skill gaps, force re-evaluation, rank, export, stats
node scripts/match-cli.mjs explain <job_id>
node scripts/match-cli.mjs skill-gaps <job_id>
node scripts/match-cli.mjs reevaluate <job_id> --with-ai
node scripts/match-cli.mjs rank
node scripts/match-cli.mjs rank --include-ineligible --format json
node scripts/match-cli.mjs export --format csv --out data/jobs/matches/rankings.csv
node scripts/match-cli.mjs stats
```

---

## 3. Candidate Data Trust Boundary
- Only facts with `verification_status === 'verified'` enter `projectVerifiedCandidate()`.
- `pending_review`, `rejected`, and `needs_update` facts are strictly excluded and counted in `excluded_counts`.
- Personal contact details (email, phone) are stripped from match reports and exports.
- When the profile is empty or below `min_verified_facts`, evaluations return `insufficient_profile_data` with `match_score: null` and prompt the user to run `node scripts/profile-cli.mjs pending`.

---

## 4. Caching & Invalidation
A cached evaluation is reused only when **all** of the following match:
- `job_content_hash`
- `profile_version` (SHA-256 over sorted verified facts)
- `scoring_version` (`config/matching.json`)
- `prompt_schema_version` (`config/matching.json`)
- `useAi` / `ai_model` (if AI analysis is requested)

Every new or re-evaluated run appends a reproducible record to `data/jobs/matches/history.jsonl` with `reevaluation_reason`.
