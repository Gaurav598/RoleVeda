# Career Agent — Job Discovery Security Model

**Primary Modules:** `providers/_dns-cache.mjs`, `providers/_ip-guard.mjs`, `lib/job-source-http.mjs`, `posting-guard.mjs`, `robots-check.mjs`

---

## 1. CO-MED-1 Remediation (DNS SSRF Guard Bypass Fixed)
- **Previous defect:** Setting `CAREER_OPS_NO_DNS_CACHE=1` skipped patching `dns.lookup` entirely in `providers/_dns-cache.mjs`, disabling the connect-time `isBlockedAddress()` SSRF guard.
- **Fix applied (Phase 3):** Extracted `guardLookupCallback()` and `createGuardedLookup()` in [providers/_dns-cache.mjs](file:///D:/Career%20Jobs/Career%20Agent/providers/_dns-cache.mjs). Setting `CAREER_OPS_NO_DNS_CACHE=1` now disables **memoization and pacing only** (`dnsCacheEnabled() === false`); the connect-time SSRF `isBlockedAddress()` lookup guard stays **unconditionally installed** (`dnsLookupPatched() === true`).
- **Verification:**
  - `tests/providers/dns-cache.test.mjs` asserts `dnsLookupPatched() === true && dnsCacheEnabled() === false` under `CAREER_OPS_NO_DNS_CACHE=1`.
  - `tests/jd-page-fetch.test.mjs` (`113/113`) passes.
  - `tests/verify-all.test.mjs` confirms `--links` keeps the SSRF guard active under `CAREER_OPS_NO_DNS_CACHE=1` while still failing closed under untrusted `NODE_USE_ENV_PROXY=1`.

---

## 2. Outbound Discovery Controls (`lib/job-source-http.mjs`)
| Control | Behavior |
|---|---|
| Scheme & credentials | HTTPS-only by default; rejects `http://`, `file://`, embedded `user:pass@`, and HTTPS→HTTP redirect downgrades (`HTTPS_DOWNGRADE_BLOCKED`) |
| SSRF literal & DNS checks | Rejects `localhost`, loopback (`127.0.0.0/8`, `::1`), RFC1918, link-local / cloud metadata (`169.254.169.254`), CGNAT, multicast, IPv4-mapped/NAT64/6to4/Teredo/ISATAP, and bare public IPs via `isBlockedAddress()` + `isPublicNamedHost()` + live `dns/promises.lookup` + connect-time `dns.lookup` guard |
| Redirect validation | Manual redirect handling (`redirect: 'manual'`, max 5 hops); every hop re-runs URL, scheme downgrade, DNS, blocked-host, and `robots.txt` checks |
| Blocked scraping hosts | Blocks `linkedin.com`, `glassdoor.com`, `glassdoor.co.in`, `indeed.com`, `indeed.co.in`, `naukri.com`, `mcp.career-ops.org`, `themuse.com` (+ subdomains) |
| `robots.txt` enforcement | Calls `robots-check.mjs` (`robotsAllows`) fail-closed before fetching; honors `Crawl-delay` up to 10 s. Live smoke test automatically blocked `remotive.com/api/remote-jobs` and led to disabling it by default. |
| Outbound header allowlist | Strips `Cookie`, `Authorization`, `X-API-Key`, and any non-allowlisted header; never transmits CV/profile contents or LLM prompts |
| Rate limits & concurrency | Global max `2` concurrent HTTP providers; per-source RPM + minimum inter-request delay; `max_pages` capped (`<=10`) |
| Response & timeout caps | Default 15 s timeout (max 30 s); default 5 MiB body cap (max 10 MiB) enforced via `Content-Length` pre-check and streaming byte counter |
| Anti-bot / Cloudflare | Stops immediately on `cf-mitigated: challenge` without retrying or attempting bypass |
| Untrusted posting text | Every description passes through `posting-guard.mjs` (`guardPosting`) stripping hidden HTML, invisible/bidi/tag Unicode, and flagging instruction-shaped lines (`guard_verdict: 'flagged'`) |
| Local file import safety | Strict `.json`/`.jsonl`/`.csv` allowlist, 10 MiB cap, symlink refusal, `allowedRoot` path-traversal rejection |
| CSV export safety | Prefixes formula-starting cells (`=`, `+`, `-`, `@`, `\t`, `\r`) with `'` |
| Prohibited legacy modules | `providers/local-parser.mjs` (`CO-HIGH-2`), `capture-server.mjs` auto-eval, `providers/career-ops-index.mjs`, and Playwright/browser scraping remain disabled |
