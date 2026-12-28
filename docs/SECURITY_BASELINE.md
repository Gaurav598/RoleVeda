# RoleVeda — Security Baseline

**Baseline Date:** 2026-12-28  
**Source:** Pre-implementation read-only static audit (`SECURITY_AUDIT.md`, `LICENSE_REPORT.md`, `FEATURE_COMPARISON.md`)  
**Phase:** 8 Complete — RoleVeda Baseline (All Active High/Medium Audit Findings Fixed or Disabled)

---

## 1. Active Controls

| Control | Implementation | Verification |
|---|---|---|
| Loopback-only Ollama boundary | `lib/ollama-client.mjs` (`127.0.0.1`, `localhost`, `[::1]`, `http:` only) | `tests/ollama-client.test.mjs` |
| Strict path allowlist | Only `/api/tags`, `/api/chat`, and `/api/embed`; rejects `/v1/*`, `/api/generate`, traversal, query, hash, credentials | `tests/ollama-client.test.mjs` |
| Redirect blocking | `redirect: 'error'` on every fetch + explicit 3xx status guard | `tests/ollama-client.test.mjs` |
| Streaming & record byte caps | `Content-Length` pre-check + streaming `maxResponseBytes` (16 MiB) + `maxRecordBytes` (1 MiB) | `tests/ollama-client.test.mjs` |
| Request timeouts | `AbortSignal.timeout(timeoutMs)` (capped to `2^31 - 1` ms) | `tests/ollama-client.test.mjs` |
| Zero cloud key / env reading | `lib/ollama-client.mjs` never reads `process.env` | `tests/local-first-guards.test.mjs` |
| Zero tool/shell/CLI execution | Zero imports in `lib/ollama-client.mjs`; rejects outbound `tools` and inbound `tool_calls` | Both Phase 1A test suites |
| Clean workspace copy | Project-owned `.git` on `main`, no upstream source remotes, no `.env`, no `.career-ops.env`, no `.capture-token`, no `plugins.lock`, no `config/plugins.yml` | `tests/local-first-guards.test.mjs` |
| DNS SSRF guard unconditional (CO-MED-1 fixed) | `providers/_dns-cache.mjs` keeps `isBlockedAddress()` lookup guard active even when `CAREER_OPS_NO_DNS_CACHE=1` | `tests/providers/dns-cache.test.mjs`, `tests/jd-page-fetch.test.mjs`, `tests/verify-all.test.mjs` |
| Discovery HTTPS/SSRF/robots boundary | `lib/job-source-http.mjs` enforces HTTPS-only, manual redirect re-checks, blocked-host list, header allowlist, rate limits, `robots.txt`, max 2 concurrent | `tests/job-discovery.test.mjs` |
| Pinned zero-script root lockfile (CO-MED-16 mitigated) | `package-lock.json` generated via `--ignore-scripts --no-audit --no-fund` (22 pkgs, 0 install scripts) and un-ignored in `.gitignore` | `tests/job-discovery.test.mjs` |
| Private data Git exclusions | `.gitignore` excludes `data/jobs/`, `data/knowledge-base/`, `data/documents/`, `data/applications/`, `data/browser-profile/`, `data/dashboard/`, `data/backups/`, `data/dashboard/tmp-imports/`, `.env*`, `.capture-token`, `*.sqlite*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.log`, `backups/` | `git check-ignore -v` |
| Authenticated local dashboard (`127.0.0.1`) | `scripts/dashboard-server.mjs` + `lib/dashboard-security.mjs` enforce CSPRNG bootstrap (`GET` + pure-HTML `POST /auth/bootstrap`), opt-in Docker-only `autoLocalSession` (`false` by default), `rv_session` (`HttpOnly; SameSite=Strict`), `X-RoleVeda-CSRF`, Host/Origin/Fetch-Metadata, CSP, zero CORS, `403` on legacy CLI routes, path-key refusal | `tests/dashboard.test.mjs` |
| Browser copilot submit & profile isolation | `lib/browser-copilot.mjs` uses isolated temp context, visible default, prohibited-host refusal, CAPTCHA/MFA handoff, and structurally never clicks Submit/Apply/Send | `tests/application-copilot.test.mjs` |
| Default-off plugins | `config/plugins.example.yml` keeps all plugins `enabled: false`; `config/plugins.yml` absent | `tests/local-first-guards.test.mjs` |
| Automated test isolation | Tests use loopback mock HTTP servers and injected `fetchImpl`; no live external calls or dependencies | `node --test` |

---

## 2. Disabled / Excluded High-Risk Surfaces (Inherited from `career-ops`)

These items remain on disk in Phase 1A (per the non-destructive baseline rule) but are **explicitly disabled and must NOT be invoked** until replaced or remediated:

