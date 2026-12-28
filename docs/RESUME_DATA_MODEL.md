# Career Agent — Resume & Document Data Model

**Storage Root:** `data/documents/` (gitignored via `.gitignore:314`)  
**Config:** `config/resume-studio.json`

---

## 1. Master Resume (`master/master-resume.json`)
Derived strictly from `verification_status === 'verified'` Phase 2 KB facts. Fields:
- `schema_version`, `kind: "master_resume"`, `immutable: true`, `profile_version`
- `verified_fact_count`, `excluded_fact_counts` (`pending_review`, `rejected`, `needs_update`)
- `header` (`name`, `headline`, `contact: { location, email, phone, links }`)
- `section_order` (`summary`, `skills`, `experience`, `projects`, `education`, `open_source`, `certifications`, `achievements`)
- `sections` — every entry/skill/bullet carries `fact_ids[]` referencing verified KB facts.

## 2. Resume Variant (`variants/<variant-id>.json`)
`variant_id`, `name`, `target_role`, `template_id`, `max_pages`, `section_order`, `priority_skills`, `selected_experience_ids`, `selected_project_ids`, `version`, `created_at`, `updated_at`, optional `cloned_from`.

## 3. Tailored Resume (`generated/<doc-id>/resume.json`)
Includes `doc_id`, `job_id`, `target_company`, `target_title`, `profile_version`, `variant_id`, `variant_version`, `template_id`, `template_version`, `prompt_version`, `scoring_version`, `status` (`verified` | `needs_review`), `header`, `section_order`, `sections`, `generated_at`.

## 4. Application Document Pack (`packages/<package-id>/`)
- `manifest.json` (job/profile/scoring/template/prompt versions, `overall_status`: `ready_for_human_review` | `needs_review`, export flags)
- `resume.{json,html,pdf}`, `cover-letter.{json,html,pdf}`
- `qa-report.json`, `ats-report.json`, `evidence-manifest.json`
- `tailoring-explanation.{json,md}`
