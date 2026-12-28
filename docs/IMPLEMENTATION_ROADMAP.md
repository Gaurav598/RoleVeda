# RoleVeda — Implementation Roadmap

Current state: **RoleVeda — Phases 1A–8 Complete** (personal local workspace).

---

## Phase 1A — Local-First Foundation *(Completed 2026-12-28)*
- [x] Create isolated workspace at `D:\Career Jobs\Career Agent` from `career-ops` (original repos untouched).
- [x] Preserve original `LICENSE`, `TRADEMARK.md`, `employers/` CC BY 4.0 notices, font `OFL.txt` files, and `robots-check.mjs` MIT notice.
- [x] Implement zero-dependency, loopback-only `lib/ollama-client.mjs`.
- [x] Add `tests/ollama-client.test.mjs`, `tests/local-first-guards.test.mjs`, and core docs.

## Phase 1B — Live Ollama Validation & Provider Policy *(Completed 2026-12-28)*
- [x] Inspect host hardware, Ollama `0.40.25`, and 4 installed models (`ornith-1.5:9b`, `nanbeige/Nanbeige4.3-3B:q4_k_m`, `nomic-embed-text:latest`, `inkling-2-mini:latest`).
- [x] Benchmark eligible models sequentially (`inkling-2-mini:latest` excluded due to RAM/VRAM ceiling).
- [x] Add `config/ai-providers.json`, `lib/provider-policy.mjs`, and `tests/provider-policy.test.mjs` (remote providers preserved disabled).

## Phase 1C — End-to-End Local Job Evaluation *(Completed 2026-12-28)*
- [x] Reconcile Git baseline guard (allow project-owned repo, forbid upstream source remotes).
- [x] Upgrade `lib/ollama-client.mjs` (`num_ctx: 8192`, `think`, `keepAlive`/unload, single-flight mutex, bounded transient retry, `/api/embed`).
- [x] Implement compact 2-stage evaluator (`lib/eval-schemas.mjs`, `lib/job-evaluator.mjs`, `scripts/run-local-eval.mjs`).

## Phase 2 — Candidate Profile & Knowledge Base *(Completed 2026-12-28)*
- [x] Install pinned root dependencies with `--ignore-scripts --no-audit --no-fund` (22 packages, zero install scripts).
- [x] Implement Schema v2 KB (`lib/candidate-kb.mjs`), safe PDF/MD/TXT/JSON/YAML ingestion (`lib/profile-ingestion.mjs`), CLI (`scripts/profile-cli.mjs`), backups, and semantic search.

## Phase 3 — Complete Job Discovery Engine *(Completed 2026-12-28)*
- [x] Fix `CO-MED-1` in `providers/_dns-cache.mjs` (keep SSRF `isBlockedAddress()` guard unconditionally installed).
- [x] Inventory all 209 provider modules and publish curated `config/job-sources.yml` (`arbeitnow`, `jobicy` enabled by default; `remotive` disabled after live `robots.txt` check).
- [x] Add `config/job-search-profile.example.yml`, `lib/job-search-profile.mjs` (verified KB preferences only), `lib/job-source-http.mjs`, `lib/job-schema.mjs`, `lib/job-dedup.mjs`, `lib/job-store.mjs` (canonical JSON + `node:sqlite`), `lib/job-discovery.mjs`, `scripts/jobs-cli.mjs`.
- [x] Update `.gitignore` to track root `package-lock.json` and exclude `data/jobs/`, `data/knowledge-base/`, `*.sqlite*`, `.env.*`, `*.pem`, `*.key`, `backups/`.
- [x] Add `tests/job-discovery.test.mjs` and run controlled 3-source live smoke test.

## Phase 4 — Intelligent Job Matching & Ranking Engine *(Completed 2026-12-28)*
- [x] Configurable versioned scoring model (`config/matching.json`, weights validated to sum to 100).
- [x] Verified-fact-only projection & conservative skill taxonomy (`lib/skill-taxonomy.mjs`).
- [x] Deterministic hard eligibility engine with non-overridable veto (`lib/eligibility-engine.mjs`).
- [x] Explainable weighted scoring with coverage, confidence, and zero double-counting (`lib/match-scoring.mjs`).
- [x] Local Ornith 9B semantic analysis + evidence validator + optional `nomic-embed-text` retrieval (`lib/semantic-matcher.mjs`).
- [x] Match store, cache invalidation, append-only history, PII-free reports & CLI (`lib/match-store.mjs`, `lib/match-pipeline.mjs`, `scripts/match-cli.mjs`).
- [x] Comprehensive suite `tests/job-matching.test.mjs` and Phase 4 documentation.

