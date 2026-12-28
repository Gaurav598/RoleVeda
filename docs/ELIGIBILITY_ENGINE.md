# Career Agent — Deterministic Hard Eligibility Engine

**Implementation:** `lib/eligibility-engine.mjs`  
**Config:** `config/matching.json` (`eligibility_rules`)

---

## 1. Check States & Overall Outcomes

Each condition produces:
- `result_state`: `passed` | `failed` | `unverified`
- Fields: `requirement`, `requirement_type`, `required_value`, `candidate_evidence`, `evidence_ids`, `explanation`, `source_reference`

Overall outcome priority:
1. `insufficient_profile_data` — verified candidate profile below `min_verified_facts` or lacking substantive facts.
2. `not_eligible` — at least one explicit deterministic hard requirement has `result_state: "failed"`. **Locked veto: local AI can never override it.**
3. `needs_review` — zero failures, but one or more important requirements (`work_authorization`, `education`, `experience_min`, `graduation_year`, `required_qualifications`) remain `unverified`.
4. `eligible` — all applicable hard requirements satisfied.

---

## 2. Evaluated Conditions
| Rule Type | Config Toggle | Logic |
|---|---|---|
| `education` | `enforce_education` | Compares degree rank (`associate/diploma < bachelor < master < phd`); missing candidate degree → `unverified`. |
| `graduation_year` | `enforce_graduation_window` | Checks batch/graduation window stated in JD against verified graduation year; missing year → `unverified`. |
| `experience_min` | always on | Compares verified years vs. explicit JD minimum; missing years → `unverified`. |
| `experience_max` | `enforce_experience_max` | Compares verified years vs. explicit JD ceiling. |
| `employment_type` | `enforce_employment_type` | Matches `internship` / `full_time` / etc. against verified preference; missing preference → `unverified`. |
| `work_mode` | `enforce_location_constraints` | Matches `remote` / `hybrid` / `onsite` against verified preference. |
| `location` | `enforce_location_constraints` | Checks onsite/hybrid city/country compatibility (missing match marked `unverified` to confirm relocation willingness). |
| `work_authorization` | `require_work_auth_match_when_stated` | Checks region auth & `"no visa sponsorship"` statements strictly against verified `eligibility` facts; absent info → `unverified`, never assumed. |
| `required_qualifications` | always on | Notes absence of profile skill evidence as `unverified` — absence is never treated as proof the candidate lacks a skill. |
