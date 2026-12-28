# Local Ollama Setup & Machine Baseline

**Verified Date:** 2026-12-28  
**Project:** `D:\Career Jobs\Career Agent`

---

## 1. Verified Host Hardware

| Component | Measured Value |
|---|---|
| Operating System | Microsoft Windows 11 Home Single Language, `10.0.26300` (Build `26300`), 64-bit |
| CPU | AMD Ryzen 7 7840HS w/ Radeon 780M Graphics (8 cores / 16 logical processors, 3801 MHz max, x64) |
| Physical RAM | `15.31 GB` total (`~4.49–5.08 GB` free at baseline) |
| Dedicated GPU | **NVIDIA GeForce RTX 4060 Laptop GPU** — `8,188 MiB` total VRAM (`7,956 MiB` free at idle; driver `621.14`) |
| Integrated GPU | AMD Radeon 780M Graphics (512 MB reported adapter RAM, driver `31.0.14070.6001`) |
| Disk Free | `C:` `100.36 GB` / `182.70 GB` · `D:` `240.90 GB` / `292.97 GB` |
| Node.js | `v26.15.1` |
| Ollama | `0.40.25` — reachable at `http://127.0.0.1:11434` |

*(Note: Windows WMI `Win32_VideoController.AdapterRAM` truncates dedicated VRAM to 4 GB; `nvidia-smi` reports the true 8,188 MiB.)*

---

## 2. Installed Local Models & Hardware Suitability

No models were downloaded during Phase 1B.

| Model | Architecture | Params (Total) | Quant | File Size | Capabilities | Vision | Advertised Ctx | Suitability on RTX 4060 (8 GB VRAM / 15.3 GB RAM) |
|---|---|---:|---|---:|---|---:|---:|---|
| **`ornith-1.5:9b`** | `qwen35` | 8.95B (+456M mmproj) | `Q4_K_M` | **6.101 GB** | `tools, thinking, completion, vision` | Yes (`qwen3vl_merger`) | 262,144 | **Good (Primary Candidate)** — loads `6.40 GB` total (`5.59 GB` VRAM / `~0.81 GB` RAM) at `num_ctx: 8192`. |
| **`nanbeige/Nanbeige4.3-3B:q4_k_m`** | `nanbeige` | 4.17B | `Q4_K_M` | **2.602 GB** | `tools, thinking, completion` | No | 524,288 | **Excellent Fit (Auxiliary Only)** — loads `4.03 GB` 100% in VRAM at `num_ctx: 8192`, ~43–50 tok/s. |
| **`nomic-embed-text:latest`** | `nomic-bert` | 136.7M | `F16` | **0.255 GB** | `embedding` only | No | 2,048 (native) | **Excellent Fit (Embeddings)** — loads `323.7 MB` 100% in VRAM; 768-dim vectors. |
| **`inkling-2-mini:latest`** | `inkling2_loop` (MoE: 128 experts / 8 active) | 26.07B (+318M mmproj) | `IQ4_NL` | **17.713 GB** | `completion, vision, tools, thinking` | Yes (`inkling2v`) | 1,048,576 | **NOT Suitable — Skipped.** All 17.71 GB of weights must reside in memory regardless of ~5B active params; exceeds 8 GB VRAM and 15.31 GB total RAM (~4.5 GB free). |

---

## 3. Running Local Checks & Benchmarks

All scripts use strictly loopback HTTP (`http://127.0.0.1:11434`), zero cloud keys, and synthetic/fictional prompts only:

```powershell
# Phase 1A + 1B automated unit/policy tests (no Ollama required)
node --test tests/ollama-client.test.mjs tests/provider-policy.test.mjs

# Live smoke test of lib/ollama-client.mjs + embedding validation
node scripts/benchmark-local-models.mjs --smoke --embed

# Sequential generation benchmark (num_ctx=8192, bounded output, auto-unloads)
node scripts/benchmark-local-models.mjs --bench ornith-1.5:9b
node scripts/benchmark-local-models.mjs --bench nanbeige/Nanbeige4.3-3B:q4_k_m
```

---

## 4. Operational Notes for This Laptop

1. **Sequential model loading:** Keep only one generative model loaded at a time (send `keep_alive: 0` when switching). `ornith-1.5:9b` (`5.59 GB` VRAM) and `nomic-embed-text:latest` (`0.32 GB` VRAM) can coexist comfortably inside 8 GB VRAM; `ornith-1.5:9b` + `nanbeige` together will overflow VRAM.
2. **Keep `num_ctx` right-sized:** Do **not** configure 128K–256K context windows on an 8 GB GPU—use `num_ctx: 8192` for compact structured passes (and test `16384` only when actually needed and VRAM headroom permits).
3. **Thinking-model behavior:** Both `ornith-1.5:9b` and `nanbeige/Nanbeige4.3-3B:q4_k_m` declare `thinking` capability. For Phase 1C, expose an explicit `think` toggle in `lib/ollama-client.mjs` so simple extraction uses `think: false` (fast, deterministic) while reasoning tasks (eligibility, evidence matching) can selectively enable `think: true` with bounded `num_predict`.
4. **Embedding context limit:** Although `nomic-embed-text:latest` shows `parameters: num_ctx 8192`, Ollama loaded it at its native `context_length: 2048` (`nomic-bert.context_length = 2048`). Chunk long JDs/CVs under ~1,500 tokens before embedding.
5. **Security posture:** Ensure Ollama binds strictly to `127.0.0.1:11434` (never `0.0.0.0`).