## Phase 5 — AI Resume & Document Intelligence Studio *(Completed 2026-12-28)*
- [x] Immutable master resume, 7 default variants, clone/edit/version history & SHA-256 backups (`lib/resume-store.mjs`).
- [x] 3 single-column ATS-readable templates reusing bundled SIL OFL 1.1 fonts (`lib/resume-templates.mjs`, `config/resume-studio.json`).
- [x] Deterministic factual/metric/attribution/copy/filler verification gate (`lib/document-verifier.mjs`).
- [x] Multi-dimensional ATS & PDF quality analyzer reusing `verify-ats.mjs`, `lib/pdf-verify.mjs`, and `pdfjs-dist` (`lib/document-quality.mjs`).
- [x] Tailoring engine, cover letters, diffs, local Chrome/Edge Playwright PDF export & application packs (`lib/resume-studio.mjs`, `scripts/resume-cli.mjs`).
- [x] Phase 4 carry-forward fixes (`res.usage` metrics contract, CUDA retry review, `report-scrub.test.mjs` audit, `local-parser.mjs` still disabled).

## Phase 6 — AI Application Copilot & Browser-Assisted Applications *(Completed 2026-12-28)*
- [x] Deterministic preflight & 13-state machine (`lib/application-state.mjs`).
- [x] Question extraction, sensitive-field blocker, reusable Answer Bank, local `ornith-1.5:9b` drafter & strict validator (`lib/answer-intelligence.mjs`).
- [x] 5 ATS adapters (`greenhouse`, `lever`, `ashby`, `workday`, `generic`), prohibited-host block & CAPTCHA/MFA detection (`lib/ats-adapters.mjs`).
- [x] Safe visible Playwright + system Chrome/Edge prefill with isolated temp context & structural Submit block (`lib/browser-copilot.mjs`).
- [x] Atomic store, duplicate guard, secret scrubbing, audit trail, follow-up drafts (`auto_send: false`) & 18-command CLI (`lib/application-store.mjs`, `scripts/apply-cli.mjs`).
- [x] Synthetic fixtures, `tests/application-copilot.test.mjs`, live local Chrome + Ollama smoke tests, and 8 Phase 6 docs.

## Phase 7 — Career Command Center & Unified Dashboard *(Completed 2026-12-28)*
- [x] Authenticated `127.0.0.1`-only local server & security layer (`lib/dashboard-security.mjs`, `scripts/dashboard-server.mjs`, `npm.cmd run dashboard`).
- [x] In-process Task Manager (`lib/dashboard-tasks.mjs`), deterministic Daily Briefing, Smart Task Center & Career Analytics (`lib/dashboard-analytics.mjs`), and unified service adapter (`lib/dashboard-services.mjs`).
- [x] Zero-extra-dependency SPA (`dashboard-ui/*`) covering all 12 views, Command Palette (`Ctrl+K`), global search, light/dark themes, Kanban/list tracker, `.ICS` export, sandboxed previews, and system monitoring.
- [x] Legacy `web/` kept preserved & inactive (`403` on all legacy API prefixes); `tests/dashboard.test.mjs` and 8 Phase 7 docs.

## Phase 8 — Final Integration, Hardening & RoleVeda Ops *(Completed 2026-12-28)*
- [x] Full MIT notice + `oklch()`/`oklab()`/`lch()`/`lab()`/`color()` alpha bypass fix in `posting-guard.mjs`.
- [x] `CO-HIGH-2` strict `local/` path containment, Windows case-insensitivity, `sh`/`bash` removal & clamped bounds in `providers/local-parser.mjs` (remains blocked/disabled).
- [x] `CO-MED-15` secret/browser-profile/capture-token/SQLite-WAL exclusions in `backup.mjs`.
- [x] Unified SHA-256 backup/verify/restore (`lib/unified-backup.mjs`), `scripts/doctor.mjs`, `Start RoleVeda.vbs`, `Stop RoleVeda.bat`, `start-roleveda.ps1`, `Dockerfile.roleveda`, and `docker-compose.roleveda.yml`.
- [x] Fixed `ats_score` contract mismatch (`overall_score`) in `lib/dashboard-services.mjs`.
- [x] Added `POST /auth/bootstrap` inline token unlock form and explicit opt-in Docker loopback auto-session (`ROLEVEDA_LOCAL_AUTO_SESSION=1`).
- [x] Stage A–H synthetic E2E validation (`tests/v1-release.test.mjs`) + safe inherited security regressions.
- [x] Synced RoleVeda branding, `.gitignore`, `docs/PROVENANCE_AND_LICENSES.md`, and operational docs (`https://github.com/Gaurav598/RoleVeda.git`).

---

## Explicit Non-Goals
- SaaS / multi-tenant hosting or public deployment.
- Mandatory paid LLM APIs or cloud fallbacks.
- Autonomous job-application submission or CAPTCHA/anti-bot bypassing.
- Unfenced coding-agent CLI invocation against untrusted job postings.
