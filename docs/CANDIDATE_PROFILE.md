# Candidate Profile & Knowledge Base — Usage Guide

**CLI:** `scripts/profile-cli.mjs`  
**Storage:** `data/knowledge-base/profile.json` (local-only, gitignored)  
**Modules:** `lib/candidate-kb.mjs`, `lib/profile-ingestion.mjs`

---

## 1. Quick Start (Synthetic Example)

```powershell
# 1. Create an empty local Knowledge Base (use --kb-dir for an isolated test directory)
node scripts/profile-cli.mjs init

# 2. Import a resume deterministically (zero LLM)
node scripts/profile-cli.mjs import test-fixtures/local-eval/synthetic-resume.md

# 3. Import with local Ollama fact extraction (ornith-1.5:9b, think: false, num_ctx: 8192)
node scripts/profile-cli.mjs import test-fixtures/local-eval/synthetic-resume.md --with-ai --force --unload

# 4. List facts awaiting human review (with source document, location, excerpt, confidence)
node scripts/profile-cli.mjs pending

# 5. Approve, edit, or reject facts
node scripts/profile-cli.mjs verify <fact_id> --note "Confirmed"
node scripts/profile-cli.mjs edit <fact_id> --value "TypeScript (ES2024)" --status verified --note "Updated detail"
node scripts/profile-cli.mjs reject <fact_id> --note "Outdated claim"

# 6. View completeness, contradictions, and source documents
node scripts/profile-cli.mjs validate
node scripts/profile-cli.mjs sources

# 7. Export verified-only profile (rejected facts NEVER included)
node scripts/profile-cli.mjs export --format json --out data/knowledge-base/export.json
node scripts/profile-cli.mjs export --format evaluator --years 4 --out data/knowledge-base/evaluator-profile.json

# 8. SHA-256 verified backup and restore
node scripts/profile-cli.mjs backup
node scripts/profile-cli.mjs restore data/knowledge-base/backups/<backup-file>.json

# 9. Optional local semantic search over verified facts (nomic-embed-text:latest)
node scripts/profile-cli.mjs search "PostgreSQL database indexing" --top-k 5
```

---

## 2. Coexistence With Existing Modules
- Existing `career-profile.mjs` (`data/career-profile.yml` v1) remains intact on disk.
- `migrateV1ToV2()` in `lib/candidate-kb.mjs` upgrades v1 YAML profiles into Schema v2 while preserving `verified` vs. `pending_review` states.
- `toEvaluatorProfile()` bridges verified Knowledge Base facts directly into Phase 1C's `lib/job-evaluator.mjs`.
