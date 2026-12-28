# Career Agent — Job Discovery Engine

**Status:** Phase 3 Complete  
**CLI:** `scripts/jobs-cli.mjs`  
**Core Modules:** `lib/job-source-registry.mjs`, `lib/job-search-profile.mjs`, `lib/job-source-http.mjs`, `lib/job-schema.mjs`, `lib/job-dedup.mjs`, `lib/job-store.mjs`, `lib/job-discovery.mjs`

---

## 1. Pipeline Overview

```
Source selection (config/job-sources.yml + data/jobs/state/sources-state.json)
  → Search profile (config/job-search-profile.example.yml + verified KB facts + local override)
  → Guarded HTTP fetch (HTTPS-only, SSRF/DNS guard, robots.txt, rate limit, max 2 concurrent)
  → API / JSON-LD / HTML extraction (deterministic; zero GPU / LLM calls)
  → Posting sanitization (posting-guard.mjs)
  → Schema v1 normalization & validation (lib/job-schema.mjs)
  → Multi-signal deduplication & repost detection (lib/job-dedup.mjs)
  → Conservative freshness / lifecycle transitions
  → Immutable raw snapshot + atomic jobs.json + derived SQLite index (node:sqlite)
```

---

## 2. Quick Start Commands

```powershell
# Inspect configured sources & search profile
node scripts/jobs-cli.mjs sources list
node scripts/jobs-cli.mjs sources inspect arbeitnow
node scripts/jobs-cli.mjs search profile show
node scripts/jobs-cli.mjs search profile validate

# Dry-run scan (writes zero files)
node scripts/jobs-cli.mjs scan --dry-run --max-pages 1

# One-shot scan of enabled sources (arbeitnow, jobicy by default)
node scripts/jobs-cli.mjs scan --max-pages 1

# Scoped scan with query/location overrides
node scripts/jobs-cli.mjs scan --source jobicy --query backend --location remote

# Enable/disable reviewed sources (ATS templates require --careers-url)
node scripts/jobs-cli.mjs sources enable instahyre
node scripts/jobs-cli.mjs sources enable greenhouse-template --careers-url https://job-boards.greenhouse.io/<slug>
node scripts/jobs-cli.mjs sources disable instahyre

# Manual imports & entries
node scripts/jobs-cli.mjs job import https://careers.example.com/jobs/123 --dry-run
node scripts/jobs-cli.mjs job import-file test-fixtures/job-discovery/synthetic-jobs.json --dry-run
node scripts/jobs-cli.mjs job add --company "ExampleCo" --title "Backend Intern" --url "https://example.com/jobs/1" --location "Bengaluru, India" --work-mode hybrid --employment-type internship

# Browse, inspect, refresh, deduplicate, export, stats
node scripts/jobs-cli.mjs jobs list --status new --limit 20
node scripts/jobs-cli.mjs jobs list --query postgresql
node scripts/jobs-cli.mjs jobs show <job_id>
node scripts/jobs-cli.mjs jobs refresh <job_id>
node scripts/jobs-cli.mjs jobs deduplicate
node scripts/jobs-cli.mjs jobs deduplicate --resolve <pair_id> --action merge
node scripts/jobs-cli.mjs jobs export --format csv --out data/jobs/reports/export.csv
node scripts/jobs-cli.mjs jobs stats
```

---

## 3. Search Profile Matching Behavior
- Reads preference and skill facts from Phase 2's Knowledge Base (`data/knowledge-base/profile.json`) **strictly when `verification_status === 'verified'`**.
- `pending_review`, `rejected`, `needs_update`, and `personal` PII facts (name, email, phone) are never used in search profiles or outbound requests.
- Matching in Phase 3 is a **broad deterministic pre-filter** (title, keywords, tech stack, location, age, experience ceiling, salary floor when currency matches). Fine-grained eligibility and rubric ranking happen later in evaluation workflows (`lib/job-evaluator.mjs`).

---

## 4. Storage Layout (`data/jobs/`, gitignored)
- `raw/<source_id>/<YYYY-MM-DD>/<sha256>.json` — immutable raw payload snapshots (pruned above 5,000 files).
- `normalized/jobs.json` — canonical Schema v1 records (atomic temp+rename + `.lock` file lock).
- `archive/archived-jobs.json` — archived `expired`/`closed` postings.
- `reports/scan-<timestamp>.{json,md}` — per-scan summaries.
- `state/sources-state.json` — runtime source enable/disable overrides and scan timestamps.
- `state/dedup-review.json` — uncertain near-duplicate pairs awaiting human resolution.
- `state/jobs-index.sqlite` — derived searchable index built via Node.js built-in `node:sqlite` (`DatabaseSync`), rebuildable from `jobs.json`.

---

## 5. Optional Windows Task Scheduler (NOT Auto-Installed)
Career Agent never installs background tasks automatically. To opt into a daily one-shot scan manually:

```powershell
# Example only — review paths and enabled sources before running
$action = New-ScheduledTaskAction -Execute "node.exe" -Argument "scripts/jobs-cli.mjs scan --max-pages 1" -WorkingDirectory "D:\Career Jobs\Career Agent"
$trigger = New-ScheduledTaskTrigger -Daily -At 9:00AM
Register-ScheduledTask -TaskName "CareerAgentDiscoveryScan" -Action $action -Trigger $trigger -Description "Manual opt-in one-shot Career Agent job scan"
```

Remove anytime with `Unregister-ScheduledTask -TaskName "CareerAgentDiscoveryScan" -Confirm:$false`.

---

## 6. Hardware Usage
- Pure CPU/HTTP/parsing work; **0 MiB GPU VRAM** consumed.
- Max `2` concurrent HTTP providers, per-source rate limits, bounded 5 MiB response cap (10 MiB hard ceiling), `SIGINT` cancellation support.
- No Docker, PostgreSQL, Redis, or Playwright browser automation required.
