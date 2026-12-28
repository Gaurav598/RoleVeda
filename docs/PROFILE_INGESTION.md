# Profile Document Ingestion

**Module:** `lib/profile-ingestion.mjs`  
**Supported Formats:** `.pdf`, `.txt`, `.md`, `.json`, `.yml`, `.yaml`

---

## 1. Safety & Bounds

| Guard | Limit / Behavior |
|---|---|
| Path validation | Rejects null bytes, `..` traversal, symlinks, non-regular files, and escapes outside `--allowed-root` |
| Unsupported types | Rejects `.docx`/`.doc` (export to PDF/MD/TXT), executables, archives, images |
| File size cap | `10 MiB` (`MAX_FILE_BYTES`) |
| PDF extraction | Pure-JS `pdfjs-dist` (`6.5.438`, Apache-2.0) with **`isEvalSupported: false`**, **`useSystemFonts: false`**, sequential page-by-page extraction (max `30` pages, `120,000` chars) — no Poppler binary or shell execution required |
| Chunking | Bounded `4,500`-char chunks (~1,100 tokens; safe inside `num_ctx: 8192` and `nomic-embed-text`'s 2,048 native context) |
| Duplicate detection | SHA-256 content fingerprint in `sources[]`; skips re-import unless `--force` |
| Original preservation | Source files are opened read-only and never modified or deleted |
| Prompt-injection defense | Runs `posting-guard.mjs` + `lib/untrusted-input.mjs` before local Ollama extraction |
| Anti-hallucination gate | Drops any AI-extracted fact whose `supporting_excerpt` is **not** found verbatim (normalized) inside the source chunk; records dropped items in `rejectedHallucinations[]` |

---

## 2. Local AI Extraction Policy
- Uses **`ornith-1.5:9b`** via `lib/ollama-client.mjs` (`num_ctx: 8192`, `think: false` default, `temperature: 0`, `maxConcurrency: 1`, optional `--unload`).
- All AI-extracted facts land in `pending_review` — **human verification is mandatory**.
- Uses `nomic-embed-text:latest` only for optional semantic search (`semanticSearchFacts`), with inputs capped comfortably below 2,048 tokens (`maxChunkChars: 4500`).
- Zero cloud providers, zero coding CLIs, zero browser processes.
