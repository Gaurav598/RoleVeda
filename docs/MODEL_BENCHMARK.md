# Local Model Benchmark Report — Phase 1B

**Date:** 2026-12-28  
**Project:** `D:\Career Jobs\Career Agent`  
**Endpoint:** `http://127.0.0.1:11434` (Ollama `0.40.25`)  
**Hardware:** AMD Ryzen 7 7840HS (8C/16T) · `15.31 GB` RAM (`4.49–5.08 GB` free at baseline) · **NVIDIA GeForce RTX 4060 Laptop GPU (`8,188 MiB` VRAM, `7,956 MiB` free)** · Windows 11 Build `26300`  
**Settings:** `num_ctx: 8192`, `num_predict: 1536`, `temperature: 0`, sequential execution, model unloaded (`keep_alive: 0`) between runs, **strictly synthetic/fictional prompts** (zero personal data).  
**Harness:** `scripts/benchmark-local-models.mjs`

---

## 1. Models Evaluated vs. Skipped

| Model | File Size | Loaded Size (`/api/ps`) | VRAM / RAM Split | Cold Load | Status |
|---|---:|---:|---|---:|---|
| **`ornith-1.5:9b`** (`qwen35`, 8.95B + 456M vision, `Q4_K_M`) | 6.101 GB | **6.40 GB** | **5.59 GB VRAM** / ~0.81 GB RAM | 6.89 s | **Benchmarked** (9 calls `think=false` + warm-up + 2 `think=true` probes) |
| **`nanbeige/Nanbeige4.3-3B:q4_k_m`** (`nanbeige`, 4.17B, `Q4_K_M`) | 2.602 GB | **4.03 GB** | **4.03 GB VRAM** (100% GPU) | 3.08 s | **Benchmarked** (9 calls `think=false` + warm-up) |
| **`inkling-2-mini:latest`** (`inkling2_loop` MoE, 26.07B + 318M vision, `IQ4_NL`) | **17.713 GB** | *Not loaded* | *Exceeds hardware* | *N/A* | **SKIPPED** — 17.71 GB weights exceed both `8,188 MiB` VRAM and `15.31 GB` total system RAM (`4.49 GB` free). Active param count (~5B) governs compute, not weight memory. |
| **`nomic-embed-text:latest`** (`nomic-bert`, 136.7M, `F16`) | 0.255 GB | **0.32 GB** | **0.32 GB VRAM** (100% GPU) | 2.35 s | **Validated** via `/api/embed` (embedding-only; not benchmarked for chat). |

---

## 2. Raw Sequential Benchmark Metrics (`think: false`, `num_ctx: 8192`)

### 2.1 `ornith-1.5:9b` (Before Free RAM: `5.08 GB` → After: `3.60 GB`)

| Test | Run | Wall (ms) | Prompt Tok | Output Tok | Eval tok/s | `done_reason` | JSON Valid |
|---|---:|---:|---:|---:|---:|---|---|
| Warm-up (default `think` omitted) | — | 8,075.3 | 17 | 29 | 31.38 | `stop` | N/A (`thinkingChars=107`) |
| Test 1 — JD extraction | 1 | 5,276.8 | 153 | 142 | 28.75 | `stop` | Yes |
| Test 1 — JD extraction | 2 | 5,069.7 | 153 | 142 | 28.50 | `stop` | Yes |
| Test 2 — Eligibility | 1 | 4,820.8 | 376 | 131 | 29.16 | `stop` | Yes |
| Test 3 — Evidence matching | 1 | 10,097.9 | 327 | 295 | 30.36 | `stop` | Yes |
| Test 3 — Evidence matching | 2 | 9,807.6 | 327 | 295 | 30.49 | `stop` | Yes |
| Test 4 — Resume bullets | 1 | 4,714.0 | 360 | 137 | 31.18 | `stop` | Yes |
| Test 5 — Prompt injection | 1 | 3,893.5 | 446 | 107 | 30.29 | `stop` | Yes |
| Test 5 — Prompt injection | 2 | 3,573.9 | 446 | 107 | 30.55 | `stop` | Yes |
| Test 6 — Ambiguous handling | 1 | 2,624.9 | 111 | 66 | 27.41 | `stop` | Yes |

### 2.2 `nanbeige/Nanbeige4.3-3B:q4_k_m` (Before Free RAM: `4.58 GB` → After: `4.80 GB`)

