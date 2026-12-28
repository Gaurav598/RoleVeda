# Dashboard Architecture (Phase 7)

## Why `web/` Remains Inactive

Inspection confirmed that the inherited Next.js dashboard (`web/`) has **no installed `node_modules`** (`web/node_modules` absent), contains legacy CLI-spawning routes (`/api/run`, `/api/clis/auth`), a Google favicon proxy (`/api/logo`), and `web/package-lock.json` pulls 261+ packages including `MPL-2.0`, `LGPL-3.0-or-later`, and `CC-BY-4.0`. Per Phase 7's non-destructive and dependency-review rules, `web/` is preserved **intact on disk and inactive**.

RoleVeda instead ships a **zero-extra-dependency** native Node.js Command Center:

```mermaid
flowchart LR
  UI["dashboard-ui/ (SPA, zero build step, CSP-hardened)"]
  SRV["scripts/dashboard-server.mjs (127.0.0.1 ONLY)"]
  SEC["lib/dashboard-security.mjs (Bootstrap/Session/CSRF/Host/Headers)"]
  SVC["lib/dashboard-services.mjs (Direct ES imports, zero CLI spawn)"]
  TSK["lib/dashboard-tasks.mjs (Single-flight AI lock + recovery)"]
  ANL["lib/dashboard-analytics.mjs (Briefing, funnel, skill gaps, search)"]
  CORE["Phases 1–6 Modules & Canonical Local Files"]

  UI <-->|"Cookie + CSRF Header (JSON)"| SRV
  SRV --> SEC
  SRV --> SVC
  SVC --> TSK
  SVC --> ANL
  SVC --> CORE
```

- **Presentation:** `dashboard-ui/{index.html,styles.css,app.js,components.js,views-core.js,views-career.js,views-system.js}`
- **Security & Auth:** `lib/dashboard-security.mjs`
- **Task Manager:** `lib/dashboard-tasks.mjs`
- **Briefing & Analytics:** `lib/dashboard-analytics.mjs`
- **Service Adapter:** `lib/dashboard-services.mjs`
- **HTTP Launcher:** `scripts/dashboard-server.mjs` (`Start RoleVeda.vbs` / `Stop RoleVeda.bat` / `npm.cmd run dashboard`; optional `scripts/docker-entry.mjs` with explicit `ROLEVEDA_LOCAL_AUTO_SESSION=1`)

No separate database or duplicate source of truth was introduced.
