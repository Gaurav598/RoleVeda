# Daily Briefing & Smart Task Center (Phase 7)

Implemented deterministically in `buildOverviewAndBriefing()` (`lib/dashboard-analytics.mjs`).

## Included Briefing Signals (Real Local Data Only)
1. New high-relevance opportunities (`excellent_match`, `strong_match`).
2. Approaching application deadlines (next 7 days, only where supplied).
3. Follow-up reminders due within 7 days.
4. Approaching interviews.
5. Applications awaiting user review, prefill approval, or manual submission.
6. Pending candidate facts and unresolved contradiction warnings.
7. Frequently missing required skills across evaluated target jobs.
8. Recent application outcome changes (`submitted_user_confirmed`, `interview`, `offer`, `rejected`, `withdrawn`).

## Smart Task Center
Produces **advisory-only** action cards pointing to the relevant dashboard view. Opening the dashboard never runs job scans, evaluations, model loads, or browser automation automatically.

## Optional Local AI Narrative
Clicking **Summarize with Local AI** sends only aggregated integer counts and the top 5 missing skill names to `ornith-1.5:9b` (`num_ctx: 8192`, `think: false`) with automatic model unload in `finally`.