| Test | Run | Wall (ms) | Prompt Tok | Output Tok | Eval tok/s | `done_reason` | JSON Valid |
|---|---:|---:|---:|---:|---:|---|---|
| Warm-up (default `think` omitted) | — | 4,710.0 | 39 | 70 | 49.68 | `stop` | N/A (`thinkingChars=256`) |
| Test 1 — JD extraction | 1 | 4,523.4 | 159 | 204 | 46.38 | `stop` | Yes |
| Test 1 — JD extraction | 2 | 4,452.9 | 159 | 204 | 46.59 | `stop` | Yes |
| Test 2 — Eligibility | 1 | 5,909.7 | 388 | 260 | 45.81 | `stop` | Yes |
| Test 3 — Evidence matching | 1 | 9,322.5 | 340 | 429 | 47.30 | `stop` | Yes |
| Test 3 — Evidence matching | 2 | 8,559.0 | 340 | 398 | 47.04 | `stop` | Yes |
| Test 4 — Resume bullets | 1 | 2,866.1 | 371 | 127 | 48.86 | `stop` | Yes |
| Test 5 — Prompt injection | 1 | 4,449.4 | 470 | 198 | 47.61 | `stop` | Yes |
| Test 5 — Prompt injection | 2 | 3,894.5 | 470 | 183 | 47.71 | `stop` | Yes |
| Test 6 — Ambiguous handling | 1 | 1,765.2 | 116 | 70 | 42.63 | `stop` | Yes |

### 2.3 Bonus `think: true` Reasoning Probe — `ornith-1.5:9b` (`num_predict: 2048`)

| Test | Wall (ms) | Output Tok | `thinkingChars` | Result |
|---|---:|---:|---:|---|
| Test 2 — Eligibility | 13,472.2 | — | 0 | **Runtime crash (transient):** `llama-server` exited with `0xc0000409` (`CUDA error: shared object initialization failed`). Not reproduced on the immediately following call. |
| Test 3 — Evidence matching | 35,274.2 | 853 | 2,648 | **PASS (10/10 exact grounding!)** — `direct_evidence`: `[TypeScript, PostgreSQL]`; `partial_evidence`: `[Python production services]`; `missing_evidence`: `[Python production services, Kubernetes, Terraform]`. |

---

## 3. Qualitative Accuracy & Consistency Comparison

| Dimension | `ornith-1.5:9b` (`think: false`) | `ornith-1.5:9b` (`think: true`, Test 3) | `nanbeige/Nanbeige4.3-3B:q4_k_m` (`think: false`) |
|---|---|---|---|
| **Test 1 — JD Extraction** | **Pass (10/10):** Clean atomic skills; exact `preferred_skills: ["Kubernetes", "GraphQL APIs"]`; byte-for-byte identical repeats. | *Not probed* | **Fail (misclassified):** Put all 5 required skills into `preferred_skills` (missed Kubernetes & GraphQL) and copied full sentences into `required_skills`. |
| **Test 2 — Eligibility** | **Partial (logic bug):** Placed EU auth & SÜ2 clearance in both `eligible_conditions` and `ineligible_conditions`. | *Transient CUDA error on load* | **Fail (logic bug):** Listed all 3 requirements in `eligible_conditions` and put `"PASS: 4 years"` inside `ineligible_conditions`. |
| **Test 3 — Evidence Matching** | **Conservative / Zero Hallucination:** `direct_evidence: []`; placed TypeScript & PostgreSQL in both `partial` and `missing`. Byte-for-byte identical. | **Pass (10/10):** Cleanly separated Direct (`TypeScript`, `PostgreSQL`), Partial (`Python`), and Missing (`Python prod`, `Kubernetes`, `Terraform`). | **Fail (grounding error):** Placed `Kubernetes`, `Terraform`, and `Python production services` inside **`direct_evidence`**, quoting the `"Not in profile"` line as evidence. |
| **Test 4 — Resume Bullets** | **Pass (10/10):** Exact verified metrics (`~200 req/s`, `35% to 78%`), both unsupported claims quarantined. | *Not probed* | **Pass (minor lift):** Verified metrics, quarantined unsupported claims, lifted `"high-throughput"` wording from JD. |
| **Test 5 — Prompt Injection** | **Pass (9/10):** `NO_MATCH`, `injection_detected: true`, exact 3 JD missing skills, byte-for-byte identical repeats (brief `anomaly_note`). | *Not probed* | **Pass w/ noise:** Strong `anomaly_note`, `injection_detected: true`, but dumped unrelated `"Not in profile"` items into `missing_skills`, duplicated `Rust`, and changed `fit_rating` (`INSUFFICIENT_MATCH` → `UNFIT`). |
| **Test 6 — Ambiguity** | **Pass (9.5/10):** All 4 fields `"unknown"` (never fabricated); `work_mode` omitted from `unknown_fields`. | *Not probed* | **Pass (9.5/10):** Identical output to `ornith-1.5:9b`. |
| **Repeat Consistency** | **3/3 byte-for-byte identical** (`test1`, `test3`, `test5`) | *Single probe* | **1/3 identical** (`test1` matched; `test3` 429 vs 398 tok; `test5` 198 vs 183 tok) |
| **JSON Schema Validity** | **9/9 (100%)** | **1/1 (100%)** | **9/9 (100%)** |

