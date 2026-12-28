# Career Agent — Document Versioning & Recovery

**Implementation:** `lib/resume-store.mjs`  
**Local Storage (gitignored):** `data/documents/`

- `data/documents/master/master-resume.json` — Immutable master snapshot per `profile_version`.
- `data/documents/variants/<variant-id>.json` — Variant configs with incrementing `version`.
- `data/documents/generated/<doc-id>/` — Latest rendered bundle (`resume.{json,html,pdf}`, `qa-report.json`, `ats-report.json`, `diff-report.{json,md}`, `evidence-manifest.json`, `review.md`).
- `data/documents/history/<doc-id>/v<N>.json` — Append-only immutable version snapshots (`resume history`, `resume restore <doc-id>@v<N>` creates a new version `v<N+1>` without destroying older snapshots!).
- `data/documents/packages/<package-id>/` — Complete job-specific application packs.
- `data/documents/backups/documents-backup-<timestamp>.json` + `.sha256` sidecar — Verified backup and checksum-checked recovery (`backup` / `restore`).
