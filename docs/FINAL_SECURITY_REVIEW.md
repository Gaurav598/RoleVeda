# Final Security Review & Egress Map (RoleVeda)

## 1. Status of Inherited Audit Findings

| ID | Surface | Status in v1.0.0 |
|---|---|---|
| `CO-HIGH-1` | `batch-tailor.mjs`, `batch/batch-runner.sh` (`--dangerously-skip-permissions`) | **Disabled / excluded** from all RoleVeda workflows |
| `CO-HIGH-2` | `providers/local-parser.mjs` path-containment + unbounded timeout/buffer | **Fixed in Phase 8** (`local/` only, Windows case-insensitive, `sh`/`bash` removed, clamped bounds) AND **kept blocked/disabled** in `config/job-sources.yml` |
| `CO-HIGH-3..6` | `web/src/lib/*`, `capture-server.mjs`, unfenced CLIs | **Disabled / inactive** (`web/node_modules` uninstalled; legacy API prefixes return `403`) |
| `CO-MED-1` | `providers/_dns-cache.mjs` SSRF bypass on `CAREER_OPS_NO_DNS_CACHE=1` | **Fixed in Phase 3** (`createGuardedLookup` unconditionally active; regression `8/8` pass) |
| `CO-MED-8` | Career-Ops Map maintainer endpoint | **Disabled** |
| `CO-MED-10..11` | Legacy `ollama-eval.mjs` / `openai-eval.mjs` | Superseded by `lib/ollama-client.mjs` (`127.0.0.1` only, `redirect: 'error'`, zero env reads) |
| `CO-MED-15` | `backup.mjs` missing secret/session exclusions | **Fixed in Phase 8** (`.career-ops.env`, `*.env`, `.capture-token`, `*.key/*.pem`, `browser-profile/`, `tmp-imports/`, `*.sqlite-wal/shm`) |
| `CO-MED-16` | Missing pinned root `package-lock.json` | **Mitigated** (22-pkg lockfile generated with `--ignore-scripts --no-audit --no-fund`, `in_sync: true`) |
| `AJS-MED-4` | `posting-guard.mjs` CSS hiding + missing MIT notice | **Fixed in Phase 8** (full MIT notice added; `oklch`/`oklab`/`lch`/`lab`/`color` alpha bypass closed; `219/219` regressions pass) |

## 2. Complete External Network & AI Egress Map

| Category | Endpoints | Active? | Candidate PII / CV Sent? |
|---|---|---|---|
| **Local AI Inference** | `http://127.0.0.1:11434` (`/api/tags`, `/api/chat`, `/api/embed`, `/api/ps`) | **Yes (loopback only)** | Local machine only; never leaves host |
| **Authorized Job Discovery** | Reviewed enabled sources in `config/job-sources.yml` (`arbeitnow`, `jobicy`) | **Manual scan only** | **No** (HTTPS, SSRF/DNS/`robots.txt`-guarded, stripped headers) |
| **User-Approved ATS Navigation** | Explicit job application URL (excludes LinkedIn/Glassdoor/Indeed/Naukri) | **Manual user session only** | Only user-approved prefilled fields; **never** auto-submitted |
| **Remote Cloud AI Providers** | OpenAI, Gemini, OpenRouter, Anthropic | **Disabled** (dual-gate policy; source preserved on disk) | None |
| **Maintainer / Telemetry / Proxy** | Career-Ops Map, Google favicon proxy, `share-client`, update checks, plugins | **Disabled** | None |

## 3. Inherited Test Suite Inventory (`2,195` files total under `tests/`)
- **RoleVeda owned suites:** `11` suites (`ollama-client`, `provider-policy`, `local-first-guards`, `local-eval-workflow`, `candidate-kb`, `job-discovery`, `job-matching`, `resume-studio`, `application-copilot`, `dashboard`, `v1-release`) — re-run locally after RoleVeda rename and launcher/auth edits.
- **Executed & passing (inherited security regressions prior to rename):** `13` suites (`351/351` pass: `dns-cache`, `jd-page-fetch`, `verify-all`, 10 `posting-guard*`).
- **Skipped (documented reason):** `2,171` remaining inherited upstream `career-ops` test files (majority test legacy `web/` UI, unfenced coding CLIs, remote/mocked SaaS providers, 200+ individual ATS scrapers, or Playwright visual snapshots against upstream CV templates; skipped to avoid executing legacy CLI-spawning/network-oriented/upstream-coupled suites; active RoleVeda workflows are directly covered by the 11 RoleVeda suites).
