# Profile Privacy & Backup Guarantees

## 1. Private Local-Only Storage
- Canonical Knowledge Base lives at `data/knowledge-base/profile.json` and backups at `data/knowledge-base/backups/`.
- All private files remain excluded by `.gitignore`:
  - `data/knowledge-base/profile.json`
  - `data/knowledge-base/backups/*`
  - `documents/cv/*`
  - `.env`, `.career-ops.env`
  (Verified automatically by `tests/candidate-kb.test.mjs` using `git check-ignore`.)
- Atomic writes write to a sibling `.tmp` file (`mode: 0o600` on POSIX, best-effort on Windows) and rename into place; symlinks are refused on both read and write.
- Note on Windows: `chmod(0o600)` does not configure NTFS ACLs — keep the user account private and store backups on encrypted local storage if moving off-device.

## 2. Data Minimization
- `validateKnowledgeBase()` and `addFact()` explicitly **forbid** storing government IDs, passwords, API keys, tokens, bank accounts, or credit cards (`ssn`, `aadhaar`, `pan`, `passportNumber`, `driverLicense`, `nationalId`, `taxId`, `password`, `apiKey`, `accessToken`, `refreshToken`, `bankAccount`, `creditCard`).

## 3. Backup & Tamper-Evident Recovery
- `backupKnowledgeBase()` writes a timestamped JSON snapshot plus a `.sha256` checksum sidecar.
- `restoreKnowledgeBaseBackup()` verifies the SHA-256 digest (when sidecar exists) and validates Schema v2 before atomically replacing `profile.json`. Tampered backups are refused (`KB_BACKUP_CHECKSUM_MISMATCH`).

## 4. Zero External Data Transmission
- Document parsing (`pdfjs-dist` pure JS), validation, review, backup, and export run 100% locally.
- Optional AI fact extraction and semantic search communicate strictly with local loopback Ollama (`http://127.0.0.1:11434`).
