# Application Copilot Security Model (Phase 6)

---

## Enforced Controls

| Threat | Mitigation | Verified In |
|---|---|---|
| Autonomous / accidental application submission | No `.click()` on Submit/Apply/Send; state machine requires `userConfirmed: true` or `confirmationEvidenceRef` | `tests/application-copilot.test.mjs` (live Chrome readback `submit_count === 0`) |
| Unapproved autofill | `browser prefill` refuses without `--confirm-prefill` + state `approved_for_prefill` | `tests/application-copilot.test.mjs` |
| Existing Chrome profile / cookie theft | Isolated temporary context by default; optional persistent context limited to gitignored `data/browser-profile/` | `lib/browser-copilot.mjs` |
| Token/password/cookie leakage in logs | `stripSensitiveKeys()` scrubs sensitive keys before writing JSON, JSONL, or reports | `tests/application-copilot.test.mjs` |
| CAPTCHA / MFA / anti-bot bypass | `detectAccessRestriction()` halts and returns `handoff_required` | Live Chrome test on `synthetic-form-captcha.html` |
| Prohibited job-board automation | `PROHIBITED_AUTOMATION_HOSTS` blocks LinkedIn, Glassdoor, Indeed, Naukri | `tests/application-copilot.test.mjs` |
| Prompt injection in job descriptions | `guardPosting()` + `untrustedInput()` isolate JD text during local AI answer drafting | `lib/answer-intelligence.mjs` |
| Hallucinated facts or silent truncation | Fact-ID verification drops unverified IDs; `CHAR_LIMIT_EXCEEDED` fails explicitly with exact count | `tests/application-copilot.test.mjs` |
| Sensitive demographic inference | `demographic_sensitive` never inferred, auto-approved, or filled without explicit approval | Live Chrome test skips `race_ethnicity` |
| Unsafe/unverified file upload | `assertSafeAttachmentPath()` enforces `.pdf` inside `data/documents/`, non-symlink, `attachment_verified === true` | `lib/browser-copilot.mjs` |
| Phase 4 eligibility bypass | `not_eligible` veto locks preflight and blocks `--approve-prefill` | `tests/application-copilot.test.mjs` |
| Duplicate submission / crash retry | `DUPLICATE_APPLICATION` guard + `POTENTIALLY_SUBMITTED_BLOCK` requiring manual portal check | `tests/application-copilot.test.mjs` |
| Auto-emailing follow-ups | `auto_send: false`; draft messages stored locally only | `tests/application-copilot.test.mjs` |
| Private data committed to Git | `.gitignore` excludes `data/applications/` and `data/browser-profile/` | `git check-ignore -v` |
