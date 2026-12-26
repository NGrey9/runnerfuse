# Changelog

All notable changes to **RunnerFuse** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
