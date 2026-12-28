# RoleVeda — Architecture

**Status:** RoleVeda — Phases 1A–8 Complete  
**Primary Base:** `career-ops-hq/career-ops` v2.0.0 (project-owned local Git repo on `main`, `origin` = user repo; zero upstream source remotes)  
**Reference Repository:** `ai-job-search-dev/ai-job-search` (read-only design reference)

---

## 1. Architectural Boundaries

RoleVeda enforces a strict separation between **deterministic local code**, **explicitly authorized job discovery**, and **local-only LLM inference**:

```mermaid
flowchart TD
  subgraph LOCAL["Local Machine — RoleVeda (Phases 1A–8)"]
    subgraph ACTIVE["Active & Tested Modules"]
      OC["lib/ollama-client.mjs + lib/provider-policy.mjs (loopback-only, 8K ctx, max 1 req)"]
      EVAL["lib/eval-schemas.mjs + lib/job-evaluator.mjs + scripts/run-local-eval.mjs"]
      KB["lib/candidate-kb.mjs + lib/profile-ingestion.mjs + scripts/profile-cli.mjs"]
      DISC["lib/job-*.mjs + scripts/jobs-cli.mjs (registry, HTTPS/SSRF/robots, Schema v1, dedup, node:sqlite)"]
      APP["lib/application-*.mjs, lib/answer-intelligence.mjs, lib/ats-adapters.mjs, lib/browser-copilot.mjs, scripts/apply-cli.mjs"]
      UI["scripts/dashboard-server.mjs + lib/dashboard-*.mjs + dashboard-ui/* (127.0.0.1 authenticated SPA, zero CLI spawn)"]
      GUARD["posting-guard.mjs + lib/untrusted-input.mjs + providers/_dns-cache.mjs (CO-MED-1 fixed)"]
    end
    subgraph DISABLED["Explicitly Disabled / Excluded Surfaces"]
      DIS["web/, batch-tailor, batch-runner, remote cloud LLM providers, unfenced CLIs, local-parser, career-ops Map, plugins, logo proxy, auto-updater"]
    end
  end

  OLLAMA["Local Ollama Server (http://127.0.0.1:11434)"]
  BOARDS["Reviewed Enabled Job Sources (arbeitnow, jobicy)"]

  OC <-->|"HTTP /api/tags, /api/chat, /api/embed ONLY"| OLLAMA
  KB -.->|"Verified preference facts ONLY (zero PII)"| DISC
  DISC -->|"HTTPS GET only, robots.txt + SSRF/DNS guarded"| BOARDS
  DISC --> GUARD
  DISC -->|"Canonical JSON + derived node:sqlite"| STORE[("data/jobs/ (gitignored)")]
  KB -->|"Atomic JSON + SHA-256 backups"| KBSTORE[("data/knowledge-base/ (gitignored)")]
```

### Hard Invariants
1. **Zero LLM-to-tool coupling:** Ollama receives prompts and returns text or JSON only. It has no bash, filesystem, browser, or network tool access.
2. **No cloud LLM calls or fallback:** `lib/ollama-client.mjs` cannot contact non-loopback hosts, cannot follow HTTP redirects, never reads `process.env`, and never retries on another provider or model.
3. **Discovery ≠ Inference:** Phase 3 job discovery (`lib/job-source-http.mjs`) runs deterministically with zero GPU/LLM usage, passes through `posting-guard.mjs`, enforces HTTPS + SSRF/DNS + `robots.txt` checks, and never transmits CV/profile data or LLM prompts.
4. **Files remain canonical:** Both Phase 2 (`data/knowledge-base/profile.json`) and Phase 3 (`data/jobs/normalized/jobs.json`) keep canonical JSON files on disk; `data/jobs/state/jobs-index.sqlite` (via built-in `node:sqlite`) is strictly a rebuildable derived index.
5. **Verified facts only:** Pending, rejected, or `needs_update` candidate facts never enter exports, evaluation profiles, or search profiles.
6. **Human-in-the-loop submission:** No automatic application submission exists.

---

## 2. Local Ollama Inference Boundary (`lib/ollama-client.mjs`)

