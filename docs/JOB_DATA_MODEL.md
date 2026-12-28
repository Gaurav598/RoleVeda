# Career Agent — Job Data Model (Schema v1)

**Implementation:** `lib/job-schema.mjs`, `lib/job-dedup.mjs`, `lib/job-store.mjs`

---

## 1. Normalized Job Record Fields

| Field | Type | Notes |
|---|---|---|
| `schema_version` | `number` | `1` |
| `job_id` | `string` | Deterministic `job_<16-hex>` SHA-256 of `(source_id, source_job_id)` / `canonical_url` / normalized tuple |
| `source_id` | `string` | Registry source identifier |
| `source_job_id` | `string \| null` | Upstream posting/requisition ID if supplied |
| `company` | `string` | Normalized company name (`"Unknown"` fallback with warning) |
| `job_title` | `string` | Normalized title (`"Untitled Role"` fallback with warning) |
| `job_url` | `string \| null` | Absolute http(s) URL with tracking params stripped (`url-key.mjs`) |
| `canonical_url` | `string \| null` | Canonical dedup URL key (`canonicalJobKey` / `normalizeUrl`) |
| `location` | `string \| null` | Raw normalized location string |
| `country` | `string \| null` | Resolved via ISO code (`_country.mjs`) or explicit unambiguous country/Indian city tokens |
| `work_mode` | `'remote' \| 'hybrid' \| 'onsite' \| null` | From explicit field (`_workplace-type.mjs`) or unambiguous location token |
| `employment_type` | `'full_time' \| 'part_time' \| 'contract' \| 'temporary' \| 'internship' \| null` | Reuses `providers/_employment-type.mjs` |
| `seniority` | `'intern' \| 'entry' \| 'junior' \| 'mid' \| 'senior' \| 'lead' \| 'staff' \| 'principal' \| 'manager' \| 'executive' \| null` | Explicit or unambiguous title token |
| `experience_min` / `experience_max` | `number \| null` | Extracted strictly from explicit numeric patterns; never invented |
| `salary_min` / `salary_max` | `number \| null` | Reuses `_salary-text.mjs` + Indian `LPA` shorthand; `null` when absent |
| `salary_currency` | `string \| null` | ISO-4217 uppercase code |
| `posted_at` | `string \| null` | ISO-8601 UTC timestamp (`_posted-date.mjs`) |
| `first_seen_at` / `last_seen_at` / `last_checked_at` | `string` | ISO-8601 UTC lifecycle timestamps |
| `description` | `string \| null` | Sanitized via `posting-guard.mjs` (capped at 30,000 chars) |
| `required_skills` / `preferred_skills` | `string[]` | Deterministic keyword extraction split on preferred/nice-to-have heading |
| `education_requirements` | `string \| null` | Explicit degree snippet when present |
| `work_authorization` | `string \| null` | Explicit sponsorship/authorization statement when present |
| `application_url` | `string \| null` | Sanitized apply URL |
| `posting_status` | enum | `new`, `active`, `refreshed`, `possibly_expired`, `expired`, `closed`, `unreachable`, `duplicate`, `rejected` |
| `content_hash` | `string` | SHA-256 fingerprint of folded company, title, location, and first 4,000 chars of description |
| `source_provenance` | `object[]` | Array of `{ source_id, source_type, source_job_id, source_url, retrieved_at, raw_ref, raw_sha256 }` |
| `merged_sources` | `string[]` | All source IDs contributing to a merged listing |
| `duplicate_of` / `repost_of` | `string \| null` | Links resolved duplicates or materially newer reposts |
| `consecutive_failures` | `number` | Conservative retry counter for refresh checks |
| `guard_verdict` | `'clean' \| 'flagged' \| 'guard_fallback'` | Output from `posting-guard.mjs` |
| `guard_findings_summary` | `object` | `{ instructionLines, hiddenBlocks, tamperingChars, mixedScriptWords }` |
| `raw_ref` / `raw_sha256` | `string \| null` | Pointer and SHA-256 digest of immutable snapshot in `data/jobs/raw/` |
| `validation_warnings` | `string[]` | Missing-field, guard-flagged, closure, or transient error markers |

---

## 2. Deduplication Signals (`lib/job-dedup.mjs`)
1. Exact `(source_id, source_job_id)` match.
2. Exact `canonical_url` match (`url-key.mjs`).
3. Repost detection: identical company + title + location with `posted_at` ≥14 days newer (or prior listing `expired`/`closed`) creates a linked `refreshed` record (`repost_of`).
4. Cross-source exact composite match (same company, title, location; conflicting same-source `source_job_id`s are **never** auto-merged).
5. Content-hash match (same company, compatible location, description ≥120 chars).
6. Uncertain near-duplicate queue: token Jaccard similarity ≥`0.65` on job title at same company/compatible location → saved to `data/jobs/state/dedup-review.json` for manual `jobs-cli jobs deduplicate --resolve`.

---

## 3. Lifecycle & Freshness Policy
- **Single transient error** (timeout, 5xx, network, robots denial, Cloudflare challenge): stays in current status with `consecutive_failures = 1`.
- **2+ consecutive transient errors:** transitions to `unreachable` (recovers to `refreshed` on next healthy check).
- **Single 404/410:** `possibly_expired`.
- **2nd 404/410 (or confirmed gone):** `expired`.
- **Explicit closure wording in posting:** `closed`.
- **Age sweep:** `possibly_expired` after 14 days unseen; `expired` after 30 days once `possibly_expired`.

---

## 4. Derived SQLite Index (`data/jobs/state/jobs-index.sqlite`)
Built via Node.js built-in `node:sqlite` (`DatabaseSync`) — zero external DB packages. `data/jobs/normalized/jobs.json` remains canonical; deleting `jobs-index.sqlite` triggers automatic deterministic rebuild on next query or `rebuildSqliteIndex()`.
