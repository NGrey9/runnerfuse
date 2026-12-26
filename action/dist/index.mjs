#!/usr/bin/env node
/**
 * RunnerFuse Companion GitHub Action (preflight-guard)
 * Zero external dependencies — runs on Node 24+ at the very start of any workflow job
 * to check local guardrails (macOS / run attempt cap) and live RunnerFuse budget/circuit API.
 */
import { appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

function getInput(name, fallback = '') {
  const envKey = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const hyphenAlt = `INPUT_${name.replace(/-/g, '_').toUpperCase()}`;
  const raw = process.env[envKey] ?? process.env[hyphenAlt];
  return raw !== undefined ? raw.trim() : fallback;
}

function sanitizeAnnotation(text) {
  return String(text ?? '')
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function writeOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const delimiter = `rf_${randomBytes(8).toString('hex')}`;
  const safeVal = String(value ?? '').replace(/\r/g, '');
  appendFileSync(outputPath, `${name}<<${delimiter}\n${safeVal}\n${delimiter}\n`, 'utf8');
}

function writeSummary(lines) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
}

function finish({ allowed, circuitState, reason, dailySpendUsd }) {
  writeOutput('allowed', allowed ? 'true' : 'false');
  writeOutput('circuit-state', circuitState);
  writeOutput('reason', reason);
  writeOutput('daily-spend-usd', dailySpendUsd);

  writeSummary([
    '### RunnerFuse Preflight Guard',
    `- **Decision:** ${allowed ? 'ALLOWED' : 'BLOCKED'}`,
    `- **Circuit State:** \`${circuitState}\``,
    `- **Daily Spend (UTC):** \`${dailySpendUsd}\``,
    `- **Reason:** ${reason}`
  ]);

  if (!allowed) {
    console.error(`::error title=RunnerFuse Circuit Breaker::${sanitizeAnnotation(reason)}`);
    process.exit(1);
  }

  console.log(`::notice title=RunnerFuse Preflight::${sanitizeAnnotation(reason)}`);
  process.exit(0);
}

async function run() {
  const apiUrl = getInput('api-url');
  const apiKey = getInput('api-key');
  const failOpen = getInput('fail-open', 'false').toLowerCase() === 'true';
  const blockMacos = getInput('block-macos', 'false').toLowerCase() === 'true';
  const maxAttempt = Number.parseInt(getInput('max-attempt', '5'), 10);
  const timeoutMs = Number.parseInt(getInput('timeout-ms', '5000'), 10);

  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const workflow = process.env.GITHUB_WORKFLOW ?? 'CI';
  const branch = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || 'main';
  const actor = process.env.GITHUB_TRIGGERING_ACTOR || process.env.GITHUB_ACTOR || 'unknown';
  const runnerOs = process.env.RUNNER_OS ?? 'Linux';
  const runAttempt = Number.parseInt(process.env.GITHUB_RUN_ATTEMPT ?? '1', 10);

  // 1. Local guardrail: unexpected macOS 10x runner check
  if (blockMacos && runnerOs.toLowerCase().includes('mac')) {
    return finish({
      allowed: false,
      circuitState: 'OPEN',
      reason: `Local guard blocked macOS runner (${runnerOs}) — 10x billing rate ($0.08/min).`,
      dailySpendUsd: '$0.0000'
    });
  }

  // 2. Local guardrail: excessive re-run attempts on the same workflow run
  if (Number.isFinite(maxAttempt) && maxAttempt > 0 && Number.isFinite(runAttempt) && runAttempt > maxAttempt) {
    return finish({
      allowed: false,
      circuitState: 'OPEN',
      reason: `Local guard blocked workflow run attempt #${runAttempt} (max allowed: ${maxAttempt}).`,
      dailySpendUsd: '$0.0000'
    });
  }

  // 3. Offline local-only mode if api-url not configured
  if (!apiUrl) {
    return finish({
      allowed: true,
      circuitState: 'CLOSED',
      reason: 'Local RunnerFuse preflight guard passed (no remote api-url configured).',
      dailySpendUsd: '$0.0000'
    });
  }

  // 4. Remote RunnerFuse API preflight check
  let endpoint;
  try {
    const base = new URL(apiUrl);
    if (base.protocol !== 'https:' && base.protocol !== 'http:') {
      throw new Error(`Unsupported protocol: ${base.protocol}`);
    }
    endpoint = new URL('/api/preflight', base).toString();
  } catch (err) {
    return finish({
      allowed: failOpen,
      circuitState: failOpen ? 'CLOSED' : 'OPEN',
      reason: `Invalid RunnerFuse api-url: ${err instanceof Error ? err.message : String(err)}`,
      dailySpendUsd: '$0.0000'
    });
  }

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'RunnerFuse-Action/1.0'
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      redirect: 'error',
      body: JSON.stringify({
        repo,
        workflow,
        branch,
        actor,
        runnerOs,
        attempt: runAttempt
      }),
      signal: AbortSignal.timeout(Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000)
    });

    if (!response.ok) {
      const msg = `RunnerFuse preflight API returned HTTP ${response.status}.`;
      return finish({
        allowed: failOpen,
        circuitState: failOpen ? 'CLOSED' : 'OPEN',
        reason: failOpen ? `[fail-open] ${msg}` : msg,
        dailySpendUsd: '$0.0000'
      });
    }

    const data = await response.json();
    return finish({
      allowed: Boolean(data.allowed),
      circuitState: String(data.circuitState ?? (data.allowed ? 'CLOSED' : 'OPEN')),
      reason: String(data.reason ?? (data.allowed ? 'Preflight passed.' : 'Blocked by RunnerFuse.')),
      dailySpendUsd: String(data.dailySpendUsd ?? '$0.0000')
    });
  } catch (err) {
    const msg = `RunnerFuse preflight API error: ${err instanceof Error ? err.message : String(err)}`;
    return finish({
      allowed: failOpen,
      circuitState: failOpen ? 'CLOSED' : 'OPEN',
      reason: failOpen ? `[fail-open] ${msg}` : msg,
      dailySpendUsd: '$0.0000'
    });
  }
}

run();
