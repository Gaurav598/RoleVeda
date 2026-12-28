# Windows 11 Setup & Operations Guide

## Prerequisites
- **Windows 11** (verified on `10.0.26300`, Ryzen 7 7840HS, 16 GB RAM, RTX 4060 8 GB VRAM)
- **Node.js `>=22.19.0` or `>=24`** (verified on `v26.15.1` with built-in `node:sqlite`)
- **Ollama** running in the background locally on `http://127.0.0.1:11434` (verified on `0.40.25`) — **no need to run `ollama run ...` manually**; RoleVeda loads and unloads models automatically:
  - `ornith-1.5:9b` (primary)
  - `nanbeige/Nanbeige4.3-3B:q4_k_m` (auxiliary)
  - `nomic-embed-text:latest` (embeddings)
- **Google Chrome or Microsoft Edge** (used locally for PDF export and visible copilot sessions — zero Playwright browser downloads required)
- **No Docker, Redis, PostgreSQL, or cloud API keys required.**

## First-Time Install (if moving to a fresh machine)
```powershell
Set-Location "D:\RoleVeda"
npm.cmd install --ignore-scripts --no-audit --no-fund
node scripts/doctor.mjs
```

## Launch & Stop

### 1-Click Silent Launch (Recommended — zero terminal window)
- **Start:** Double-click **`Start RoleVeda.vbs`** (bypasses PowerShell `.ps1` ExecutionPolicy, starts strictly on `http://127.0.0.1:3847`, auto-opens your authenticated browser tab).
- **Stop:** Double-click **`Stop RoleVeda.bat`** (stops only the RoleVeda process listening on `127.0.0.1:3847`).
- Session cookies last **12 hours**, so closing and reopening `http://127.0.0.1:3847` stays logged in without re-entering a token.

### Terminal Launch
```powershell
npm.cmd run dashboard
# Or directly (avoids .ps1 ExecutionPolicy blocks):
node scripts/dashboard-server.mjs --port 3847
# Optional PowerShell launcher (if ExecutionPolicy permits):
.\start-roleveda.ps1
.\start-roleveda.ps1 -Doctor
# Start without auto-opening browser:
node scripts/dashboard-server.mjs --port 3847 --no-open
```
Press **`Ctrl+C`** in the terminal to stop cleanly (closes any active Chrome copilot session and marks running tasks as `failed` — never falsely `completed`).

## Native Windows vs. Optional Docker Mode
| Mode | Ollama AI (RTX 4060) | Chrome PDF / Copilot | Extra RAM | Data Storage |
|---|---|---|---|---|
| **Native Windows (`Start RoleVeda.vbs` / `npm.cmd run dashboard`)** | **Yes** (`127.0.0.1:11434`) | **Yes** | Minimal | `D:\RoleVeda\data\` (disk + SQLite) |
| **Docker (`docker compose -f docker-compose.roleveda.yml up -d --build`)** | No (container localhost is isolated) | No | ~1–1.5 GB (Docker Desktop) | `roleveda-data` volume (`/app/data`) |

## Persistent Local Storage (Disk + SQLite, gitignored)
Native mode persists everything permanently across restarts and reboots — identical storage format to Docker:
- `data/knowledge-base/profile.json` — Candidate Profile & verified facts (+ backups)
- `data/jobs/normalized/jobs.json` & `data/jobs/state/jobs-index.sqlite` — Jobs & derived SQLite database
- `data/documents/` — Master resume, variants, generated resumes/PDFs, history & backups
- `data/applications/` — Applications, Answer Bank, `events.jsonl`, `followups.json` & reports
- `data/dashboard/` — UI settings & task state

*(Optional synthetic demo seed: `npm.cmd run seed:demo`)*

## CLI Entry Points (all remain available alongside the UI)
- `node scripts/doctor.mjs` — health diagnostics
- `node scripts/profile-cli.mjs` — Candidate Knowledge Base
- `node scripts/jobs-cli.mjs` — Job Discovery Engine
- `node scripts/match-cli.mjs` — Job Matching & Ranking
- `node scripts/resume-cli.mjs` — Resume & Document Studio
- `node scripts/apply-cli.mjs` — Application Copilot
- `node lib/unified-backup.mjs create|verify|restore` — Unified SHA-256 backup
