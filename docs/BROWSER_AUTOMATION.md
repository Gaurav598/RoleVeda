# Browser-Assisted Automation (Phase 6)

Implemented in `lib/browser-copilot.mjs` using existing `playwright` (`1.65.2`) pointing at installed system Chrome or Edge via `findLocalBrowserExecutable()`. **Zero browser binaries are downloaded.**

---

## Default Operating Mode

- **Visible window (`headless: false`)** by default for all remote URLs. Headless execution is permitted **only** when `headlessForLocalTest: true` AND the target hostname is loopback (`127.0.0.1`, `localhost`, `[::1]`) for synthetic automated tests.
- **Isolated temporary context** by default (incognito-style ephemeral context with `acceptDownloads: false`).
- **Optional persistent session:** Requires explicit `--persistent-consent` / `persistentConsent: true` and uses the dedicated directory `data/browser-profile/` (outside Git). Never reads, copies, or touches the user's real Chrome profile, cookies, or saved passwords.
- **Single active session:** Enforced in-memory so only one application runs at a time (no unattended bulk automation).

---

## Browser Launch Flags

`--disable-background-networking`, `--disable-extensions`, `--disable-sync`, `--no-first-run`, `--no-default-browser-check`, `--disable-default-apps`.

---

## Safe Inspection, Prefill & Human Handoff

1. **`inspectForm()`** executes a pure read-only DOM snapshot (`domInspectScript`) extracting accessible labels (`label[for]`, wrapping `<label>`, `aria-labelledby`, `aria-label`, `fieldset > legend`), control types, `maxlength`, `required`, `<option>` labels, `iframe[src]`, password input presence, and visible text snippet. It never runs page-provided JavaScript.
2. **Immediate handoff:** If `detectAccessRestriction()` flags a CAPTCHA iframe, anti-bot challenge, MFA/OTP gate, or login wall/password input, inspection and prefill stop immediately and return `status: "handoff_required"`.
3. **`prefillForm()`** requires BOTH `userApprovedPrefill: true` AND `appState === "approved_for_prefill"`. It re-validates every field (refusing rejected, outdated, invalid, or unapproved sensitive fields) and restricts file uploads strictly to verified `.pdf` files inside `data/documents/`.
4. **Structural submit block:** `prefillForm()` excludes `submit`, `button`, `reset`, `image`, `hidden`, and `password` elements both at mapping time and live before interaction, and contains zero click calls targeting Submit/Apply/Send controls.
5. **Status tracking:** Writes non-secret state to `data/applications/browser-status.json` (no cookies, tokens, or passwords).
