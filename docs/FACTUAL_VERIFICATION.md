# Career Agent — Factual Verification Gates

**Implementation:** `lib/document-verifier.mjs`

Every generated resume and cover letter MUST pass deterministic verification before receiving `status: "verified"`. Any error forces `status: "needs_review"`.

## Enforced Checks
| Code | Severity | Behavior |
|---|---|---|
| `MISSING_FACT_ID` | error | Rejects claims lacking verified `fact_ids[]`. |
| `INVALID_OR_UNVERIFIED_FACT_ID` | error | Rejects fake, `pending_review`, `rejected`, or `needs_update` fact IDs. |
| `HALLUCINATED_METRIC` | error | Extracts percentages, currency (`$`, `₹`), multipliers (`x`), `ms`, user/request/team counts and blocks any metric absent verbatim from cited verified facts. |
| `PROJECT_AS_EXPERIENCE` | error | Blocks placing personal project facts under `Work Experience`. |
| `INTERNSHIP_AS_FULLTIME` | error | Blocks rewriting internship facts as full-time roles. |
| `DATE_MISMATCH` | error | Blocks years in entry date spans absent from cited verified facts. |
| `DUPLICATE_BULLET` | warning | Flags near-duplicate bullets (Jaccard similarity ≥`0.80`). |
| `REPEATED_VERB` | warning | Flags leading action verbs repeated 3+ times. |
| `JD_COPY_OVERLAP` | warning | Flags verbatim 6-word overlaps with the job description. |
| `RESUME_DUPLICATION` | warning | Flags cover-letter 8-word verbatim lifts from the resume. |
| `GENERIC_PHRASE` | warning | Flags forbidden AI filler (`"hardworking and passionate"`, `"rockstar"`, `"synergy"`, etc.). |

An optional second LLM critique pass (`--with-review`) evaluates clarity/conciseness only and is hardcoded `advisory_only: true, cannot_approve_facts: true`.