- **Dependencies:** Zero external packages (pure Node.js built-ins; runs on bare Node `>=22.19.0 || >=23.4.0`).
- **Default Endpoint:** `http://127.0.0.1:11434` (only exact loopback hostnames `127.0.0.1`, `localhost`, and `[::1]` over `http:`).
- **Allowed Paths:** Strictly `/api/tags` (`GET`), `/api/chat` (`POST`), and `/api/embed` (`POST`). Rejects `/v1/*`, `/api/generate`, query strings, fragments, backslashes, percent-encoding, `..` traversal, and embedded credentials.
- **Hardware Guardrails:** `num_ctx: 8192` default, single-flight mutex (`maxConcurrency: 1`), explicit `think` flag (`false` default), `keepAlive`/unload support, and bounded transient retries (max 2) on local connection/5xx/CUDA drops only.
- **Redirect Protection:** Sets `redirect: 'error'` on every `fetch` AND explicitly checks `300 <= status <= 399` in case a custom `fetchImpl` returns a 3xx response directly.
- **Response Bounding:** Checks declared `Content-Length` upfront and enforces streaming byte counters (`maxResponseBytes`, default 16 MiB) plus per-line NDJSON byte caps (`maxRecordBytes`, default 1 MiB) using strict UTF-8 decoding (`fatal: true`).
- **Timeouts:** Configurable `timeoutMs` (default 300,000 ms for `/api/chat`, 60,000 ms for `/api/embed`, 5,000 ms for `/api/tags`) via `AbortSignal.timeout`.
- **Structured Output:** Supports `format: 'json'` or a plain JSON Schema object, strict JSON parsing, and an optional caller-supplied `validateJson` hook.
- **Tool-Call Blocking:** Rejects outbound `tools`, `tool_choice`, `functions`, and `role: 'tool'` messages, and rejects inbound `message.tool_calls`.
- **Coexistence with Privacy Guard:** Exposes an optional `assertAllowed(endpoint, serializedBody)` hook so higher layers can wire `lib/privacy-guard.mjs` without forcing `js-yaml` into `lib/ollama-client.mjs`.
- **Explicit Error Taxonomy (`OllamaClientError` / `OLLAMA_ERROR_CODES`):**
  `OLLAMA_INVALID_CONFIG`, `OLLAMA_NON_LOOPBACK_HOST`, `OLLAMA_UNEXPECTED_SCHEME`, `OLLAMA_UNEXPECTED_PATH`, `OLLAMA_REDIRECT_BLOCKED`, `OLLAMA_CONNECTION_FAILED`, `OLLAMA_TIMEOUT`, `OLLAMA_HTTP_ERROR`, `OLLAMA_MODEL_NOT_FOUND`, `OLLAMA_API_ERROR`, `OLLAMA_INVALID_JSON`, `OLLAMA_SCHEMA_VALIDATION_ERROR`, `OLLAMA_RESPONSE_TOO_LARGE`, `OLLAMA_UNSUPPORTED_TOOL_CALL`, `OLLAMA_INCOMPLETE_RESPONSE`, `OLLAMA_EMPTY_RESPONSE`, `OLLAMA_PRIVACY_BLOCKED`.
- **Coexistence with `ollama-eval.mjs`:** Legacy `ollama-eval.mjs` was preserved untouched. Active RoleVeda workflows use compact structured prompts via `lib/ollama-client.mjs` instead of the oversized inherited `modes/oferta.md` prompt.
- **Windows Native vs. Docker:** Native Windows (`Start RoleVeda.vbs` / `npm.cmd run dashboard`) connects directly to host Ollama (`127.0.0.1:11434`, RTX 4060 GPU) and Chrome PDF/Copilot. Optional Docker (`docker-compose.roleveda.yml`) isolates container loopback from host Ollama and runs non-AI workflows only.

---

## 3. Reused `career-ops` Components (Preserved for Phase 1B+)

