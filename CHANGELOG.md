# Changelog

All notable changes to **RunnerFuse** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-12-26

### Added
- **Live Polar.sh USD Checkouts for RunnerFuse Pro v1.0.0 (`docs/index.html`, `README.md`, `docs/terms.html`, `docs/refund.html`, `docs/privacy.html`):**
  - Wired verified live USD checkout links via **Polar.sh (Merchant of Record)** with `target="_blank" rel="noopener noreferrer"` for **Indie FinOps Pack (`$39` one-time, License Key `RFUSE-...`, 3 activations)** and **Team Org FinOps Pack (`$129` one-time, License Key `RFUSE-TEAM-...`, 15 activations)**.
  - Documented instant delivery of commercial License Keys plus the standalone zero-dependency **`runnerfuse-pro-v1.0.0.zip`** (`88,888 B`, SHA-256 `8350fad59b73526798cb0d2526c7a316a3c839362588af6c77c6b98300c2b9ae`) & **`.sha256`** checksum via Polar.sh File Download Benefit, kept strictly separate from this public MIT repository (`0` `pro-pack/` directories and `0` `.zip` archives).
  - Preserved Strict CSP (`connect-src 'none'`), `0` `innerHTML`, `0` inline event handlers/styles, and `0` external CDNs across all GitHub Pages HTML/JS assets.
- **Playwright Chromium Subpath Audit & Polar Link Verification (`tests/playwright-subpath-audit.py`, `tests/verify-repo.test.mjs`):**
  - Added `/runnerfuse/` GitHub Pages subpath Playwright audit asserting `polarLinksVerified: 2`, `0px` horizontal overflow across Desktop (`1440x900`) and Mobile (`390x844`) on all 4 HTML pages, interactive Analyzer & Cost Calculator verification, and active XSS probe (`window.__xss === undefined`) on both live DOM and generated printable HTML reports.
  - Hardened `tests/verify-repo.test.mjs` to enforce exact `2/2` allowlisted Polar.sh URLs, pinned Pro ZIP SHA-256 integrity metadata, `0` `pro-pack/` directories, and `0` `.zip` archive leaks.

## [1.1.0] - 2026-12-26

### Added
- **Live GitHub Actions Cost & Circuit-Breaker Analyzer (`docs/index.html`, `docs/app.js`, `docs/styles.css`, `docs/favicon.svg`):**
  - Zero-install, 100% client-side offline workflow YAML analyzer with 3 enterprise presets, 7 FinOps & supply-chain rules, `BigInt` monthly runaway waste estimator, 1-click Auto-Hardened YAML unified diff to `100/100 PASS`, and XSS-safe JSON/Printable HTML report exports under Strict CSP (`connect-src 'none'`).

## [1.0.0] - 2026-12-26

### Added
- **Exact `BigInt` GitHub Actions Pricing Engine (`src/core/pricing.ts`):**
  - Pure `BigInt` micro-cent arithmetic (`1 USD = 100,000,000n`) with deterministic half-up rounding and GitHub `ceil(seconds / 60)` per-minute billing.
  - Full runner matrix covering Linux 1x (`$0.008/min`), Windows 2x (`$0.016/min`), macOS 10x (`$0.080/min`), Larger Runners 4–64 cores (Linux x64/ARM64, Windows x64/ARM64, macOS Large/XLarge), and `self-hosted` (`$0/min`).
- **Real-Time AI-Agent CI Loop Circuit Breaker (`src/core/breaker.ts`):**
  - Detects four runaway CI burn patterns: Rapid Re-Run / Retry Loops & AI/bot consecutive failure streaks, Daily & Monthly Hard Spend Caps (`80%` warning / `100%` kill), Matrix Fan-Out / macOS 10x / Larger Runner / Single-Run Duration Spikes, and Force-Push Thrashing.
  - Full `CLOSED` → `OPEN` → `HALF_OPEN` → `CLOSED` state machine with operator Manual Reset and time-boxed Manual Override.
- **SQLite WAL FinOps Ledger & Tamper-Evident Audit Chain (`src/core/ledger.ts`, `src/core/csv.ts`):**
  - Powered by built-in Node.js 24 `node:sqlite` (`DatabaseSync`) in WAL mode with `BEGIN IMMEDIATE` write serialization.
  - Dual idempotency (`X-GitHub-Delivery` + `(repo_full_name, run_id, run_attempt)`), SHA-256 hash-chained `audit_logs`, and CWE-1236 formula-safe CSV export with sanitized `Content-Disposition`.
- **Hardened Server, Dashboard & Webhook Ingestion (`src/server/`, `src/github/`, `src/security/`):**
  - Constant-time `X-Hub-Signature-256` verification over untouched `rawBody` bytes.
  - Locked `https://api.github.com` Safe GitHub Canceller (`Dry-Run` and `Active Kill` modes with PR/commit cancellation explanations).
  - Multi-layer outbound alert SSRF guard (IPv4 private/metadata, IPv6/IPv4-mapped/NAT64/Teredo/6to4, DNS check, `redirect: 'error'`).
  - Polar.sh Standard Webhooks (`whsec_<base64>`) billing sync + `403 Forbidden` privileged-field guard on `PUT /api/org/policy` + cross-org tenant isolation.
  - Auth-locked `401` FinOps Dashboard with strict CSP, zero `innerHTML`, and zero inline event handlers.
- **Workflow YAML Static Linter (`src/core/linter.ts`, `POST /api/lint`):**
  - Five automated rules (`RF-LINT-001` through `RF-LINT-005`) plus auto-hardening YAML patch generation.
- **Zero-Dependency Companion GitHub Action (`action/`):**
  - Pure Node.js 24 preflight guard (`action/action.yml` + `action/dist/index.mjs`) enforcing local macOS/attempt caps and live `/api/preflight` circuit checks.
- **Open-Source Governance, Docker & GitHub Pages (`Dockerfile`, `docs/`, `.github/workflows/ci.yml`):**
  - Multi-stage non-root Alpine Docker image, MIT license, `SECURITY.md`, `CONTRIBUTING.md`, GitHub App manifest template, cross-platform Linux/Windows CI workflow, and zero-CDN GitHub Pages site (`docs/index.html`, `docs/privacy.html`, `docs/terms.html`, `docs/refund.html`).
