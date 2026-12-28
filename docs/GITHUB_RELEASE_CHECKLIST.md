# RoleVeda — GitHub Checklist

**Repository:** `https://github.com/Gaurav598/RoleVeda.git` (branch: `main`)  
**Policy:** Never commit or push automatically; run these checks before pushing.

---

## 1. `.gitignore` Privacy & Lockfile Verification
Verify with `git check-ignore -v`:
- **Must be IGNORED:** `.env`, `.env.local`, `.career-ops.env`, `.capture-token`, `data/knowledge-base/`, `data/jobs/`, `data/jds/`, `data/output/`, `data/documents/`, `data/applications/`, `data/browser-profile/`, `data/dashboard/`, `data/backups/`, `data/interview-prep/`, `*.sqlite`, `*.sqlite-wal`, `*.sqlite-shm`, `*.sqlite-journal`, `*.bak*`, `*.tmp*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.log`, `backups/`, `config/plugins.yml`, `node_modules/`.
- **Must be TRACKABLE (NOT ignored):** `package-lock.json` (`!package-lock.json`), `web/package-lock.json` (`!web/package-lock.json`), `config/job-sources.yml`, `config/job-search-profile.example.yml`, `config/ai-providers.json`, `test-fixtures/**`, `docs/**`, `assets/**`, `NOTICE`, `LICENSE`, `TRADEMARK.md`, `employers/LICENSE`, `employers/THIRD_PARTY_NOTICES.md`.

---

## 2. Pre-Commit Checks
1. Syntax check all new/modified `.mjs` files (`node --check`).
2. Run RoleVeda test suites (`ollama-client`, `provider-policy`, `local-first-guards`, `local-eval-workflow`, `candidate-kb`, `job-discovery`, `job-matching`, `resume-studio`, `application-copilot`, `dashboard`, `v1-release`).
3. Run `git diff --check` (whitespace / conflict markers).
4. Inspect `git status --short` for unexpected runtime data, temp files, PDFs, or CVs.
5. Scan candidate files for secret patterns (never print secret values).
6. Verify `git remote -v` lists only `https://github.com/Gaurav598/RoleVeda.git` and no upstream source repository (`career-ops-hq`, `santifer`, `ai-job-search-dev`, `MadsLorentzen`).
7. Ensure no personal CVs, resumes, or `data/` files are staged.

---

## 3. Safe-to-Commit vs. Intentionally Excluded
- **Safe to commit:** `lib/*.mjs`, `providers/_dns-cache.mjs`, `providers/local-parser.mjs`, `posting-guard.mjs`, `backup.mjs`, `scripts/*.mjs`, `dashboard-ui/*`, `assets/*`, `Start RoleVeda.vbs`, `Stop RoleVeda.bat`, `start-roleveda.ps1`, `Dockerfile.roleveda`, `docker-compose.roleveda.yml`, `config/*.{json,yml}`, `docs/*.md`, `tests/*.test.mjs`, `test-fixtures/**`, `package.json`, `package-lock.json`, `.gitignore`, `README.md`, `NOTICE`, preserved `LICENSE`/`TRADEMARK.md`/`employers/`/font notices.
- **Intentionally excluded (local-only, gitignored):** `.env*`, `.career-ops.env`, `.capture-token`, `data/knowledge-base/`, `data/jobs/`, `data/documents/`, `data/applications/`, `data/browser-profile/`, `data/dashboard/`, `data/backups/`, personal CVs/resumes/PDFs/reports, SQLite databases, backups, temp files, logs, `*.pfx`, `*.p12`, `node_modules/`.
- **Visibility Gate:** Earlier check on 2026-12-28 (when named `Gaurav598/Career-Jobs`) returned `private: false, visibility: "public"`. Verify visibility of `Gaurav598/RoleVeda` before pushing (`gh repo view Gaurav598/RoleVeda --json name,visibility,defaultBranchRef`).
