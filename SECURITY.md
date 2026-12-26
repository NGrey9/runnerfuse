# Security Policy

## Supported Versions

Security patches are actively maintained for the latest `1.x` release line:

| Version | Supported |
| :--- | :---: |
| `1.0.x` | Yes |
| `< 1.0.0` | No |

## Reporting a Vulnerability

Please **do not** disclose security vulnerabilities publicly in GitHub Issues, Discussions, or Pull Requests before coordinated triage is complete.

Report vulnerabilities privately through either channel:

1. **GitHub Private Vulnerability Reporting (Preferred):**
   [https://github.com/NGrey9/runnerfuse/security/advisories/new](https://github.com/NGrey9/runnerfuse/security/advisories/new)
2. **Direct Maintainer Security Email:**
   `nguyennhanqng123@gmail.com` (subject prefix: `[RunnerFuse Security]`)

Please include:
- Affected component (`src/core/`, `src/github/`, `src/security/`, `src/server/`, `action/`, or `docs/`) and version/commit SHA.
- Concrete reproduction steps, minimal proof-of-concept payload or workflow fixture, and observed vs. expected behavior.
- Potential security impact (e.g., HMAC/webhook signature bypass, SSRF bypass, GitHub API origin escape, cross-org policy/circuit isolation breach, XSS/CSP bypass, CSV formula injection, or billing privilege escalation).

## Response & Remediation SLA

We follow coordinated vulnerability disclosure practices aligned with OpenSSF recommendations:

- **Initial Acknowledgement:** Within **48 hours** of report receipt.
- **Triage & Severity Classification:** Within **5 business days**, including confirmation of reproducibility and target remediation milestone.
- **Critical / Actively Exploited Issues:** Prioritized for emergency patch and mitigation guidance within **24–72 hours**.
- **Standard Coordinated Disclosure Window:** **90 calendar days** from initial report, or earlier upon mutual agreement once a verified fix and regression test are published.
- **Credit:** Reporters are credited in `CHANGELOG.md` and GitHub Security Advisories unless anonymity is requested.

## Security Architecture & Operational Boundaries

RunnerFuse enforces the following automated security invariants:

- **Webhook Authenticity (`src/github/hmac.ts`, `src/security/billing.ts`):** Verifies GitHub `X-Hub-Signature-256` against untouched `rawBody` bytes (`Buffer`) using `crypto.timingSafeEqual`. Polar.sh billing webhooks verify Standard Webhooks signatures (`whsec_<base64>`) with strict timestamp replay windows and an explicit event allowlist.
- **Fail-Closed Auth & Strict CSP (`src/security/auth.ts`, `src/security/html.ts`, `src/server/routes/ui.ts`):** When `RUNNERFUSE_API_KEY` is configured, unauthenticated requests to `/` and `/api/*` fail closed with HTTP `401` and leak zero organization telemetry. The dashboard enforces strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'none'`), HTML-escapes all output, and uses zero `innerHTML` or inline event handlers.
- **Locked GitHub API Origin (`src/github/canceller.ts`):** Production cancellation and PR/commit comment requests are locked to `https://api.github.com`, validate `owner`/`repo` segments against `^[A-Za-z0-9._-]+$` (rejecting `.` and `..`), validate commit SHAs, and set `redirect: 'error'` to prevent bearer token leakage.
- **Entitlement & Tenant Isolation (`src/security/billing.ts`, `src/server/routes/api.ts`):** `PUT /api/org/policy` applies a strict field whitelist and rejects privileged billing/entitlement fields (`plan`, `tier`, `isEnterprise`, `maxPrivateRepos`, etc.) with HTTP `403 Forbidden` plus an audit log entry. Circuit reset, override, and preflight endpoints reject cross-organization spoofing with HTTP `403`.
- **Outbound Alert SSRF Protection (`src/security/ssrf.ts`):** Outbound Slack/Discord/JSON alert webhooks enforce HTTPS, strip embedded credentials, reject IPv4 private/loopback/CGNAT/metadata ranges (including integer/octal/hex forms), reject IPv6 loopback/ULA/link-local/IPv4-mapped (`::ffff:127.0.0.1`, `::ffff:7f00:1`)/NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`)/Teredo/6to4, validate resolved DNS records, and disable HTTP `3xx` redirects. For high-assurance deployments, operators should also restrict outbound egress at the firewall or egress proxy layer to mitigate time-of-check/time-of-use (TOCTOU) DNS rebinding.
- **Audit Integrity & Export Hygiene (`src/core/ledger.ts`, `src/core/csv.ts`):** SQLite runs in WAL mode with `BEGIN IMMEDIATE` transactions, dual idempotency (`X-GitHub-Delivery` + `(repo_full_name, run_id, run_attempt)`), a SHA-256 hash-chained `audit_logs` table, and CWE-1236 CSV formula neutralization with RFC 6266 `Content-Disposition` sanitization.
- **Companion GitHub Action (`action/dist/index.mjs`):** Zero third-party runtime dependencies, GitHub Actions annotation newline/percent escaping, randomized `GITHUB_OUTPUT` delimiters, and `redirect: 'error'` on `/api/preflight` calls.
