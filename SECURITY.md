# Security Policy

## Reporting a Vulnerability

**Do NOT open a public issue for security vulnerabilities.**

Report vulnerabilities privately through GitHub:

- **GitHub:** open the **Security** tab and click **Report a vulnerability**, or go to https://github.com/Gaurav598/RoleVeda/security/advisories/new. The report stays private between you and the maintainer (`@Gaurav598`), and you can follow its status on GitHub.

Include:

1. Description of the vulnerability
2. Steps to reproduce
3. Potential impact
4. Suggested fix (if any)

We will work with you to understand and address the issue before any public disclosure.

## Scope

Security issues in the following are in scope:

- **Local RoleVeda modules & scripts** (`lib/*.mjs`, `scripts/*.mjs`, `*.mjs`) — command injection, path traversal, SSRF, boundary bypasses
- **Local Dashboard** (`scripts/dashboard-server.mjs`, `dashboard-ui/`) — loopback/origin/auth enforcement, XSS, CSRF
- **Dashboard TUI** (`dashboard/`) — any Go binary vulnerabilities
- **Inactive Web dashboard** (`web/`) — anything reachable if explicitly enabled
- **Templates** (`templates/`) — XSS in generated HTML/PDF
- **Configuration** — secrets exposure, unsafe defaults
- **Agent instructions** (`AGENTS.md`, `modes/`, `batch/`) — prompt injection through untrusted input that makes an agent write files outside normal output, reveal secrets, or submit/send anything without explicit user approval

## Out of Scope

- Issues in third-party dependencies (report upstream)
- Issues requiring physical access to the user's machine
- Social engineering attacks
- Attacks on hosted infrastructure — RoleVeda runs locally, so there is no server operated by the project

**"Local" does not mean "unreachable".** Local HTTP servers can still be targeted by cross-origin pages or other local processes. If an issue works under normal local usage, please report it.

## Disclosure Policy

We follow coordinated disclosure. Once a fix is released, we will credit the reporter (unless they prefer anonymity) in the release notes.
