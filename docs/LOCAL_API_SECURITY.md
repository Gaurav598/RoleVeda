# Local API Security (Phase 7)

Implemented in `lib/dashboard-security.mjs` and enforced in `scripts/dashboard-server.mjs`.

| Control | Implementation |
|---|---|
| Bind address | Hardcoded `127.0.0.1` (`assertStrictLoopbackBind` refuses `0.0.0.0`, `::`, LAN IPs) |
| Bootstrap exchange | One-time 32-byte CSPRNG token (`120s` TTL) via `GET /auth/bootstrap?token=...` OR inline pure-HTML `POST /auth/bootstrap` form (bounded `4 KiB`, accepts raw token or full URL, zero inline JS, static XSS-safe error), constant-time `timingSafeEqual`, cleared immediately on exchange, `303` redirect strips token from URL |
| Optional Docker auto-session | Disabled (`false`) by default; enabled **only** when `ROLEVEDA_LOCAL_AUTO_SESSION=1` (explicit opt-in in `docker-compose.roleveda.yml`). Issues `rv_session` only on verified loopback document navigation (`GET /` or `/index.html`, `sec-fetch-dest` absent or `document`). Cross-site/evil-Origin stays `403`, and CSRF remains mandatory on all mutations |
| Session cookie | In-memory 32-byte CSPRNG ID (`12h` sliding TTL), `HttpOnly; SameSite=Strict; Path=/` |
| CSRF protection | Per-session `x-roleveda-csrf` header required on all `POST`, `PUT`, `PATCH`, `DELETE` |
| Browser storage | Zero secrets/tokens in `localStorage` (stores UI theme string only) |
| DNS rebinding / CSRF | `Host`, `Origin`, and `Sec-Fetch-Site` strictly validated against loopback & bound port |
| CORS | Disabled — `OPTIONS` returns `405`, zero `Access-Control-Allow-Origin` headers emitted |
| Response headers | Strict CSP (`script-src 'self'`, `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `CORP`/`COOP: same-origin`, `Cache-Control: no-store` on `/api/*` |
| Resume preview isolation | Served with `sandbox` CSP directive inside `<iframe sandbox="">` |
| Disabled legacy routes (`403`) | `/api/run`, `/api/clis`, `/api/clis/auth`, `/api/logo`, `/api/apply/drive`, `/api/apply/fill`, `/api/apply/prefill`, `/api/apply/session`, `/api/apply/close`, `/api/scheduled-jobs`, `/api/scheduler`, `/api/assistant`, `/api/portals/verify`, `/api/cv-reveal`, `/api/templates/file`, `/api/templates/preview`, `/api/explore/ai`, `/api/share`, `/api/update` |
| Unknown routes | Fail closed with `404` |
| Path/command rejection | `assertSafeRecordId()` + `rejectArbitraryPathKeys()` reject `file_path`, `raw_path`, `backup_path`, `command`, `shell`, etc. (`400`) |
| Body limits & rate limits | Streaming `readBoundedJson()` (`1 MiB` default, `3 MiB` base64 doc import) + sliding-window limiter (`429`) |
| Error sanitization | `sanitizePublicError()` strips Windows/Unix paths and secret-like tokens |
