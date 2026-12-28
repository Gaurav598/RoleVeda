<p align="center">
  <img src="assets/roleveda-banner.svg" alt="RoleVeda — Local-First Career Command Center" width="640">
</p>

# RoleVeda

**Local-first AI career management workspace — private by default, zero mandatory cloud APIs, human-in-the-loop.**

Built and maintained by **Gaurav Thakur ([@Gaurav598](https://github.com/Gaurav598))** · [`github.com/Gaurav598/RoleVeda`](https://github.com/Gaurav598/RoleVeda)

---

## Overview

RoleVeda is a local desktop workspace for managing the end-to-end job search workflow on your own machine: ingesting and verifying candidate facts, discovering public job listings, deterministically checking eligibility and ranking matches, generating ATS-readable tailored resumes and cover letters, preparing human-reviewed application prefills, and tracking everything in an authenticated `127.0.0.1` web dashboard with SHA-256-verified backups.

RoleVeda builds on the open-source **`career-ops-hq/career-ops`** foundation (MIT) with 8 phases of RoleVeda-engineered local-first modules, security boundaries, dashboard UI, and automated tests.

---

## Key Engineering Highlights

- **Local-first LLM inference:** Zero-dependency, loopback-only Ollama client (`http://127.0.0.1:11434`, primary `ornith-1.5:9b`, auxiliary `nanbeige/Nanbeige4.3-3B:q4_k_m`, embeddings `nomic-embed-text:latest`; `inkling-2-mini:latest` excluded on 16 GB RAM / 8 GB VRAM). Never reads `process.env` or cloud API keys; remote providers stay disabled by default via `lib/provider-policy.mjs`.
- **Evidence-grounded Knowledge Base:** Versioned Schema v2 Candidate KB with safe PDF/MD/TXT/JSON/YAML ingestion, provenance ledger, review transitions, and verified-facts-only export.
- **Hardened network & security boundaries:** External discovery fetches (`lib/job-source-http.mjs`) are HTTPS-only, SSRF/DNS-guarded, and `robots.txt`-checked, never carrying CV/profile data or LLM prompts.
- **Human-in-the-loop safety:** Zero autonomous submission, no unrestricted coding-agent CLI execution on untrusted job postings, and explicit CAPTCHA handoff during browser prefill.
- **Zero telemetry & offline-friendly tests:** No favicon proxy, shared map, auto-updates, or default plugins; unit tests run without Ollama or internet access.

---

## Architecture & Modules (Phases 1A–8)

| Phase | Component | Path | What It Does |
|---|---|---|---|
| 1A–1C | Local Ollama Client | `lib/ollama-client.mjs` | Zero-dependency loopback client (`/api/tags`, `/api/chat`, `/api/embed`), `num_ctx: 8192`, `think`, `keepAlive`/unload, single-flight mutex, bounded retries, redirect/size/tool-call blocking. |
| 1B | AI Provider Policy | `config/ai-providers.json`, `lib/provider-policy.mjs` | Sole active `ollama` provider; remote providers disabled; hardware exclusion guard. |
| 1C | Local Job Evaluator | `lib/eval-schemas.mjs`, `lib/job-evaluator.mjs`, `scripts/run-local-eval.mjs` | Compact 2-stage deterministic triage + evidence-grounded evaluation. |
| 2 | Candidate Profile & KB | `lib/candidate-kb.mjs`, `lib/profile-ingestion.mjs`, `scripts/profile-cli.mjs` | Schema v2 Knowledge Base, safe document ingestion, provenance tracking, SHA-256 backups, `nomic-embed-text` semantic search. |
| 3 | Job Discovery Engine | `config/job-sources.yml`, `config/job-search-profile.example.yml`, `lib/job-*.mjs`, `scripts/jobs-cli.mjs` | Reviewed source registry, verified-KB-only search profile, SSRF/DNS/`robots.txt`-guarded fetcher, Schema v1 normalization, dedup/repost tracking, canonical JSON + derived `node:sqlite` index. |
| 4 | Job Matching & Ranking | `config/matching.json`, `lib/skill-taxonomy.mjs`, `lib/eligibility-engine.mjs`, `lib/match-*.mjs`, `lib/semantic-matcher.mjs`, `scripts/match-cli.mjs` | Verified-facts-only trust boundary, deterministic eligibility veto, skill taxonomy, configurable weighted scoring (sum=100), optional semantic analysis & retrieval, cache invalidation, PII-free exports. |
| 5 | Resume & Document Studio | `config/resume-studio.json`, `lib/resume-*.mjs`, `lib/document-*.mjs`, `scripts/resume-cli.mjs` | Immutable master resume, 7 variant presets, 3 ATS-readable templates, local Chrome/Edge Playwright PDF export, `pdfjs-dist` layout checks, factual/metric/attribution gates, cover letters, diffs, packs, SHA-256 backups. |
| 6 | AI Application Copilot | `lib/application-*.mjs`, `lib/answer-intelligence.mjs`, `lib/ats-adapters.mjs`, `lib/browser-copilot.mjs`, `scripts/apply-cli.mjs` | Deterministic preflight, 13-state machine, Answer Bank & char/evidence validator, 5 ATS adapters, visible isolated Chrome prefill (CAPTCHA handoff, never submits), audit trail, follow-up drafts. |
| 7 | Career Command Center | `scripts/dashboard-server.mjs`, `lib/dashboard-*.mjs`, `dashboard-ui/*` | Authenticated `127.0.0.1` web app (zero extra deps, zero CLI spawning), 12 unified views, Command Palette (`Ctrl+K`), light/dark themes, Task Manager, Daily Briefing, Analytics, and System Monitor. |
| 8 | Hardening & Ops | `lib/unified-backup.mjs`, `scripts/doctor.mjs`, `start-roleveda.ps1`, `posting-guard.mjs`, `providers/local-parser.mjs`, `backup.mjs` | `oklch()` bypass fix, local-parser containment (still disabled), backup exclusions, unified SHA-256 backup/restore, Windows launcher, diagnostics. |

---

## Quick Start

**Requirements:** Node.js `>=22.19.0` or `>=23.4.0` (verified on `v26.15.1` with built-in `node:sqlite`). Pinned root dependencies are installed with `--ignore-scripts --no-audit --no-fund`.

```powershell
# Launch RoleVeda Command Center (strictly 127.0.0.1:3847)
npm.cmd run dashboard
# Or using the Windows launcher:
.\start-roleveda.ps1

# Run local diagnostics
node scripts/doctor.mjs

# Run all 11 RoleVeda test suites (Phases 1–8)
node --test tests/ollama-client.test.mjs tests/provider-policy.test.mjs tests/local-first-guards.test.mjs tests/local-eval-workflow.test.mjs tests/candidate-kb.test.mjs tests/job-discovery.test.mjs tests/job-matching.test.mjs tests/resume-studio.test.mjs tests/application-copilot.test.mjs tests/dashboard.test.mjs tests/v1-release.test.mjs
node tests/providers/dns-cache.test.mjs
node --test tests/jd-page-fetch.test.mjs tests/verify-all.test.mjs
```

---

## Documentation

- [Windows Setup](docs/WINDOWS_SETUP.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Career Command Center](docs/CAREER_COMMAND_CENTER.md)
- [V1 Release Notes](docs/V1_RELEASE_NOTES.md)
- [Final Security Review](docs/FINAL_SECURITY_REVIEW.md)
- [Backup & Recovery](docs/BACKUP_AND_RECOVERY.md)
- [Dependency & License Inventory](docs/DEPENDENCY_LICENSE_INVENTORY.md)
- [GitHub Release Checklist](docs/GITHUB_RELEASE_CHECKLIST.md)
- [Provenance & Licenses](docs/PROVENANCE_AND_LICENSES.md)

---

## Intentionally Disabled / Excluded

- Legacy `web/` Next.js dashboard and CLI-spawning routes — **inactive**.
- `batch-tailor.mjs` and `batch/batch-runner.sh` (`--dangerously-skip-permissions` / `--always-approve`) — **disabled**.
- Unfenced CLIs (`kimi`, `copilot`, `qwen`, `antigravity`, `grok`, `hermes`, `omp`) and `web/src/lib/saved-provider-env.mjs` — **disabled**.
- `providers/local-parser.mjs` (`CO-HIGH-2` path-containment issue) — **blocked & disabled**.
- `capture-server.mjs` auto-evaluation — **disabled**.
- `gemini-eval.mjs`, `batch-evaluate-gemini.mjs`, `openrouter-runner.mjs`, cloud `openai-eval.mjs` — **preserved on disk, disabled by policy**.
- `providers/career-ops-index.mjs` (Career-Ops Map), `lib/share-client.mjs`, `web/src/app/api/logo/route.ts`, `update-system.mjs` auto-checks — **disabled**.
- Direct scraping of `linkedin.com`, `glassdoor.com`, `indeed.com`, `naukri.com` — **blocked**.
- `remotive`, `themuse`, `echojobs`, `torre`, `jobvite`, `pageup` — **disabled**.
- Bundled plugins (`plugins/apify`, `plugins/gmail`, `plugins/notion`, `plugins/h1b-sponsor`) — **disabled** (no `config/plugins.yml`).

---