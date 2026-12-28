# Performance & Memory Budget

**Target Host:** Windows 11 · AMD Ryzen 7 7840HS (8C/16T) · `15.31 GB` RAM · **NVIDIA RTX 4060 Laptop GPU (`8,188 MiB` VRAM)**  
**Runtime:** Native Windows Ollama `0.40.25` + Node.js `v26.15.1` (no Docker, no PostgreSQL, no Redis).

---

## 1. Hard Limits Enforced in Code

| Limit | Enforced Value | Where Enforced |
|---|---|---|
| Default context window | **`8,192` tokens** | `lib/ollama-client.mjs` (`DEFAULT_OLLAMA_NUM_CTX`), `config/ai-providers.json` |
| Concurrent LLM/embed calls | **`1`** (single-flight semaphore) | `lib/ollama-client.mjs` (`maxConcurrency: 1`) |
| Loaded generation models | **1 at a time** (explicit `keep_alive: 0` / `unloadModel()`) | `lib/ollama-client.mjs`, `scripts/run-local-eval.mjs --unload` |
| Max JD input length | `24,000` chars (`min: 40`) | `lib/job-evaluator.mjs` (`MAX_JD_CHARS`) |
| Max embed input length | `6,000` chars per item (safe under 2,048 native ctx) | `lib/ollama-client.mjs` (`DEFAULT_MAX_EMBED_INPUT_CHARS`) |
| Max response size | `16 MiB` total / `1 MiB` per NDJSON record | `lib/ollama-client.mjs` |
| Default Stage B output cap | `1,536` tokens (`2,048` used for `think: true` live run) | `lib/job-evaluator.mjs`, `scripts/run-local-eval.mjs` |
| Bounded retries | Max `2` (default `1` on idempotent local failures only) | `lib/ollama-client.mjs` (`MAX_ALLOWED_RETRIES`) |
| Excluded oversized models | `inkling-2-mini:latest` (17.71 GB) | `config/ai-providers.json`, `lib/provider-policy.mjs` |

---

## 2. Measured Resource Consumption (Actual Host Runs)

| Run | Model | `num_ctx` | Loaded Size (`/api/ps`) | VRAM Used (`nvidia-smi` / `/api/ps`) | Free System RAM (Before → Loaded → After Unload) | Prompt / Output Tok | Wall Latency |
|---|---|---:|---:|---|---|---|---:|
| Phase 1B Bench (`think=false`) | `ornith-1.5:9b` | 8,192 | 6.40 GB | 5.59 GB VRAM (`/api/ps`) | 5.08 GB → 3.60 GB (after run) | 111–446 / 66–295 | 2.6–10.1 s (cold load 6.9 s) |
| **Phase 1C E2E (`think=true`)** | **`ornith-1.5:9b`** | **8,192** | **5.96 GiB** | **6,329 MiB (`nvidia-smi`) / 5.21 GiB (`/api/ps`)** | **2.62 GB → 1.58 GB → 1.98 GB** | **782 / 1,315** (2,292 think chars) | **53.3 s** (cold load + reasoning) |
| Phase 1B Bench (`think=false`) | `nanbeige/Nanbeige4.3-3B:q4_k_m` | 8,192 | 4.03 GB | 4.03 GB VRAM (100% GPU) | 4.58 GB → 4.80 GB | 116–470 / 70–429 | 1.8–9.3 s (cold load 3.1 s) |
| Phase 1B Embed | `nomic-embed-text:latest` | 2,048 native | 0.32 GB | 0.32 GB VRAM (100% GPU) | — | 130 (5 inputs) | 3.78 s (cold load 2.35 s) |

*Note on OS free RAM:* With ~2.6 GB free RAM at Phase 1C start, Windows still had **1.58 GB free RAM** and **1,628 MiB free VRAM** while running `ornith-1.5:9b` at `num_ctx: 8192`. Increasing `num_ctx` beyond `16384` or loading a second generation model simultaneously risks GPU/RAM spill and OOM crashes.

---

## 3. Prompt-Size Savings vs. Legacy Evaluator

- Legacy `ollama-eval.mjs` (`modes/oferta.md` + `modes/_shared.md` + profile + JD): **~36,000–45,000+ prompt tokens** (hard-exits at default 32K context).
- Phase 1C compact two-stage evaluator (`lib/job-evaluator.mjs`): **`782` prompt tokens** measured — **>46× smaller**, running comfortably inside `num_ctx: 8192` on an 8 GB laptop GPU.

---

## 4. Storage Strategy
- Local flat files (`reports/*.json`, `reports/*.md`) are canonical; `node:sqlite` (`data/applications.db`, built into Node 22+) is the derived index when needed in later phases.
- **No** Docker, **no** PostgreSQL, **no** Redis.
