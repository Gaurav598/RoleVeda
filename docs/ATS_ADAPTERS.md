# ATS Adapters (Phase 6)

Implemented in `lib/ats-adapters.mjs`, reusing `atsVendorOf()` from `ats-vendor.mjs`.

---

## Supported & Tested Adapters

| Adapter ID | Host Detection | Multi-step | Notes |
|---|---|---|---|
| `greenhouse` | `*.greenhouse.io` | No | Selector hints for `#first_name`, `#last_name`, `#email`, `#phone`, resume file input. Tested via local synthetic Greenhouse form. |
| `lever` | `*.lever.co` | No | Selector hints for `name`, `email`, `phone`, `location`, `urls[GitHub]`, `urls[Portfolio]`/`urls[LinkedIn]`, `resume`. Unit-tested detection & hints. |
| `ashby` | `*.ashbyhq.com` | No | Selector hints for `_systemfield_name`, `_systemfield_email`, `_systemfield_resume`. Unit-tested detection & hints. |
| `workday` | `*.myworkdayjobs.com` | Yes (`multi_step: true`) | Selector hints for `data-automation-id` fields; multi-step portals require manual step-by-step progression. Unit-tested detection & hints. |
| `generic` | Any allowed HTTPS form (or loopback synthetic test form) | No | Accessible-label fallback using `label[for]`, wrapping `<label>`, `aria-labelledby`, `aria-label`, `fieldset > legend`. |

> **Honesty note:** Only `greenhouse` has been exercised live against a local synthetic HTML fixture (`test-fixtures/applications/synthetic-form-greenhouse.html`). Live remote ATS portals were **not** contacted or submitted during Phase 6 testing; `lever`, `ashby`, and `workday` adapter detection and selector hints are unit-tested only.

---

## Prohibited Automation Hosts

`assertAutomationUrlAllowed()` explicitly refuses:
- `linkedin.com`
- `glassdoor.com` / `glassdoor.co.in`
- `indeed.com` / `indeed.co.in`
- `naukri.com`

Remote URLs must use `https:`. Plain `http:` is permitted solely for loopback (`127.0.0.1`, `localhost`, `[::1]`) synthetic test forms.