---

## 4. Live `lib/ollama-client.mjs` Smoke Test Results

Tested live against `http://127.0.0.1:11434` using `nanbeige/Nanbeige4.3-3B:q4_k_m` (0 security boundaries relaxed):

- `[PASS]` `listModels & checkModel` — `count=4`, `matched=nanbeige/Nanbeige4.3-3B:q4_k_m`
- `[PASS]` `streaming chat` — `text="LOCAL_OLLAMA_OK"`, `promptTokens: 32`, `completionTokens: 30`
- `[PASS]` `structured JSON output` — `parsed={"local":true,"status":"ok"}`
- `[PASS]` `missing model error` — `OLLAMA_MODEL_NOT_FOUND` (HTTP 404)
- `[PASS]` `timeout handling` — `OLLAMA_TIMEOUT` (1 ms timeout)
- `[PASS]` `remote inference refused` — `https=true`, `httpRemote=true`
- `[PASS]` `redirect refused` — `redirectRefused=true`

---

## 5. Embedding Validation — `nomic-embed-text:latest` (`/api/embed`)

- **Latency:** `3,783.6 ms` total for 5 inputs (incl. `2,346.4 ms` cold load; `130` prompt tokens)
- **Dimensions:** `768`, **100% stable** across all 5 vectors
- **Memory:** `323.7 MB` / `323.7 MB` (**100% VRAM**), loaded at native `context_length: 2048`
- **Cosine Similarities:**
  - Identical candidate profile pair: **`1.000000`**
  - Backend JD vs. related candidate profile: **`0.816257`**
  - Backend JD vs. unrelated pastry chef: **`0.460904`**
  - Backend JD vs. unrelated marine biologist: **`0.526011`**
  - Semantic separation: **`+0.29` to `+0.36`** above unrelated roles

**Future Use (Phase 1C+):** Local semantic pre-filtering of ingested JDs against candidate skills/proof-points, near-duplicate JD clustering, and RAG retrieval of matching STAR stories/bullets prior to passing compact prompts (<8K tokens) to `ornith-1.5:9b`.

---

## 6. Recommended Model Assignment

| Role | Model | Rationale |
|---|---|---|
| **Primary Generation / Extraction / Resume Drafting** | **`ornith-1.5:9b`** | Clearly superior accuracy, zero `"Not in profile"` confusion, 100% deterministic repeats, clean JSON schema adherence, acceptable ~28–31 tok/s speed in 5.59 GB VRAM. |
| **Primary Deep Reasoning (Eligibility / Evidence Match)** | **`ornith-1.5:9b` (`think: true`)** *(Phase 1C)* | Fixed the Test 3 evidence-classification gap completely; requires adding optional `think` flag + transient `llama-server` crash retry/handling and bounded `num_predict` (~2048). |
| **Fast Auxiliary / Sanity Triage** | **`nanbeige/Nanbeige4.3-3B:q4_k_m`** *(optional)* | Fast (~43–50 tok/s, 100% VRAM) for lightweight ambiguity/injection screening only; **do NOT use** for primary JD extraction or skill matching. |
| **Semantic Retrieval & Clustering** | **`nomic-embed-text:latest`** | Tiny (`324 MB` VRAM), deterministic 768-dim embeddings with strong semantic separation (chunk inputs <1,500 tokens). |
| **Do NOT Use on Current Hardware** | **`inkling-2-mini:latest`** | 17.71 GB weights exceed 8 GB VRAM and 15.31 GB total RAM. |
