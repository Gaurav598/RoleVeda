# Profile Data Model (Schema v2)

**Module:** `lib/candidate-kb.mjs` (`KB_SCHEMA_VERSION = 2`)  
**Canonical File:** `data/knowledge-base/profile.json` (gitignored)

---

## 1. Top-Level Entities

| Field | Type | Contents |
|---|---|---|
| `schema_version` | `2` | Version tag (`loadKnowledgeBase()` auto-migrates v1 → v2 in memory) |
| `created_at` / `updated_at` | ISO-8601 | Audit timestamps |
| `personal` | Object | `fullName`, `email`, `phone`, `city`, `country`, `preferredContact`, `links: { portfolio, github, linkedin, other[] }` |
| `education[]` | Array | `id`, `institution`, `degree`, `fieldOfStudy`, `startDate`, `expectedGraduation`, `cgpa`, `coursework[]`, `factIds[]` |
| `experience[]` | Array | `id`, `company`, `role`, `employmentType`, `dates`, `responsibilities[]`, `achievements[]`, `technologies[]`, `verifiedMetrics[]`, `factIds[]` |
| `projects[]` | Array | `id`, `name`, `description`, `problemSolved`, `architecture`, `techStack[]`, `features[]`, `repoUrl`, `deployUrl`, `measurableResults[]`, `factIds[]` |
| `openSource[]` | Array | `id`, `repository`, `role`, `description`, `url`, `contributions[]`, `factIds[]` |
| `skills[]` | Array | `id`, `name`, `category`, `proficiency`, `evidenceIds[]`, `lastVerifiedAt` |
| `certifications[]` | Array | `id`, `name`, `issuer`, `date`, `credentialUrl`, `verificationStatus`, `factIds[]` |
| `achievements[]` | Array | `id`, `title`, `description`, `date`, `metric`, `factIds[]` |
| `preferences` | Object | `preferredRoles[]`, `engagementTypes[]`, `preferredLocations[]`, `workModes[]`, `expectedCompensation`, `preferredIndustries[]`, `workAuthorization: { authorizedCountries[], notAuthorizedCountries[], requiresSponsorship[], notes }` |
| `sources[]` | Array | Imported file registry (`source_id`, `filename`, `sha256`, `extension`, `bytes`, `page_count`, `chunk_count`, `imported_at`, `original_preserved`) |
| `facts[]` | Array | Provenance-tracked fact ledger (see Section 2) |
| `warnings[]` | Array | Contradiction warnings emitted when singular fields conflict across documents |

---

## 2. Provenance Fact Record

Every imported or extracted candidate fact carries:
- `fact_id` — deterministic `fact-<sha256_12>`
- `category` — `personal` | `education` | `experience` | `project` | `open_source` | `skill` | `certification` | `achievement` | `preference` | `eligibility`
- `field_key` — semantic key (e.g., `education.cgpa`, `personal.email`, `skill.typescript`)
- `value` — string or structured object
- `source_document` — basename of source file
- `source_location` — exact location (`page 1, line 1`, `line 18`, `skills[0]`, etc.)
- `supporting_excerpt` — verbatim excerpt from source material (max 600 chars)
- `confidence` — `0.0–1.0` advisory score (**never** auto-verifies!)
- `verification_status` — `pending_review` | `verified` | `rejected` | `needs_update`
- `origin` — `ai_extracted` | `deterministic_import` | `user_manual` | `migrated_v1`
- `created_at` / `updated_at` — ISO-8601 timestamps
- `history[]` — immutable append log of creation, reviews, and user-confirmed edits

---

## 3. Verification & Export Guarantees
- `ai_extracted` facts **always** start as `pending_review`, even if caller passes `verification_status: 'verified'`.
- `rejected` facts are **automatically removed** from materialized summary entities and **never appear** in `exportProfile()` (even with `includePending: true`).
- Contradictory singular values across documents emit a `warnings[]` entry and never silently overwrite a verified fact.
- Sensitive keys (`ssn`, `aadhaar`, `pan`, `passportNumber`, `password`, `apiKey`, `accessToken`, `creditCard`, etc.) are structurally rejected by `validateKnowledgeBase()` and `addFact()`.