Copied cleanly into this workspace (not yet modified or executed in Phase 1A):
- **Ingestion & SSRF layer:** `scan.mjs`, `providers/*.mjs` (209 providers + 32 `_*.mjs` helpers), `fetch-jd.mjs`, `lib/jd-page-fetch.mjs`, `browser-extract.mjs`, `archive-posting.mjs`, `lib/egress-proxy.mjs`, `lib/hardened-chromium.mjs`, `robots-check.mjs`, `linkedin-import.mjs`, `linkedin-join.mjs`.
- **Sanitization & privacy:** `posting-guard.mjs`, `lib/untrusted-input.mjs`, `lib/privacy-guard.mjs`, `lib/llm-outbound.mjs`, `lib/pii-interceptor.mjs`, `pii-workspace.mjs`, `privacy-status.mjs`.
- **Matching & verification:** `keyword-match.mjs`, `jd-skill-gap.mjs`, `jd-similarity.mjs`, `prescore.mjs`, `verify-cv-facts.mjs`, `verify-ats.mjs`, `verify-pdf.mjs`, `verify-all.mjs`, `cv-voice.mjs`, `cv-title-check.mjs`, `career-profile.mjs`, `writing-profile.mjs`.
- **Document generation:** `build-cv-html.mjs`, `generate-pdf.mjs`, `generate-cover-letter.mjs`, `build-cv-latex.mjs`, `generate-latex.mjs`, `templates/`, `fonts/`.
- **Tracking, Q&A, interview & analytics:** `tracker.mjs`, `merge-tracker.mjs`, `add-entry.mjs`, `dedup-tracker.mjs`, `normalize-statuses.mjs`, `reconcile-pipeline.mjs`, `verify-pipeline.mjs`, `application-answers.mjs`, `application-artifacts.mjs`, `ats-payload.mjs`, `prepare-application.mjs`, `contacts.mjs`, `paste-reply.mjs`, `outcome.mjs`, `followup-cadence.mjs`, `close-stale.mjs`, `calibrate.mjs`, `analyze-patterns.mjs`, `weekly-digest.mjs`, `match-star.mjs`, `story-provenance-check.mjs`, `interview-jd-terms.mjs`, `ics-interview.mjs`, `plan-ics.mjs`, `panelist-roles.mjs`, `debrief-sync.mjs`, `negotiation-roi.mjs`, `all-in-comp.mjs`, `upskill.mjs`.
- **Optional local TUI:** `dashboard/` (Go Bubble Tea TUI, zero `net/http` usage).
- **Existing tests & evals:** `tests/` (auto-discovered suites + Playwright visual regression specs), `evals/`.

*Note: Large inherited directories (including `web/`, `employers/`, `plugins/`, and legacy evaluators) were preserved rather than deleted in Phase 1A so nothing is removed prematurely, but they are explicitly inactive.*

---

## 4. `ai-job-search` Concepts Reserved for Future Adaptation (Not Copied in Phase 1A)

Read-only reference concepts slated for independent reimplementation/adaptation in Phase 1B/1C:
1. **`posting_guard.py` parity enhancements:** `<style>`-class gaps, extra CSS units/colors, leetspeak digit folding, ASCII tag/variation smuggling checks.
2. **`job_key.py` canonical key scheme:** `_LATIN_FOLD` + SHA-1 disambiguated slugs + non-Latin job-ID fallback.
3. **`rank_state.py` exact state machine:** Decimal `Fraction` weighted scoring, `unreachable` retry policy (3 attempts ≥48h), deadline expiry sweeps, `prior_outcome` markers.
4. **Explicit pre-score eligibility gates (`04-job-evaluation.md`):** Work authorization hard-stop, permit timing (`until` expiry), language gate (job condition vs. ad language), 6-ATS host verification.
5. **Drafter-reviewer QA & Echo Traps (`10-echo-traps.md`):** Separate critique pass verifying 3-source factual union, banned voice words, and 5+ word JD lifts.
6. **PDF geometry & ATS date checks (`verify_layout.py`, `--ascii-dates`):** Poppler `-bbox` hole/orphan/thin-page/footer-collision detection and en-dash date-range warnings.
7. **Application Q&A UX (`08-application-forms.md`):** Hard character-limit counters and dates quick-reference.
8. **`/upskill` near-miss weighting:** `(100 - score)/100` weighting formula and report diffing.
9. **Static offline HTML report pattern (`html_report.py`):** Optional zero-server alternative to `web/`.
10. **CI security-invariant philosophy (`security_guards.py`):** Expanded in `tests/local-first-guards.test.mjs` as new phases add code.
