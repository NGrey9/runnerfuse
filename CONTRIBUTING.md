# Contributing to RunnerFuse

Thank you for helping make GitHub Actions automation safer and more predictable against runaway AI coding agent CI loops.

## Prerequisites

- **Node.js `>= 24.0.0`** (uses built-in `node:sqlite` and `node:test`)
- **Git**

## Core Engineering Principles

1. **Exact `BigInt` Currency Math (`src/core/pricing.ts`):** Never introduce floating-point arithmetic (`Number`) into billable cost calculations. All internal monetary amounts remain integer `BigInt` micro-cents (`1 USD = 100,000,000n`) with deterministic half-up rounding.
2. **Zero Runtime Dependencies in `action/`:** Keep `action/dist/index.mjs` pure Node.js 24 built-ins so workflows can run preflight checks with minimal supply-chain risk.
3. **Minimal Server Runtime Footprint:** The core server relies solely on `fastify` plus Node.js 24 built-ins (`node:sqlite`, `node:crypto`, `node:dns`). Proposals adding new runtime dependencies require a clear security and maintenance justification.
4. **Security-First Regression Tests:** Any change touching HMAC verification, Polar.sh webhook verification, policy field whitelists, SSRF guards, GitHub API URL construction, HTML/CSP rendering, or CSV export must include automated regression tests.
5. **Clean Public Hygiene:** Never commit secrets, `.env` files, SQLite databases, hardcoded local filesystem paths, unowned placeholder domains, or fabricated commercial links.
6. **AI-Assisted Contributions:** AI-assisted contributions are welcome provided the author reviews every line, understands the security boundaries, verifies the full test matrix locally, and notes material AI assistance in the pull request description.

## Local Verification Workflow

Before opening a pull request, run the complete verification suite locally:

```bash
# 1. Install dependencies from lockfile
npm ci

# 2. Type-check TypeScript (strict mode)
npm run typecheck

# 3. Build production JavaScript output
npm run build

# 4. Run full Vitest unit, integration, security regression, Action & live smoke tests
#    plus the zero-dependency repository/docs governance suite
npm test
```

You can also run the zero-dependency repository, docs, and Action smoke verifier standalone without installing `node_modules`:

```bash
node --test tests/verify-repo.test.mjs
```

## Pull Request Process

1. Fork `https://github.com/NGrey9/runnerfuse` and create a focused branch from `main`.
2. Keep commits scoped, descriptive, and free of generated artifacts (`dist/`, `*.sqlite*`, `.env`).
3. Confirm CI passes across both `ubuntu-latest` and `windows-latest`.
4. Update `README.md`, `docs/`, or `CHANGELOG.md` whenever changing endpoints, pricing tables, lint rules, or Action inputs.

## Licensing

By contributing to RunnerFuse, you agree that your contributions will be licensed under the [MIT License](./LICENSE).

## Security Issues

If you discover a security vulnerability, please follow [SECURITY.md](./SECURITY.md) instead of opening a public issue.
