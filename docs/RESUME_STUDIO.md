# Career Agent — AI Resume & Document Intelligence Studio

**Status:** Phase 5 Complete  
**CLI:** `scripts/resume-cli.mjs`  
**Config:** `config/resume-studio.json`  
**Modules:** `lib/resume-templates.mjs`, `lib/resume-store.mjs`, `lib/document-verifier.mjs`, `lib/document-quality.mjs`, `lib/resume-studio.mjs`

---

## 1. Capabilities Implemented
1. **Immutable Master Resume** derived strictly from `verification_status === 'verified'` Phase 2 KB facts (`data/documents/master/master-resume.json`, never overwritten for unchanged `profile_version`).
2. **Configurable Resume Variants** (7 default presets: `software-engineer`, `backend-engineer`, `full-stack-engineer`, `platform-infrastructure`, `devops-cloud`, `ai-ml-engineer`, `internship-graduate`) supporting create, edit, clone, section ordering, skill/experience/project selection, template selection, and `max_pages`.
3. **Job-Specific Tailoring** (deterministic-first + optional local `ornith-1.5:9b`, `num_ctx: 8192`, `think: false` default / `think: true` optional, advisory 2nd-pass critique that cannot approve facts, model unloaded in `finally`).
4. **Deterministic Factual Verification Gate** blocking fabricated IDs, pending/rejected facts, hallucinated metrics, project-under-experience, internship-as-full-time, and date mismatches (forces `needs_review`).
5. **Multi-Dimensional Quality & ATS Reports** reusing `verify-ats.mjs` (`auditAts`), `lib/pdf-verify.mjs` (`checkPdfStructure`), and pure-JS `pdfjs-dist` (`inspectPdfBytes`).
6. **Three Single-Column Templates:** `ats-classic`, `modern-professional` (bundled DM Sans & Space Grotesk SIL OFL 1.1 fonts), `technical-engineer`. Zero skill bars, zero layout tables, zero hidden keywords.
7. **Cover Letter Generation & Verification** (concise, evidence-grounded, checks hallucinated metrics, JD copying, and verbatim resume duplication).
8. **Before/After Tailoring Diff & Explanation** (sections retained/reordered, prioritized skills, selected projects, accepted/rejected bullet rewrites with `fact_ids[]`, excluded skills, missing JD skills).
9. **Application Document Pack** (`resume.{json,html,pdf}`, `cover-letter.{json,html,pdf}`, `qa-report.json`, `ats-report.json`, `evidence-manifest.json`, `tailoring-explanation.{json,md}`, `manifest.json`).
10. **Immutable Version History & SHA-256 Backup/Restore.**

---

## 2. Exact Operating Commands

```powershell
node scripts/resume-cli.mjs resume master show
node scripts/resume-cli.mjs resume variant list
node scripts/resume-cli.mjs resume variant create custom-be --role "Backend Engineer" --template technical-engineer --max-pages 1
node scripts/resume-cli.mjs resume variant edit custom-be --skills "Node.js,TypeScript,PostgreSQL"
node scripts/resume-cli.mjs resume variant clone backend-engineer backend-v2

node scripts/resume-cli.mjs resume generate <job_id> --variant backend-engineer --template ats-classic
node scripts/resume-cli.mjs resume generate <job_id> --variant backend-engineer --template modern-professional --with-ai --with-review
node scripts/resume-cli.mjs resume preview <doc_id>
node scripts/resume-cli.mjs resume compare <doc_id>
node scripts/resume-cli.mjs resume verify <doc_id>
node scripts/resume-cli.mjs resume ats-check <doc_id>
node scripts/resume-cli.mjs resume history
node scripts/resume-cli.mjs resume restore <doc_id>@v1

node scripts/resume-cli.mjs cover-letter generate <job_id> --with-ai
node scripts/resume-cli.mjs cover-letter verify <doc_id>

node scripts/resume-cli.mjs documents pack <job_id> --variant backend-engineer
node scripts/resume-cli.mjs documents show <package_id>
node scripts/resume-cli.mjs documents export <package_id> --out data/documents/exports/<slug>

node scripts/resume-cli.mjs backup
node scripts/resume-cli.mjs restore data/documents/backups/<backup-file>.json
```

---

## 3. Export Formats & PDF Runtime
- **Supported:** PDF (via existing `playwright` pointing to **local system Chrome or Edge** — zero browser downloads!), editable HTML, structured JSON, Markdown review/diff reports.
- **Deferred:** DOCX export (explicitly deferred in `config/resume-studio.json` to avoid adding an unnecessary DOCX framework; editable HTML + JSON remain available).
