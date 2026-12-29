# RunnerFuse

**Real-Time AI-Agent CI Loop Circuit Breaker & Exact `BigInt` GitHub Actions FinOps Ledger — GitHub App & Zero-Dependency Companion Action.**

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24-38bdf8.svg)](./package.json)
[![Fastify 5 + node:sqlite](https://img.shields.io/badge/Runtime-Fastify%205%20%2B%20node%3Asqlite-14b8a6.svg)](./src/core/ledger.ts)
[![Zero-Dep Action](https://img.shields.io/badge/Companion%20Action-0%20Dependencies-f59e0b.svg)](./action/action.yml)
[![GitHub Pages](https://img.shields.io/badge/Docs-GitHub%20Pages-6366f1.svg)](https://ngrey9.github.io/runnerfuse/)

**[Live GitHub Actions Cost & Circuit Analyzer](https://ngrey9.github.io/runnerfuse/)** · **[Buy Indie FinOps (`$39` USD)](https://buy.polar.sh/polar_cl_GgOPdjmB2jJVqeBFtTG6yPl75nRbScQDl8KXu2HGcKp)** · **[Buy Team Org (`$129` USD)](https://buy.polar.sh/polar_cl_mQYGjLkcAirzHpv16nnM7lzfBu2PnouGH9Xx44cfo2W)** · **[Privacy](https://ngrey9.github.io/runnerfuse/privacy.html)** · **[Terms](https://ngrey9.github.io/runnerfuse/terms.html)** · **[Refund Policy](https://ngrey9.github.io/runnerfuse/refund.html)** · **[Security Policy](./SECURITY.md)** · **[VeriStack Studio](https://ngrey9.github.io/veristack-studio/)**

> **Free MIT Core (`$0` Forever) + Optional Pro Pack (Live USD Checkout via Polar.sh Merchant of Record):**
> Audit workflow YAML & simulate runaway AI-agent CI spend offline at **[ngrey9.github.io/runnerfuse](https://ngrey9.github.io/runnerfuse/)**, or unlock instant **License Key + `runnerfuse-pro-v1.0.0.zip` (`88,888 B`) & `.sha256`** via **[Indie FinOps (`$39` one-time)](https://buy.polar.sh/polar_cl_GgOPdjmB2jJVqeBFtTG6yPl75nRbScQDl8KXu2HGcKp)** or **[Team Org (`$129` one-time)](https://buy.polar.sh/polar_cl_mQYGjLkcAirzHpv16nnM7lzfBu2PnouGH9Xx44cfo2W)** (backed by our [14-Day Refund Policy](https://ngrey9.github.io/runnerfuse/refund.html)).

---

## Why RunnerFuse?

Autonomous coding agents (**Claude Code, Codex, GitHub Copilot SWE Agent, Cursor, Devin, Dependabot**) push, fail, retry, and force-push unattended — often while engineering teams are offline. Without a real-time circuit breaker, a single misbehaving agent loop on a matrix workflow or 10x macOS runner (`$0.080/min`) can burn thousands of dollars in GitHub Actions compute in hours.

**RunnerFuse** stops runaway CI spend at two layers:

1. **Real-Time Webhook Circuit Breaker & FinOps Server (`src/`):**
   - Verifies signed GitHub webhooks (`workflow_run`, `workflow_job`, `push`, `installation`, `ping`), computes exact GitHub Actions billable minutes (`ceil(seconds / 60)`) and USD cost using pure **`BigInt` micro-cents** (`1 USD = 100,000,000n` — zero floating-point drift), and enforces per-org spend caps and loop guardrails in **Dry-Run** or **Active Kill** mode.
   - Automatically cancels runaway runs via GitHub's Actions Cancel API (`https://api.github.com`), posts an actionable cancellation summary on the PR or commit, and dispatches SSRF-guarded alerts to Slack, Discord, or generic JSON webhooks.
2. **Zero-Dependency Companion GitHub Action (`action/`):**
   - Runs as the first step in expensive jobs on pure Node.js 24 built-ins (`0` third-party npm packages), blocking disallowed 10x macOS runners, excessive `GITHUB_RUN_ATTEMPT` loops, or tripped organization circuits before checkout/build steps execute.
3. **Workflow YAML Static Linter (`POST /api/lint`):**
   - Detects missing `concurrency.cancel-in-progress`, missing `timeout-minutes`, high matrix fan-out, unguarded macOS/Larger runners on draft PRs, and missing preflight guard steps — emitting a ready-to-apply hardening patch.

---

## Four Real-Time AI Burn Patterns Detected

| Pattern | Detection Logic (`src/core/breaker.ts`) | Automated Action |
| :--- | :--- | :--- |
| **1. Rapid Re-Run & AI Retry Loops** | `>= N` runs on the same `(repo, branch, workflow)` within a sliding window (default `6` runs / `15` min) or consecutive failure streaks (tighter threshold for AI coding agents & bots). | Trips circuit to `OPEN`, cancels active run (in `active_kill`), posts PR/commit notice, alerts Slack/Discord/JSON. |
| **2. Daily & Monthly Hard Spend Caps** | Exact `BigInt` micro-cent billing across Linux 1x (`$0.008/min`), Windows 2x (`$0.016/min`), macOS 10x (`$0.080/min`), 4–64 core Larger Runners (x64/ARM64), macOS Large/XLarge, and `$0` `self-hosted`. | Emits early warning at `80%` spend cap; trips `OPEN` and halts runs at `100%`. |
| **3. Matrix Fan-Out & Runner Spikes** | Flags matrix explosions (`> 20` parallel jobs by default), unexpected macOS 10x runners when disallowed, oversized runner core counts, or single-run minute/cost spikes. | Halts run immediately before parallel runner minutes compound exponentially. |
| **4. Force-Push Thrashing** | Tracks `push` events (`forced: true` and rapid branch pushes) on the same repository and branch within the configured sliding window. | Trips repository/branch circuit to stop continuous CI matrix respawns. |

Every tripped circuit follows a deterministic **`CLOSED` → `OPEN` → `HALF_OPEN` → `CLOSED`** state machine with operator **Manual Reset** (`POST /api/circuit/reset`) and time-boxed **Manual Override** (`POST /api/circuit/override`, 1–1,440 minutes) so legitimate emergency hotfixes are never permanently blocked.

---

## Repository Layout

```text
runnerfuse/
├── src/
│   ├── index.ts                   # Server entrypoint & public library exports
│   ├── config.ts                  # Environment variable loader
│   ├── core/
│   │   ├── pricing.ts             # Pure BigInt micro-cent GitHub Actions billing engine
│   │   ├── breaker.ts             # 4 loop/spend detectors, AI/bot classifier, circuit state machine
│   │   ├── ledger.ts              # Node 24 node:sqlite (WAL + BEGIN IMMEDIATE) FinOps ledger & SHA-256 audit chain
│   │   ├── linter.ts              # Static GitHub Actions workflow YAML linter (RF-LINT-001..005)
│   │   ├── csv.ts                 # CWE-1236 formula-safe RFC 4180 CSV exporter & safe Content-Disposition
│   │   └── types.ts               # Core TypeScript domain types
│   ├── github/
│   │   ├── hmac.ts                # Constant-time X-Hub-Signature-256 verification over rawBody
│   │   ├── canceller.ts           # Origin-locked https://api.github.com run canceller & PR/commit commenter
│   │   └── alerts.ts              # Slack / Discord / JSON alert formatter & SSRF-guarded dispatcher
│   ├── security/
│   │   ├── auth.ts                # Constant-time Bearer / X-RunnerFuse-Api-Key verifier
│   │   ├── billing.ts             # Policy field whitelist (403 guard) & Polar.sh Standard Webhooks verifier
│   │   ├── html.ts                # Strict CSP header, HTML entity escaper & webhook URL redactor
│   │   └── ssrf.ts                # IPv4/IPv6/IPv4-mapped/NAT64/Teredo/6to4/DNS/3xx SSRF blocker
│   └── server/
│       ├── app.ts                 # Fastify 5 app factory with untouched rawBody capture & security headers
│       └── routes/
│           ├── webhooks.ts        # POST /webhooks/github and POST /webhooks/polar
│           ├── api.ts             # /health, /api/dashboard, /api/org/policy, /api/circuit/*, /api/preflight, /api/export/csv, /api/lint
│           └── ui.ts              # Auth-locked FinOps Dashboard HTML + external /assets/dashboard.{css,js}
├── action/
│   ├── action.yml                 # Companion GitHub Action metadata (runs on node24)
│   └── dist/index.mjs             # Zero-dependency preflight-guard runtime
├── docs/                          # GitHub Pages site (index.html, privacy.html, terms.html, refund.html, styles.css, app.js)
├── tests/
│   ├── pricing.test.ts            # BigInt micro-cent billing & Larger Runner verification
│   ├── breaker.test.ts            # All 4 loop patterns, AI classification & state machine tests
│   ├── ledger.test.ts             # SQLite WAL, idempotency & SHA-256 hash-chain tests
│   ├── linter.test.ts             # Workflow YAML static analysis & patch generation tests
│   ├── security.test.ts           # HMAC, SSRF (IPv4/IPv6/NAT64/3xx), CSV injection & XSS tests
│   ├── github-integration.test.ts # Full E2E mock GitHub cancellation, Dry-Run, Polar.sh & 403 policy tests
│   ├── audit-regressions.test.ts  # Hardened adversarial security regression suite
│   ├── action.test.ts             # Companion GitHub Action offline & live /api/preflight E2E tests
│   ├── smoke.test.ts              # Live TCP HTTP server + on-disk SQLite WAL smoke test
│   └── verify-repo.test.mjs       # Zero-dependency node --test repo, HTML/CSP, hygiene & Action verifier
├── Dockerfile                     # Multi-stage non-root Node 24 Alpine production image
├── github-app-manifest.json       # Least-privilege GitHub App manifest template
├── .env.example                   # Environment configuration template (zero secrets)
├── SECURITY.md                    # Vulnerability disclosure policy & security boundaries
├── CONTRIBUTING.md                # Contributor guide & verification workflow
├── CHANGELOG.md                   # Release history
└── LICENSE                        # MIT License
```

---

## Quickstart: Self-Host RunnerFuse

### Option A — Run Locally with Node.js `>= 24.0.0`

RunnerFuse uses Node.js 24's built-in `node:sqlite` (`DatabaseSync`) with zero native addon compilation and only **one** runtime npm dependency (`fastify`).

```bash
# 1. Clone and install dependencies
git clone https://github.com/NGrey9/runnerfuse.git
cd runnerfuse
npm ci

# 2. Configure environment variables
cp .env.example .env
# Populate GITHUB_WEBHOOK_SECRET, RUNNERFUSE_API_KEY, and (for active_kill) GITHUB_APP_TOKEN

# 3. Verify types, build production JS, and execute all tests
npm run typecheck
npm run build
npm test

# 4. Start the server (default http://127.0.0.1:3080)
npm start
```

### Option B — Self-Host with Docker

```bash
# 1. Build the multi-stage non-root Alpine image
docker build -t runnerfuse:1.0.0 .

# 2. Run with a persistent volume for the SQLite WAL ledger
docker run -d \
  --name runnerfuse \
  -p 3080:3080 \
  -v runnerfuse-data:/data \
  -e GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 32)" \
  -e RUNNERFUSE_API_KEY="$(openssl rand -hex 32)" \
  -e GITHUB_APP_TOKEN="replace-with-github-installation-token" \
  -e DEFAULT_ORG="my-github-org" \
  runnerfuse:1.0.0

# 3. Verify live health and SQLite WAL mode
curl -fsS http://127.0.0.1:3080/health
```

---

## GitHub App Manifest & Free (`$0`) GitHub Marketplace Setup

RunnerFuse ships with a least-privilege [`github-app-manifest.json`](./github-app-manifest.json) and GitHub Marketplace-compliant static legal pages under [`docs/`](./docs/) (`privacy.html`, `terms.html`, `refund.html`).

1. **Deploy the Server over HTTPS** (VPS, Fly.io, Railway, Render, or internal VPC behind TLS termination) with `GITHUB_WEBHOOK_SECRET`, `RUNNERFUSE_API_KEY`, and `GITHUB_APP_TOKEN` configured.
2. **Create the GitHub App** via **GitHub Settings → Developer settings → GitHub Apps → New GitHub App** (or adapt [`github-app-manifest.json`](./github-app-manifest.json) by replacing `runnerfuse-server.example` with your deployed HTTPS host):
   - **Homepage URL:** `https://ngrey9.github.io/runnerfuse/` (or your self-hosted landing URL)
   - **Webhook URL:** `https://<your-deployed-host>/webhooks/github`
   - **Webhook Secret:** exact value set in `GITHUB_WEBHOOK_SECRET`
   - **Repository Permissions:**
     - `Actions`: **Read & write** (cancel runaway workflow runs)
     - `Issues`: **Read & write** (post cancellation explanations on PRs)
     - `Pull requests`: **Read & write** (post cancellation explanations on PRs)
     - `Contents`: **Read-only**
     - `Metadata`: **Read-only**
   - **Subscribed Events:** `Workflow run`, `Workflow job`, `Push`
3. **Start in `dry_run` Mode First:** Verify spend calculations and loop detection on real workflows via `GET /?org=<your-org>` (or `GET /api/dashboard`), then switch to `active_kill` via `PUT /api/org/policy`.
4. **Publish a `$0` Free Listing on GitHub Marketplace:** Point your Marketplace Privacy Policy to `https://ngrey9.github.io/runnerfuse/privacy.html` and Terms of Service to `https://ngrey9.github.io/runnerfuse/terms.html` (after enabling GitHub Pages from `/docs` on `main`).

---

## Companion GitHub Action (`action/`) & Preflight API

Add the zero-dependency preflight guard as the very first step of expensive CI jobs:

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - name: RunnerFuse Preflight Circuit Breaker
        uses: NGrey9/runnerfuse/action@v1
        with:
          api-url: ${{ vars.RUNNERFUSE_API_URL }}
          api-key: ${{ secrets.RUNNERFUSE_API_KEY }}
          block-macos: 'true'
          max-attempt: '4'
          fail-open: 'false'

      - uses: actions/checkout@v4
      - run: npm test
```

> **Offline Local Mode:** If `api-url` is omitted, the Action still enforces local `block-macos` (10x `$0.08/min` guard) and `max-attempt` (`GITHUB_RUN_ATTEMPT`) thresholds with zero network calls.

---

## HTTP API Reference

| Method & Path | Authentication | Description |
| :--- | :--- | :--- |
| `GET /health` | Public | Liveness check returning service status and active SQLite journal mode (`wal`). |
| `GET /?org=<org>` | Admin API Key (when set) | FinOps & Circuit Breaker HTML Dashboard (`401` auth-locked shell when unauthenticated; read-only, strict CSP). |
| `POST /webhooks/github` | `X-Hub-Signature-256` | Ingests `workflow_run`, `workflow_job`, `push`, `installation`, and `ping` events with delivery deduplication. |
| `POST /webhooks/polar` | Polar Standard Webhooks | Optional Merchant-of-Record billing webhook (`whsec_<base64>`) synchronizing org plan entitlements. |
| `GET /api/dashboard?org=<org>` | Admin API Key | Returns JSON spend summary, policy, effective circuit states, recent runs, and hash-chained audit logs. |
| `GET / PUT /api/org/policy?org=<org>` | Admin API Key | Reads or updates editable thresholds (`PUT` enforces strict whitelist and returns `403` on billing/entitlement fields). |
| `POST /api/circuit/reset?org=<org>` | Admin API Key | Manually resets an `OPEN` or `HALF_OPEN` circuit back to `CLOSED` (enforces same-org ownership). |
| `POST /api/circuit/override?org=<org>` | Admin API Key | Grants a time-boxed override (`1–1440` minutes) for urgent hotfixes without disabling global rules. |
| `POST /api/preflight` | Admin API Key | Evaluates circuit state, spend caps, macOS policy, and rapid re-run thresholds for the Companion Action. |
| `GET /api/export/csv?org=<org>` | Admin API Key | Exports the FinOps ledger as RFC 4180 CSV with CWE-1236 formula neutralization and safe `Content-Disposition`. |
| `POST /api/lint` | Admin API Key | Statically analyzes a GitHub Actions workflow YAML (`RF-LINT-001`–`RF-LINT-005`) and returns a hardening patch. |

---

## Security Architecture

RunnerFuse is verified against adversarial security regressions in [`tests/security.test.ts`](./tests/security.test.ts), [`tests/github-integration.test.ts`](./tests/github-integration.test.ts), and [`tests/audit-regressions.test.ts`](./tests/audit-regressions.test.ts):

- **Constant-Time Webhook Verification:** Captures exact untouched wire bytes (`request.rawBody`) prior to JSON parsing and validates GitHub `X-Hub-Signature-256` via `crypto.timingSafeEqual`.
- **Origin-Locked GitHub API Client:** `SafeGitHubCanceller` locks production requests strictly to `https://api.github.com`, validates `owner`/`repo` identifiers with `^[A-Za-z0-9._-]+$` (rejecting `.` and `..`), validates commit SHAs, and disables HTTP redirects (`redirect: 'error'`).
- **Multi-Layer Outbound Alert SSRF Guard:** Validates outbound Slack/Discord/JSON webhook URLs at both policy save time and dispatch time — requiring HTTPS, rejecting embedded credentials, blocking private/loopback/CGNAT/cloud metadata IPv4 (`169.254.169.254`, including decimal/octal/hex encodings), blocking IPv6 loopback/ULA/link-local/IPv4-mapped (`::ffff:127.0.0.1`, `::ffff:7f00:1`)/NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`)/Teredo/6to4, validating DNS resolutions, and refusing `3xx` redirects.
- **Privilege & Tenant Isolation:** `PUT /api/org/policy` returns HTTP `403 Forbidden` (with an audit trail record) if a caller submits billing/entitlement keys (`plan`, `tier`, `isEnterprise`, `maxPrivateRepos`, etc.). Cross-organization spoofing on `/api/preflight`, `/api/circuit/reset`, and `/api/circuit/override` is rejected with HTTP `403`.
- **Strict Dashboard CSP & Zero `innerHTML`:** Serves external `/assets/dashboard.css` and `/assets/dashboard.js`, escapes all dynamic HTML values, uses zero `innerHTML` or inline `onclick`, and sends `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; ...; frame-ancestors 'none'`.
- **Tamper-Evident Audit Chain & Formula-Safe Exports:** Records every trip, cancel, reset, override, policy change, and blocked alert in a SHA-256 hash-chained `audit_logs` table (`prev_hash` → `entry_hash`) and neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`, `\n`) in CSV exports.

See [SECURITY.md](./SECURITY.md) for private vulnerability reporting and operational boundaries.

---

## Transparency: AI-Assisted Development & Verification

In line with OpenSSF transparency practices:

- **Human Maintainer & Accountability:** RunnerFuse is architected, reviewed, maintained, and released by **Nguyen Thanh Nhan (`NGrey9`, VeriStack Studio)**.
- **AI-Assisted Engineering:** AI coding tools were used to accelerate TypeScript scaffolding, test-case expansion, and documentation drafting under human architectural review.
- **Deterministic Automated Verification:** Every pricing formula, circuit-breaker rule, SQLite WAL transaction, HMAC/Polar signature check, SSRF blocklist case, CSV neutralization case, and live HTTP/Action flow is verified by deterministic offline tests (`npm run typecheck`, `npm run build`, `vitest run`, and `node --test tests/verify-repo.test.mjs`) executed in GitHub Actions across `ubuntu-latest` and `windows-latest`.

---

## MIT Open Source vs. RunnerFuse Pro v1.0.0 (Live Polar.sh USD) & Enterprise B2B

The entire RunnerFuse server, FinOps ledger, workflow YAML linter, v1.2.0 browser Analyzer, and Companion GitHub Action in this repository are licensed under the **MIT License** (`$0` forever to self-host). Commercial **RunnerFuse Pro v1.0.0** bundles are sold live in USD via **Polar.sh (Merchant of Record)** with instant License Key + verified archive delivery (kept strictly separate from this public MIT repository — `0` `pro-pack/` directories and `0` `.zip` archives in `NGrey9/runnerfuse`).

| Offering | Scope & Instant Delivery | Access / Live Checkout |
| :--- | :--- | :--- |
| **Community & Self-Hosted (`$0` · MIT)** | Full TypeScript server, SQLite WAL FinOps ledger, 4 AI loop detectors, YAML static linter, Docker image, v1.2.0 Live Analyzer, and 0-dependency Companion Action. | Clone directly from [NGrey9/runnerfuse](https://github.com/NGrey9/runnerfuse) |
| **RunnerFuse Pro — Indie FinOps Pack (`$39` USD one-time · Polar.sh MoR)** | Instant **`RFUSE-...` License Key** (`3` activations) + standalone zero-dependency **`runnerfuse-pro-v1.0.0.zip`** (`88,888 B`) & **`.sha256`**: Multi-Repo Org Policy Engine (up to 15 private repos, YAML/JSON, SHA-256 override trail), CFO FinOps Report Suite (CWE-1236 CSV, Executive Brief MD, SHA-256 JSON receipt), SSRF-hardened Slack Block Kit / PagerDuty v2 / MS Teams alert router + 3-Layer Zero-Leak redactor, SHA-pinned org workflows (`runnerfuse-org-guard.yml`, `runnerfuse-weekly-finops.yml`), and SRE/CFO playbooks. | **[Buy Indie FinOps Pack — $39 USD on Polar.sh](https://buy.polar.sh/polar_cl_GgOPdjmB2jJVqeBFtTG6yPl75nRbScQDl8KXu2HGcKp)** |
| **RunnerFuse Pro — Team Org FinOps Pack (`$129` USD one-time · Polar.sh MoR)** | Instant **`RFUSE-TEAM-...` Org License Key** (`15` activations) + **`runnerfuse-pro-v1.0.0.zip`** (`88,888 B`) & **`.sha256`**: everything in Indie with **unlimited org repos & developer seats**, air-gapped **Ed25519 offline license envelope** support, strict AI coding agent fleet policy pack, global VAT/GST invoice, and 14-day refund guarantee. | **[Buy Team Org FinOps Pack — $129 USD on Polar.sh](https://buy.polar.sh/polar_cl_mQYGjLkcAirzHpv16nnM7lzfBu2PnouGH9Xx44cfo2W)** |
| **B2B Enterprise CI FinOps Rollout (`$5,500–$15,000` Fixed-Price SOW)** | Dedicated VPC/Kubernetes deployment, custom runner & enterprise billing tables, org-wide workflow hardening across repositories, SIEM/Slack/PagerDuty escalation integration, and 14-day bug-fix warranty with 100% custom IP ownership. | [Request Scope via VeriStack Studio](https://ngrey9.github.io/veristack-studio/#services) or [nguyennhanqng123@gmail.com](mailto:nguyennhanqng123@gmail.com) |

### Commercial Archive Integrity & Public MIT Isolation (`runnerfuse-pro-v1.0.0.zip`)

- **Strict Isolation:** Commercial Pro Pack code, workflows, and playbooks are delivered exclusively through **Polar.sh File Download & License Key Benefits** (`0` `pro-pack/` directories and `0` `.zip` archives exist in this public MIT repository).
- **Pinned Offline SHA-256 Verification:** After downloading `runnerfuse-pro-v1.0.0.zip` (`88,888 B`) and its companion `.sha256` from Polar.sh, verify integrity offline against:
  `8350fad59b73526798cb0d2526c7a316a3c839362588af6c77c6b98300c2b9ae  runnerfuse-pro-v1.0.0.zip`
- **14-Day Refund Guarantee:** All Polar.sh purchases include global VAT/GST invoicing and our [14-Day Refund Policy](https://ngrey9.github.io/runnerfuse/refund.html).

---

## Maintainer & Links

- **Maintainer:** Nguyen Thanh Nhan (`NGrey9`) — [VeriStack Studio](https://ngrey9.github.io/veristack-studio/)
- **Email:** [nguyennhanqng123@gmail.com](mailto:nguyennhanqng123@gmail.com)
- **Repository:** [https://github.com/NGrey9/runnerfuse](https://github.com/NGrey9/runnerfuse)
- **Documentation & GitHub Pages:** [https://ngrey9.github.io/runnerfuse/](https://ngrey9.github.io/runnerfuse/)
- **Legal Pages:** [Privacy Policy](https://ngrey9.github.io/runnerfuse/privacy.html) · [Terms of Service](https://ngrey9.github.io/runnerfuse/terms.html) · [Refund Policy](https://ngrey9.github.io/runnerfuse/refund.html)
- **License:** [MIT](./LICENSE) — Copyright © 2026 Nguyen Thanh Nhan / VeriStack Studio
