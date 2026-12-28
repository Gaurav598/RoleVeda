# Application Data Model (Phase 6)

All Phase 6 runtime records live under `data/applications/` (explicitly ignored in `.gitignore`). Optional consented persistent browser storage lives under `data/browser-profile/` (also gitignored).

---

## Directory Layout

```
data/applications/
  applications.json        # Canonical application records & tracker fields
  answer-bank.json         # Reusable answers with approval history & fact IDs
  events.jsonl             # Append-only audit log (secret keys stripped)
  followups.json           # Local follow-up reminders & message drafts (auto_send: false)
  browser-status.json      # Safe non-secret active browser status summary
  reports/<app-id>.json    # Machine-readable preflight & review snapshot
  reports/<app-id>.md      # Human-readable review worksheet
```

All writes use temp-file + rename atomic replacement with Windows `EPERM`/`EBUSY` retry, root containment (`assertInsideApps`), and symlink refusal (`lstatSync`).

---

## Application Record (`applications.json`)

| Field | Type | Notes |
|---|---|---|
| `application_id` | string | Deterministic `app_<sha256-12>` derived from `job_id` |
| `job_id` | string | Phase 3 job record ID (duplicate-protected for submitted states) |
| `company`, `job_title` | string | Employer & role title |
| `application_url` | string | Target application URL |
| `ats_provider` | string | `greenhouse \| lever \| ashby \| workday \| generic` |
| `state` | string | One of 13 lifecycle states (`docs/APPLICATION_STATE_MACHINE.md`) |
| `preflight_outcome` | string \| null | `ready \| ready_with_warnings \| needs_user_input \| not_eligible \| already_applied \| job_unavailable` |
| `submitted_at` | ISO string \| null | Populated only on explicit user-confirmed submission |
| `resume_package_id` | string \| null | Phase 5 application package ID |
| `resume_doc_id` | string \| null | Phase 5 resume document ID (must be `verified` to attach) |
| `cover_letter_doc_id` | string \| null | Phase 5 cover letter ID if attached |
| `answer_bank_refs` | string[] | Linked `answer_id` references |
| `answers_content_hash` | string \| null | `sha256:<hex>` computed via reused `application-answers.mjs` |
| `fields` | Question[] | Normalized inspected/imported form fields |
| `followup_date` | string \| null | Next reminder date (`YYYY-MM-DD`) |
| `confirmation_evidence_ref` | string \| null | Optional user-supplied confirmation receipt/ID |
| `potentially_submitted` | boolean | Crash-recovery guard preventing blind retry |
| `last_failure_reason` | string \| null | Bounded failure note |
| `created_at`, `updated_at` | ISO string | Timestamps |

---

## Secret Stripping Policy

`stripSensitiveKeys()` recursively removes keys matching `cookie`, `cookies`, `set-cookie`, `password`, `passwd`, `secret`, `token`, `access_token`, `refresh_token`, `id_token`, `authorization`, `api_key`, `apikey`, `session_token`, and `csrf` before writing `applications.json`, `answer-bank.json`, `events.jsonl`, or `reports/*.json`.
