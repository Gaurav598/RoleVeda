# AI Application Copilot (Phase 6)

**Status:** Implemented and tested (`tests/application-copilot.test.mjs`, synthetic fixtures + local Chrome smoke test).  
**Primary CLI:** `scripts/apply-cli.mjs`

The AI Application Copilot prepares, validates, reviews, and assists with job applications using the Phase 2 Candidate Knowledge Base, Phase 3 Job Discovery Store, Phase 4 Match Evaluation & Eligibility Engine, and Phase 5 Resume & Document Intelligence Studio. **Final submission is always strictly controlled by the user.**

---

## Key Capabilities

1. **Deterministic Preflight (`lib/application-state.mjs`):** Verifies job availability, duplicate applications, URL/ATS match, verified candidate profile, Phase 4 `not_eligible` veto (never overridable), resume verification status, ATS score, optional/mandatory cover letter, deadline, and missing required answers.
2. **Question Extraction & Normalization (`lib/answer-intelligence.mjs`):** Extracts fields from JSON files or safe DOM inspection, categorizes strictly from visible labels, isolates sensitive demographic fields (`demographic_sensitive`), and refuses to guess salary, notice period, availability, CGPA, university, or authorization facts.
3. **Answer Bank & Local AI Drafting (`lib/answer-intelligence.mjs`):** Reuses approved answers only when underlying verified `fact_id` references remain valid, marks stale answers `outdated`, preserves full edit history, never auto-approves drafts, and uses local `ornith-1.5:9b` (`num_ctx: 8192`, `think: false` default) with unload in `finally`.
4. **Validation Engine:** Enforces required fields, exact character counts (never silently truncates!), email/phone/URL/date/number/option formats, evidence ID verification, and blocking of rejected/outdated/unapproved-sensitive values.
5. **ATS Adapters (`lib/ats-adapters.mjs`):** `greenhouse`, `lever`, `ashby`, `workday` (multi-step manual handoff), and `generic` accessible-form fallback. Refuses `linkedin.com`, `glassdoor.com`, `glassdoor.co.in`, `indeed.com`, `indeed.co.in`, and `naukri.com`.
6. **Safe Browser-Assisted Prefill (`lib/browser-copilot.mjs`):** Uses existing `playwright` + installed system Chrome/Edge (zero downloads), visible by default, isolated temporary context by default, CAPTCHA/MFA/login-wall handoff, explicit approval gate, and structurally **never** clicks Submit/Apply/Send.
7. **Storage, Audit Trail & Follow-ups (`lib/application-store.mjs`):** Atomic JSON stores under gitignored `data/applications/`, append-only `events.jsonl` with secret scrubbing, `applicationAnswersContentHash` reuse, CSV/JSON/Markdown exports, and local follow-up reminders/drafts (`auto_send: false`).

---

## CLI Quick Reference (18 Commands)

```powershell
node scripts/apply-cli.mjs preflight <job-id>
node scripts/apply-cli.mjs prepare <job-id> [--from-file <questions.json>] [--with-ai] [--think]
node scripts/apply-cli.mjs questions <job-id> [--from-file <questions.json>] [--url <url>]
node scripts/apply-cli.mjs answers generate <job-id> [--from-file <questions.json>] [--with-ai] [--think]
node scripts/apply-cli.mjs answers review <app-id>
node scripts/apply-cli.mjs answers approve <app-id|answer-id> [--text <value>]
node scripts/apply-cli.mjs answers edit <answer-id> --text <value>
node scripts/apply-cli.mjs answers reject <answer-id> [--note <text>]
node scripts/apply-cli.mjs documents <job-id>
node scripts/apply-cli.mjs review <app-id> [--approve-prefill]
node scripts/apply-cli.mjs browser open <app-id> [--persistent-consent]
node scripts/apply-cli.mjs browser inspect <app-id> [--url <url>] [--keep-open]
node scripts/apply-cli.mjs browser prefill <app-id> --confirm-prefill [--persistent-consent] [--keep-open]
node scripts/apply-cli.mjs browser status
node scripts/apply-cli.mjs mark-submitted <app-id> --confirm-submitted [--evidence <ref>] [--note <text>]
node scripts/apply-cli.mjs history [<app-id>]
node scripts/apply-cli.mjs followup <app-id> [--days <n>] [--due <YYYY-MM-DD>] [--kind <k>] [--complete <id>] [--dismiss <id>]
node scripts/apply-cli.mjs export <app-id> [--format json|md|csv] [--out <file>]
```

Global flags: `--kb-dir`, `--jobs-dir`, `--docs-dir`, `--apps-dir`, `--profile-dir`, `--json`.

---

## Non-Goals & Deferred Items
- No autonomous submission or bulk multi-application filling.
- No CAPTCHA/MFA/anti-bot solving or bypassing.
- No automatic follow-up email sending (drafts only).
- No access to the user's existing Chrome profile, cookies, saved passwords, or password manager.
- Full web UI dashboard deferred to a later phase.
