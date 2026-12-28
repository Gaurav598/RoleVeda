# Career Agent — Resume Generation & Tailoring Pipeline

**Implementation:** `lib/resume-studio.mjs`, `lib/resume-templates.mjs`

1. **Source load:** Load verified Knowledge Base facts → `buildMasterResume()` (never mutates existing `master-resume.json` for identical `profile_version`).
2. **Variant & template selection:** Load configurable variant (or default `software-engineer`) and template (`ats-classic`, `modern-professional`, `technical-engineer`).
3. **Deterministic tailoring:**
   - Prioritize verified skills matching job required/preferred skills + variant priority skills (cap 16; log excluded skills & reasons).
   - Prioritize relevant experiences & top 4 projects (projects never move into Work Experience; internships stay tagged `Internship`).
   - Generate truthful deterministic summary with `fact_ids[]`.
4. **Optional local AI rewriting (`--with-ai`):**
   - Calls `ornith-1.5:9b` (`num_ctx: 8192`, `max_output_tokens: 2048`, `think: false` default / `think: true` when requested, `temperature: 0.2`, loopback-only).
   - Job description is sanitized with `posting-guard.mjs` and wrapped via `lib/untrusted-input.mjs`.
   - Every AI-rewritten bullet/summary passes `verifyResumeDocument()` individually; any rejected rewrite automatically falls back to the truthful source wording and records `accepted: false` + error code in `diff-report.json`.
   - Optional `--with-review` runs an advisory writing critique pass (`cannot_approve_facts: true`).
   - `unloadModel()` always runs inside `finally`.
5. **Mandatory verification & quality scoring:** `verifyResumeDocument()` + `renderResumeHtml()` + sequential Chrome/Edge PDF render (`renderHtmlToPdfBuffer`) + `analyzeResumeQuality()`.
6. **Before/after diff & immutable snapshot:** Persists `diff-report.{json,md}`, `evidence-manifest.json`, `review.md`, and `history/<doc-id>/v<N>.json`.
