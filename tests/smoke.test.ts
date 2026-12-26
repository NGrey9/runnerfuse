import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { signGitHubPayload } from '../src/github/hmac.js';
import { createRunnerFuseServer } from '../src/server/app.js';

describe('Live HTTP Server Smoke Test (Real TCP Port + On-Disk SQLite WAL)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves health, signed webhooks, dashboard HTML/assets, policy API, circuit controls, lint, and CSV export over real HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runnerfuse-smoke-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'live.sqlite');

    const webhookSecret = 'smoke-gh-secret';
    const apiKey = 'smoke-admin-key';
    const { app } = createRunnerFuseServer({
      databasePath: dbPath,
      githubWebhookSecret: webhookSecret,
      apiKey,
      defaultOrg: 'smoke-org',
      logLevel: 'silent'
    });

    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      // 1. /health verifies SQLite WAL mode on disk
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; journalMode: string };
      expect(health.ok).toBe(true);
      expect(health.journalMode).toBe('wal');

      // 2. Signed ping webhook
      const pingBody = JSON.stringify({ zen: 'Practicality beats purity.', hook_id: 99 });
      const pingRes = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'ping',
          'x-hub-signature-256': signGitHubPayload(pingBody, webhookSecret)
        },
        body: pingBody
      });
      expect(pingRes.status).toBe(200);

      // 3. Signed workflow_run + workflow_job webhook ingest
      const todayPrefix = new Date().toISOString().slice(0, 10);
      const jobPayload = JSON.stringify({
        action: 'completed',
        organization: { login: 'smoke-org' },
        repository: { full_name: 'smoke-org/api', private: true },
        sender: { login: 'dependabot[bot]', type: 'Bot' },
        workflow_job: {
          id: 500,
          run_id: 100,
          run_attempt: 1,
          name: 'unit-tests',
          labels: ['windows-2022'],
          status: 'completed',
          conclusion: 'success',
          started_at: `${todayPrefix}T00:00:00.000Z`,
          completed_at: `${todayPrefix}T00:03:05.000Z`
        }
      });
      const jobRes = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'workflow_job',
          'x-github-delivery': 'smoke-deliv-job-1',
          'x-hub-signature-256': signGitHubPayload(jobPayload, webhookSecret)
        },
        body: jobPayload
      });
      expect(jobRes.status).toBe(200);
      const jobData = (await jobRes.json()) as { billableMinutes: string; costUsd: string };
      expect(jobData.billableMinutes).toBe('4'); // ceil(185s / 60) = 4 min
      expect(jobData.costUsd).toBe('$0.0640'); // 4 * $0.016 = $0.064

      // 4. Dashboard HTML requires API key when configured (401 without key, 200 with Bearer key)
      const unauthDashRes = await fetch(`${baseUrl}/?org=smoke-org`);
      expect(unauthDashRes.status).toBe(401);
      expect(unauthDashRes.headers.get('content-security-policy')).toContain("script-src 'self'");
      const unauthHtml = await unauthDashRes.text();
      expect(unauthHtml).not.toContain('smoke-org/api');
      expect(unauthHtml).not.toContain('$0.0640');

      const dashRes = await fetch(`${baseUrl}/?org=smoke-org`, {
        headers: { authorization: `Bearer ${apiKey}` }
      });
      expect(dashRes.status).toBe(200);
      expect(dashRes.headers.get('content-security-policy')).toContain("script-src 'self'");
      const dashHtml = await dashRes.text();
      expect(dashHtml).toContain('Runner<span>Fuse</span>');
      expect(dashHtml).toContain('$0.0640');

      const cssRes = await fetch(`${baseUrl}/assets/dashboard.css`);
      expect(cssRes.status).toBe(200);

      // 5. Protected endpoints require API key (401 without key, 200 with Bearer key)
      const unauthRes = await fetch(`${baseUrl}/api/dashboard?org=smoke-org`);
      expect(unauthRes.status).toBe(401);

      const authDashRes = await fetch(`${baseUrl}/api/dashboard?org=smoke-org`, {
        headers: { authorization: `Bearer ${apiKey}` }
      });
      expect(authDashRes.status).toBe(200);

      // 6. Manual override & reset endpoints
      const ovRes = await fetch(`${baseUrl}/api/circuit/override?org=smoke-org`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          repo: 'smoke-org/api',
          scopeKey: 'repo',
          durationMinutes: 30,
          reason: 'Smoke test override'
        })
      });
      expect(ovRes.status).toBe(200);

      const resetRes = await fetch(`${baseUrl}/api/circuit/reset?org=smoke-org`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          repo: 'smoke-org/api',
          scopeKey: 'repo'
        })
      });
      expect(resetRes.status).toBe(200);

      // 7. CSV Export with sanitized Content-Disposition
      const csvRes = await fetch(`${baseUrl}/api/export/csv?org=smoke-org`, {
        headers: { authorization: `Bearer ${apiKey}` }
      });
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers.get('content-disposition')).toMatch(/^attachment; filename="runnerfuse-smoke-org-/);
      const csvText = await csvRes.text();
      expect(csvText).toContain('smoke-org/api');
      expect(csvText).toContain('0.0640');

      // 8. Lint API
      const lintRes = await fetch(`${baseUrl}/api/lint`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({ yaml: 'jobs:\n  build:\n    runs-on: ubuntu-latest\n' })
      });
      expect(lintRes.status).toBe(200);
      const lintData = (await lintRes.json()) as { result: { issues: unknown[] } };
      expect(lintData.result.issues.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });
});
