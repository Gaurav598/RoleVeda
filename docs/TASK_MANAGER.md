# In-Process Task Manager (Phase 7)

Implemented in `lib/dashboard-tasks.mjs` (persisted at gitignored `data/dashboard/tasks.json`).

- **States:** `pending`, `running`, `completed`, `failed`, `cancelled`.
- **Single-flight AI lock:** Only **one** generative AI task (`isAi: true`) can run at a time; concurrent attempts return HTTP `409` (`AI_BUSY`).
- **Safe cancellation:** `POST /api/tasks/:id/cancel` aborts the task's `AbortController` and marks state `cancelled` (never `completed`).
- **Crash/restart recovery:** On startup or clean shutdown, any task left in `running`/`pending` is transitioned to `failed` (`"Interrupted by server restart."` / `"Interrupted by server shutdown."`).
- **Retention:** Bounded to the 100 most recent tasks. No Redis, PostgreSQL, or external worker required.