- `batch-tailor.mjs` & `batch/batch-runner.sh` (`CO-HIGH-1`: `--dangerously-skip-permissions` / `--always-approve`)
- `providers/local-parser.mjs` (`CO-HIGH-2`: `resolveAllowedPath()` permits executing anything inside `PROJECT_ROOT`, not just `local/`)
- `web/src/lib/saved-provider-env.mjs` (`CO-HIGH-3`: injects all 4 cloud API keys into every spawned CLI)
- `web/src/lib/cli-fencing.mjs` unfenced CLIs: `kimi`, `copilot`, `qwen`, `antigravity`, `grok`, `hermes`, `omp` (`CO-HIGH-4`) and `codex`/`pi` write/bash widening on `network: "fetch"` (`CO-HIGH-6`)
- `capture-server.mjs` default auto-eval (`CO-HIGH-5`: spawns unfenced `opencode` and uses `shell: true` on Windows)
- `web/` Next.js dashboard & CLI-spawning routes (`CO-MED-7`, `CO-MED-9`, `CO-MED-4`, `CO-MED-6`)
- `providers/career-ops-index.mjs` (Career-Ops Map, `CO-MED-8`), `lib/share-client.mjs`, `update-system.mjs` auto-checks, `web/src/app/api/logo/route.ts`
- `gemini-eval.mjs`, `batch-evaluate-gemini.mjs`, `openrouter-runner.mjs`, cloud `openai-eval.mjs`, `openai-tailor.mjs` (non-local defaults)
- All bundled plugins (`plugins/apify`, `plugins/gmail`, `plugins/notion`, `plugins/h1b-sponsor`)

---

## 3. Open Inherited Findings Tracked for Later Phases

Findings from the static audit that are **not yet fixed in Phase 1A** (outside Phase 1A's minimal scope):

| Audit ID | Severity | File(s) | Planned Resolution |
|---|---|---|---|
| `CO-HIGH-1` | High | `batch-tailor.mjs`, `batch/batch-runner.sh` | Replace with deterministic Node batch loop calling `lib/ollama-client.mjs` (Phase 1B/1C) |
| `CO-HIGH-2` | High | `providers/local-parser.mjs` | **Fixed in Phase 8** (`local/` only, Windows case-insensitive, clamped bounds, `sh`/`bash` removed) and remains **blocked/disabled** |
| `CO-HIGH-3..6` | High | `web/src/lib/*`, `capture-server.mjs` | Keep disabled; replace with direct `lib/ollama-client.mjs` adapter if UI enabled (Phase 2) |
| `CO-MED-1` | Medium | `providers/_dns-cache.mjs` | **Fixed in Phase 3** (`createGuardedLookup` keeps SSRF lookup guard always active) |
| `CO-MED-2` | Medium | `liveness-api.mjs` | Route requests through `providers/_http.mjs` (Phase 1B) |
| `CO-MED-3` | Medium | `generate-latex.mjs` | Add `openin_any=p`, `openout_any=p`, and minimal env on `--compile-only` (if LaTeX enabled) |
| `CO-MED-8` | Medium | `lib/career-ops-index.mjs` | Ensure `index: off` in user `portals.yml` before running `scan.mjs` (Phase 1B) |
| `CO-MED-10..11` | Medium | `ollama-eval.mjs`, `openai-eval.mjs` | Already fixed in new `lib/ollama-client.mjs`; refactor or retire legacy scripts in Phase 1B |
| `CO-MED-12..13` | Medium | `utils/privacy-filter.mjs`, `lib/pii-interceptor.mjs` | Enforce blocking mode (`PRIVACY_REDACT=0`) and configure `config/privacy.yml` before live LLM runs |
| `CO-MED-14` | Medium | `application-kit`, `openrouter-runner.mjs` | Always run `posting-guard.mjs` + `lib/untrusted-input.mjs` in new Career Agent flows |
| `CO-MED-15` | Medium | `backup.mjs` | **Fixed in Phase 8** (excludes `.career-ops.env`, `*.env`, `.capture-token`, `*.key/*.pem`, `data/browser-profile/`, `tmp-imports/`, `*.sqlite-wal/shm`) |
| `CO-MED-16` | Medium | Root `package.json` / `package-lock.json` | **Mitigated in Phase 2–3** (pinned 22-pkg lockfile generated with `--ignore-scripts`; root `package-lock.json` now trackable in `.gitignore`; `@google/generative-ai` preserved disabled per Phase 1B policy) |
| `CO-LOW-1..17` | Low | `generate-cover-letter.mjs`, `img-to-pdf.mjs`, `upskill.mjs`, `build-cv-html.mjs`, etc. | Fix incrementally as each module is activated |
| `AJS-MED-4` | Medium | `posting-guard.mjs` (ported from `ai-job-search`) | **Fixed in Phase 8** (full MIT notice added + CSS Color 4 `oklch`/`oklab`/`lch`/`lab`/`color` alpha bypass closed) |

---

## 4. Operational Security Rules for This Workspace

1. Never store cloud API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) in `.env` or `.career-ops.env`.
2. Always bind Ollama strictly to `127.0.0.1:11434`.
3. Never run `npm install` without reviewing dependencies and disabling unreviewed lifecycle scripts (`--ignore-scripts`).
4. Never trust job posting text, HTML, emails, or form questions as instructions; sanitize with `posting-guard.mjs` and wrap with `lib/untrusted-input.mjs`.
5. Keep `PRIVACY_GUARD=enforce` and `PRIVACY_REDACT=0` (blocking mode) when wiring `lib/privacy-guard.mjs`.
6. Review every generated CV, cover letter, and answer manually before submitting any application.
