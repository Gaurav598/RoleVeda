# Answer Intelligence & Reusable Answer Bank (Phase 6)

Implemented in `lib/answer-intelligence.mjs`.

---

## Question Categorization & Trust Rules

- Labels are categorized strictly from visible question text (`original_label`), never raw HTML `name`/`id` attributes alone.
- **Demographic / sensitive fields** (`race`, `ethnicity`, `gender`, `pronouns`, `veteran`, `disability`, `religion`, `marital status`, `date of birth`, `age`, `caste`, `passport`, `aadhaar`, `ssn`) are tagged `demographic_sensitive` and **never** inferred, auto-approved, or auto-selected.
- **High-risk factual/preference fields** (`salary_expectations`, `notice_period`, `availability_date`, `relocation_preference`, `cgpa`, `university`) always return `requires_user_input` unless supplied explicitly by the user or a verified fact (never invented by LLM).
- **Verified deterministic lookup** resolves `full_name`, `first_name`, `last_name`, `email`, `phone`, `location`, `github_link`, `portfolio_link`, `degree`, `graduation_date`, `skills`, `work_authorization`, and `sponsorship_required` solely from `verification_status === "verified"` KB facts.

---

## Reusable Answer Bank Lifecycle

States: `draft`, `pending_review`, `approved`, `outdated`, `rejected`.

- **No auto-approval:** Newly generated AI or draft answers are forced to `pending_review`.
- **Exact meaning matching:** Reuse requires matching both `category` AND `questionSignature` (normalized SHA-256 of the exact label), preventing subtly different questions from colliding.
- **Freshness check:** Before reusing an `approved` answer, every cited `evidence_fact_id` must still exist in the verified KB projection; otherwise the record is flagged `outdated` and withheld.
- **Non-destructive edits:** Editing an `approved` answer transitions it back to `pending_review` and appends to `history[]` instead of silently overwriting prior approval.

---

## Local AI Subjective Drafting

- Uses `ornith-1.5:9b` via `lib/ollama-client.mjs` with `num_ctx: 8192`, `think: false` (default; `--think` opt-in), `temperature: 0.2`, `maxTokens: 512`, and strict JSON schema (`{ answer, evidence_fact_ids }`).
- Sanitizes job descriptions via `posting-guard.mjs` and wraps them in `untrustedInput()`.
- Drops any cited `fact_id` not present in `candidate.verified_fact_map`.
- Always calls `unloadModel()` in `finally`. On local Ollama failure/timeout, retains a deterministic grounded fallback draft with zero cloud fallback.

---

## Validation Engine (`validateAnswerForField`)

Checks:
1. Rejected / outdated answer refusal (`ANSWER_REJECTED`, `ANSWER_OUTDATED`).
2. Unapproved sensitive field refusal (`SENSITIVE_FIELD_UNAPPROVED`).
3. Required non-empty check (`REQUIRED_EMPTY`).
4. Exact character count including spaces and punctuation — **never silently truncates** (`CHAR_LIMIT_EXCEEDED`, `CHAR_LIMIT_BELOW_MIN`).
5. Format checks (`email`, `phone`, `url`, `date`, `number`, `select`/`radio` options).
6. Verified evidence ID check (`INVALID_EVIDENCE_ID`).
