# RoleVeda — Local Milestone Notes

**Release Date:** 2026-12-28  
**State:** Personal local workspace ready (`https://github.com/Gaurav598/RoleVeda.git`).

---

## What Is Included in RoleVeda

- **Local-First AI Engine (Phases 1A–1C):** Loopback-only Ollama client (`127.0.0.1:11434`), primary `ornith-1.5:9b`, auxiliary `nanbeige/Nanbeige4.3-3B:q4_k_m`, embeddings `nomic-embed-text:latest` (`inkling-2-mini:latest` excluded), dual-gate provider policy with all remote cloud providers preserved on disk but disabled by default.
- **Candidate Profile & Knowledge Base (Phase 2):** Versioned Schema v2 KB, safe PDF/MD/TXT/JSON/YAML ingestion, provenance tracking, review transitions (`pending_review` / `verified` / `rejected` / `needs_update`), contradiction detection, SHA-256 backups.
- **Job Discovery Engine (Phase 3):** Reviewed source registry (`arbeitnow`, `jobicy` enabled; `remotive` disabled after `robots.txt` check; 11 unsafe/retired sources blocked), verified-KB-only search profile, HTTPS/SSRF/DNS/`robots.txt` guards (`CO-MED-1` fixed), dedup/repost tracking, canonical JSON + derived `node:sqlite` index.
- **Intelligent Job Matching & Ranking (Phase 4):** Deterministic non-overridable eligibility veto (including explicit language fluency gate), skill taxonomy, configurable 100-point weighted scoring, optional local Ornith semantic evaluation, evidence validation, cache invalidation.
- **Resume & Document Studio (Phase 5):** Immutable master resume, 7 variants, 3 single-column ATS templates, local Chrome/Edge PDF rendering (zero downloads), factual/metric/attribution gates (including non-ASCII date-range warnings), cover letters, before/after diffs, application packs. (DOCX deferred.)
- **AI Application Copilot (Phase 6):** Preflight engine, 13-state machine, Answer Bank with exact-meaning signatures & character limits, 5 ATS adapters (`greenhouse` tested on local synthetic form; `lever`/`ashby`/`workday` unit-tested), visible isolated Chrome prefill with CAPTCHA/MFA handoff and structural Submit block, audit trail, follow-up drafts (`auto_send: false`).
- **RoleVeda Command Center Dashboard (Phase 7):** Authenticated `127.0.0.1:3847` native Node.js web app (Space Grey × sapphire blue UI, `Start RoleVeda.vbs` / `Stop RoleVeda.bat` / `npm.cmd run dashboard`), 12 views, CSPRNG bootstrap/session/CSRF, inline `POST /auth/bootstrap` unlock form, explicit opt-in Docker loopback auto-session, legacy CLI routes permanently disabled (`403`), single-flight Task Manager, Daily Briefing, gap-weighted upskill analytics, `.ICS` export, light/dark themes, Command Palette (`Ctrl+K`).
- **Hardening & Windows Operations (Phase 8):** `posting-guard.mjs` MIT notice + `oklch()` bypass fix, `providers/local-parser.mjs` `CO-HIGH-2` containment fix (still disabled), `backup.mjs` `CO-MED-15` exclusions, `lib/unified-backup.mjs`, `scripts/doctor.mjs`, `Start RoleVeda.vbs`, `Stop RoleVeda.bat`, `start-roleveda.ps1`, `Dockerfile.roleveda`, `docker-compose.roleveda.yml`.
