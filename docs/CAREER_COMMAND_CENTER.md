# Career Command Center (Phase 7)

The unified local desktop web application for RoleVeda. It connects directly in-process to Phases 1–6 modules over an authenticated `127.0.0.1` HTTP server with zero CLI spawning and zero external requests.

---

## Quick Launch & Stop (Windows)

- **1-Click Native (Recommended):** Double-click **`Start RoleVeda.vbs`** (no terminal window, RTX 4060 Ollama + Chrome PDF enabled). Stop anytime with **`Stop RoleVeda.bat`**.
- **Terminal Native:**
```powershell
Set-Location "D:\RoleVeda"
npm.cmd run dashboard
# Or directly:
node scripts/dashboard-server.mjs --port 3847
```
- **Optional Demo Data:** `npm.cmd run seed:demo` (populates synthetic records only).
- **Optional Docker Sandbox:** `docker compose -f docker-compose.roleveda.yml up -d --build` (sets `ROLEVEDA_LOCAL_AUTO_SESSION=1` so `http://127.0.0.1:3847` opens directly; host Ollama & Chrome PDF require Native mode).

In native mode, the server auto-opens the one-time `http://127.0.0.1:3847/auth/bootstrap?token=...` URL (expires in 120s, single-use) and issues a **12-hour sliding `rv_session` cookie** (`HttpOnly; SameSite=Strict`). If you open `http://127.0.0.1:3847` after expiry, paste the raw token or full URL into the inline **Unlock RoleVeda** form (`POST /auth/bootstrap`). Press `Ctrl+C` (or run `Stop RoleVeda.bat`) to stop cleanly.

---

## Navigation Sections (12 Views)

| Section | Shortcut | Real Backing Source |
|---|---|---|
| Overview / Daily Briefing | `g o` | Aggregated KPIs, smart tasks, activity, optional local Ollama summary |
| Job Discovery | `g d` | `config/job-sources.yml`, search profile, manual scan task, URL & manual import |
| Job Explorer & Detail | `g j` | Paginated `data/jobs/normalized/jobs.json`, job detail, sanitized JD text |
| Job Matching | `g m` | Phase 4 rankings, dimension explanations, locked `not_eligible` veto |
| Candidate Profile | `g p` | Phase 2 Schema v2 KB, fact verification, PDF/MD/TXT/JSON/YAML import, backups |
| Resume Studio | `g r` | Phase 5 master resume, variants, sandboxed HTML preview, PDF/JSON exports, packs |
| Application Copilot | `g c` | Phase 6 preflight, answer review, visible Chrome inspect/prefill (never submits!) |
| Application Tracker | `g t` | Kanban & list views over Phase 6 state machine + CSV export |
| Interviews & Follow-ups | `g i` | Local interviews, verified STAR evidence bank, follow-up drafts (`auto_send: false`), `.ICS` |
| Career Analytics | `g a` | Funnel, conversion rates (no div-by-zero), skill gaps, date-range filters, CSV/JSON |
| AI Models & System | `g y` | Manual Ollama probe, RAM/GPU/disk telemetry, provider dual-gate table, queue status |
| Settings | `g ,` | Theme, approved local model, `num_ctx` (2048–8192), thresholds, read-only guards |

Global search (`/`), Command Palette (`Ctrl+K`), Task Queue drawer, light/dark themes, and Lock Session live in the persistent shell.
