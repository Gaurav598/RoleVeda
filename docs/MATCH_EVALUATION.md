# Career Agent — Local AI Semantic Evaluation & Evidence Validation

**Implementation:** `lib/semantic-matcher.mjs`  
**Transport:** `lib/ollama-client.mjs` (`http://127.0.0.1:11434`, loopback-only, zero tools, no cloud fallback)  
**Policy:** `config/ai-providers.json` + `lib/provider-policy.mjs` (`inkling-2-mini:latest` blocked)

---

## 1. Role of Local AI in Phase 4
`ornith-1.5:9b` (`num_ctx: 8192`, `maxConcurrency: 1`, `temperature: 0`, `think: false` default / `think: true` for complex ambiguity) assists with:
- Semantic equivalence between requirements and verified candidate facts.
- Relevant project evidence identification.
- Skill-gap notes and concise matching rationale.

**Local AI does NOT:**
- Choose the final numeric `match_score`.
- Override a deterministic `not_eligible` failure.
- Read `pending_review`, `rejected`, or `needs_update` candidate facts.
- Receive the legacy ~100 KB `modes/oferta.md` prompt.

---

## 2. Independent Output Validation
Every LLM JSON response must pass:
1. **Schema check** (`SEMANTIC_MATCH_JSON_SCHEMA` + `validateSemanticMatchSchema`).
2. **Citation check** (`validateSemanticMatchEvidence`):
   - Every `evidence_id` / `fact_id` must exist in `candidate.verified_fact_map`.
   - Unknown/fabricated/pending/rejected IDs are removed and logged in `rejected_claims[]`.
   - Any `direct`/`related`/`partial` claim left with zero valid citations is downgraded to `unverified`.
3. **Years-of-experience check:** Flags any numeric experience claim exceeding verified candidate years.
4. **Eligibility contradiction guard:** Blocks and annotates any rationale claiming an explicitly `not_eligible` job is eligible.
5. **Prompt-injection guard:** `posting-guard.mjs` + `lib/untrusted-input.mjs` sanitize and wrap posting text; flagged payloads force `injection_detected: true`.

---

## 3. Optional Embedding Retrieval (`nomic-embed-text:latest`)
- Chunk texts are strictly capped at `<= 4,500` chars (~1,500 tokens, safely below the 2,048-token native context).
- Batched in groups of 8 to respect 16 GB RAM / 8 GB VRAM.
- Outputs are tagged `advisory_only: true` and are never treated as factual proof or used to bypass eligibility checks.
- For small candidate KBs (<50 facts), deterministic retrieval is sufficient without loading the embedding model.
