import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunnerFuseServer } from '../src/server/app.js';

const ACTION_YML_PATH = resolve(process.cwd(), 'action/action.yml');
const ACTION_SCRIPT_PATH = resolve(process.cwd(), 'action/dist/index.mjs');

interface ActionRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  githubOutput: string;
  stepSummary: string;
}

function runActionScript(
  envOverrides: Record<string, string>,
  tempDir: string
): Promise<ActionRunResult> {
  const outputPath = join(tempDir, 'github_output.txt');
  const summaryPath = join(tempDir, 'step_summary.md');
  writeFileSync(outputPath, '', 'utf8');
  writeFileSync(summaryPath, '', 'utf8');

  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [ACTION_SCRIPT_PATH],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_REPOSITORY: 'acme/demo',
          GITHUB_WORKFLOW: 'CI',
          GITHUB_REF_NAME: 'claude/auto-fix',
          GITHUB_ACTOR: 'claude-code',
          GITHUB_RUN_ATTEMPT: '1',
          RUNNER_OS: 'Linux',
          ...envOverrides
        }
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? Number((err as { code: number }).code)
            : err
              ? 1
              : 0;
        resolvePromise({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          githubOutput: readFileSync(outputPath, 'utf8'),
          stepSummary: readFileSync(summaryPath, 'utf8')
        });
      }
    );
  });
}

describe('Companion GitHub Action (action/action.yml + action/dist/index.mjs)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'runnerfuse-action-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defines valid action/action.yml pointing to dist/index.mjs on node24', () => {
    const yml = readFileSync(ACTION_YML_PATH, 'utf8');
    expect(yml).toContain("using: 'node24'");
    expect(yml).toContain("main: 'dist/index.mjs'");
    expect(yml).toContain('api-url:');
    expect(yml).toContain('block-macos:');
  });

  it('enforces local macOS 10x guard and max-attempt retry guard offline', async () => {
    const macBlocked = await runActionScript(
      { INPUT_BLOCK_MACOS: 'true', RUNNER_OS: 'macOS' },
      makeTempDir()
    );
    expect(macBlocked.exitCode).toBe(1);
    expect(macBlocked.stderr).toContain('::error title=RunnerFuse Circuit Breaker::');
    expect(macBlocked.githubOutput).toContain('allowed<<');
    expect(macBlocked.githubOutput).toContain('\nfalse\n');

    const attemptBlocked = await runActionScript(
      { INPUT_MAX_ATTEMPT: '3', GITHUB_RUN_ATTEMPT: '4' },
      makeTempDir()
    );
    expect(attemptBlocked.exitCode).toBe(1);
    expect(attemptBlocked.stepSummary).toContain('BLOCKED');
  });

  it('integrates live with RunnerFuse /api/preflight (allows CLOSED, blocks OPEN, honors Manual Override, and handles fail-open/fail-closed)', async () => {
    const apiKey = 'rf-action-live-key';
    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: 'sec',
      apiKey,
      logLevel: 'silent'
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

    try {
      // 1. Healthy CLOSED circuit -> exit 0
      const passRes = await runActionScript(
        { 'INPUT_API-URL': baseUrl, 'INPUT_API-KEY': apiKey },
        makeTempDir()
      );
      expect(passRes.exitCode).toBe(0);
      expect(passRes.stdout).toContain('::notice title=RunnerFuse Preflight::');
      expect(passRes.githubOutput).toContain('\ntrue\n');
      expect(passRes.githubOutput).toContain('\nCLOSED\n');

      // 2. Trip circuit to OPEN -> action blocks workflow with exit 1!
      ledger.tripCircuit({
        org: 'acme',
        repoFullName: 'acme/demo',
        scopeKey: 'workflow:CI',
        ruleCode: 'RAPID_RERUN_LOOP',
        reason: 'Runaway Claude Code retry storm',
        cooldownMinutes: 15
      });

      const blockedRes = await runActionScript(
        { 'INPUT_API-URL': baseUrl, 'INPUT_API-KEY': apiKey },
        makeTempDir()
      );
      expect(blockedRes.exitCode).toBe(1);
      expect(blockedRes.stderr).toContain('Runaway Claude Code retry storm');
      expect(blockedRes.githubOutput).toContain('\nOPEN\n');

      // 3. Grant Manual Override -> action allows hotfix run with exit 0!
      ledger.setManualOverride({
        org: 'acme',
        repoFullName: 'acme/demo',
        scopeKey: 'workflow:CI',
        durationMinutes: 30,
        reason: 'Emergency deploy',
        actor: 'lead-dev'
      });

      const overrideRes = await runActionScript(
        { 'INPUT_API-URL': baseUrl, 'INPUT_API-KEY': apiKey },
        makeTempDir()
      );
      expect(overrideRes.exitCode).toBe(0);
      expect(overrideRes.stepSummary).toContain('Manual override active');

      // 4. Fail-closed vs fail-open on wrong API key (HTTP 401)
      const failClosed = await runActionScript(
        { 'INPUT_API-URL': baseUrl, 'INPUT_API-KEY': 'wrong-key', 'INPUT_FAIL-OPEN': 'false' },
        makeTempDir()
      );
      expect(failClosed.exitCode).toBe(1);

      const failOpen = await runActionScript(
        { 'INPUT_API-URL': baseUrl, 'INPUT_API-KEY': 'wrong-key', 'INPUT_FAIL-OPEN': 'true' },
        makeTempDir()
      );
      expect(failOpen.exitCode).toBe(0);
      expect(failOpen.stdout).toContain('[fail-open]');
    } finally {
      await app.close();
    }
  });
});
