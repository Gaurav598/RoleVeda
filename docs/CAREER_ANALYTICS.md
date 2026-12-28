# Career Analytics (Phase 7)

Implemented in `buildCareerAnalytics()` (`lib/dashboard-analytics.mjs`).

- **Job Pipeline:** Daily discovered counts, evaluated count, strong matches, eligible vs. not eligible vs. needs review, breakdown by source/location/role type.
- **Application Funnel:** `prepared`, `submitted`, `no_response_yet`, `interview`, `offer`, `rejected`, `withdrawn`. Missing statuses are **never** treated as rejections.
- **Conversion Metrics:** `application_to_response`, `response_to_interview`, `interview_to_offer`, and `avg_days_to_response` — **never divides by zero** (returns `rate: null` with explicit `denominator` / sample size).
- **Skill Gap Analytics:** Frequently missing required skills, weak/partial evidence, most requested skills, experience-backed vs. project-only verified skills, learning priorities.
- **Personal Performance:** Application activity, follow-up completion rate, document ATS score trend, interview count.
- **Filters & Export:** `7d`, `30d`, `90d`, `all` plus JSON and formula-neutralized CSV downloads (`neutralizeCsvCell()`).
