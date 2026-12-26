import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { GitHubSecurityError, SafeGitHubCanceller } from '../src/github/canceller.js';
import { signGitHubPayload } from '../src/github/hmac.js';
import { createRunnerFuseServer } from '../src/server/app.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

async function startMockHttpServer(): Promise<{
  server: Server;
  baseUrl: string;
  requests: RecordedRequest[];
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body
      });
      if ((req.url ?? '').endsWith('/cancel')) {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end('{}');
      } else {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end('{"id":1}');
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { server, baseUrl: `http://127.0.0.1:${port}`, requests };
}

describe('GitHub App E2E Integration: All 4 AI Loops, Mock GitHub Cancel, Dry-Run, Polar.sh & Policy 403 Guard', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('rejects owner/repo path/SSRF injection and locks production host to https://api.github.com', () => {
    expect(
      () => new SafeGitHubCanceller({ token: 'ghs_test', apiBaseUrl: 'https://evil.attacker.com' })
    ).toThrow(GitHubSecurityError);

    const canceller = new SafeGitHubCanceller({ token: 'ghs_test' });
    expect(canceller.buildCancelUrl('acme-org', 'web_app.v2', 12345).toString()).toBe(
      'https://api.github.com/repos/acme-org/web_app.v2/actions/runs/12345/cancel'
    );

    const badOwners = ['..', '.', 'acme/evil', 'acme?x=1', 'acme#frag', 'acme@evil.com', 'acme\\test', ''];
    for (const bad of badOwners) {
      expect(() => canceller.buildCancelUrl(bad, 'repo', 10)).toThrow(GitHubSecurityError);
      expect(() => canceller.buildCancelUrl('owner', bad, 10)).toThrow(GitHubSecurityError);
    }
  });

  it('triggers real auto-cancel + PR comment + Slack alert on Rapid Re-Run loop, enforces idempotency, and respects Dry-Run mode', async () => {
    const mockGitHub = await startMockHttpServer();
    const mockSlack = await startMockHttpServer();
    servers.push(mockGitHub.server, mockSlack.server);

    const secret = 'gh-webhook-secret-e2e';
    const apiKey = 'rf-test-api-key';
    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: secret,
      githubToken: 'ghs_live_mock_token',
      apiKey,
      cancellerOptions: {
        apiBaseUrl: mockGitHub.baseUrl,
        allowCustomBaseUrlForTests: true
      },
      alertOptions: {
        allowHttpForTests: true,
        allowLoopbackHostsForTests: ['127.0.0.1']
      },
      logLevel: 'silent'
    });

    try {
      // Configure org policy with lower threshold (3 runs) & mock Slack webhook
      const policyRes = await app.inject({
        method: 'PUT',
        url: '/api/org/policy?org=acme',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: {
          mode: 'active_kill',
          rapidRerunThreshold: 3,
          rapidRerunWindowMinutes: 15,
          alertWebhookUrl: `${mockSlack.baseUrl}/slack`,
          alertProvider: 'slack',
          commentOnCancel: true
        }
      });
      expect(policyRes.statusCode).toBe(200);

      async function sendWorkflowRun(deliveryId: string, runId: number) {
        const body = Buffer.from(
          JSON.stringify({
            action: 'requested',
            organization: { login: 'acme' },
            repository: { full_name: 'acme/agent-repo', private: true },
            sender: { login: 'claude-code', type: 'User' },
            workflow_run: {
              id: runId,
              run_attempt: 1,
              workflow_id: 77,
              name: 'Test Suite',
              head_branch: 'claude/fix-types',
              head_sha: 'abcdef1234567890',
              status: 'queued',
              conclusion: null,
              event: 'push',
              pull_requests: [{ number: 42 }],
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            }
          }),
          'utf8'
        );
        return app.inject({
          method: 'POST',
          url: '/webhooks/github',
          headers: {
            'content-type': 'application/json',
            'x-github-event': 'workflow_run',
            'x-github-delivery': deliveryId,
            'x-hub-signature-256': signGitHubPayload(body, secret)
          },
          payload: body
        });
      }

      // Run 1 & 2 allowed
      const r1 = await sendWorkflowRun('deliv-run-1', 1001);
      expect(r1.statusCode).toBe(200);
      expect(r1.json().action).toBe('allow');

      // Duplicate delivery of deliv-run-1 MUST be ignored idempotently!
      const r1Dup = await sendWorkflowRun('deliv-run-1', 1001);
      expect(r1Dup.statusCode).toBe(200);
      expect(r1Dup.json().duplicate).toBe(true);
      expect(mockGitHub.requests.length).toBe(0);

      const r2 = await sendWorkflowRun('deliv-run-2', 1002);
      expect(r2.json().action).toBe('allow');
      expect(mockGitHub.requests.length).toBe(0);

      // Run 3 hits rapidRerunThreshold=3 -> trips circuit, calls GitHub cancel API, posts PR #42 comment, alerts Slack!
      const r3 = await sendWorkflowRun('deliv-run-3', 1003);
      expect(r3.statusCode).toBe(200);
      const r3Json = r3.json();
      expect(r3Json.action).toBe('trip_and_cancel');
      expect(r3Json.ruleCode).toBe('RAPID_RERUN_LOOP');
      expect(r3Json.cancelled).toBe(true);

      expect(mockGitHub.requests.length).toBe(2);
      expect(mockGitHub.requests[0]!.method).toBe('POST');
      expect(mockGitHub.requests[0]!.url).toBe('/repos/acme/agent-repo/actions/runs/1003/cancel');
      expect(mockGitHub.requests[0]!.headers.authorization).toBe('Bearer ghs_live_mock_token');
      expect(mockGitHub.requests[1]!.url).toBe('/repos/acme/agent-repo/issues/42/comments');
      expect(mockGitHub.requests[1]!.body).toContain('RAPID_RERUN_LOOP');

      expect(mockSlack.requests.length).toBe(1);
      expect(mockSlack.requests[0]!.body).toContain('[RUN CANCELLED]');

      // Switch to Dry-Run mode -> Run 4 sees OPEN circuit, sends [DRY-RUN] alert, does NOT call GitHub cancel API!
      await app.inject({
        method: 'PUT',
        url: '/api/org/policy?org=acme',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { mode: 'dry_run' }
      });

      const ghCountBeforeDryRun = mockGitHub.requests.length;
      const r4 = await sendWorkflowRun('deliv-run-4', 1004);
      expect(r4.json().action).toBe('trip_and_cancel');
      expect(r4.json().cancelled).toBe(false);
      expect(mockGitHub.requests.length).toBe(ghCountBeforeDryRun);
      expect(mockSlack.requests.length).toBe(2);
      expect(mockSlack.requests[1]!.body).toContain('[DRY-RUN]');

      expect(ledger.verifyAuditChain().valid).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('auto-cancels on Matrix Fan-out Spike, Disallowed macOS Runner, Spend Cap Exceeded, and Force-Push Thrashing', async () => {
    const mockGitHub = await startMockHttpServer();
    servers.push(mockGitHub.server);

    const secret = 'gh-secret-patterns';
    const apiKey = 'rf-key-patterns';
    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: secret,
      githubToken: 'ghs_token',
      apiKey,
      cancellerOptions: {
        apiBaseUrl: mockGitHub.baseUrl,
        allowCustomBaseUrlForTests: true
      },
      logLevel: 'silent'
    });

    try {
      // Grant beta org Pro tier (15 private repos) so this test can exercise 3 distinct private repos
      ledger.applyBillingEntitlement({
        org: 'beta',
        plan: 'pro',
        isEnterprise: false,
        maxPrivateRepos: 15,
        billingStatus: 'active',
        polarSubscriptionId: 'sub_beta_pro',
        polarCustomerId: 'cust_beta'
      });

      await app.inject({
        method: 'PUT',
        url: '/api/org/policy?org=beta',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: {
          mode: 'active_kill',
          allowMacosRunners: false,
          maxMatrixJobs: 3,
          dailyBudgetCents: 100, // $1.00 daily cap
          forcePushThreshold: 3,
          commentOnCancel: false
        }
      });

      async function sendSigned(event: string, deliveryId: string, payloadObj: Record<string, unknown>) {
        const body = Buffer.from(JSON.stringify(payloadObj), 'utf8');
        return app.inject({
          method: 'POST',
          url: '/webhooks/github',
          headers: {
            'content-type': 'application/json',
            'x-github-event': event,
            'x-github-delivery': deliveryId,
            'x-hub-signature-256': signGitHubPayload(body, secret)
          },
          payload: body
        });
      }

      const todayPrefix = new Date().toISOString().slice(0, 10);

      // Pattern 3A: Disallowed macOS runner job triggers immediate cancel
      const macJobRes = await sendSigned('workflow_job', 'job-mac-1', {
        action: 'in_progress',
        organization: { login: 'beta' },
        repository: { full_name: 'beta/ios', private: true },
        sender: { login: 'codex', type: 'User' },
        workflow_job: {
          id: 7001,
          run_id: 8001,
          run_attempt: 1,
          name: 'ios-build',
          labels: ['macos-14'],
          status: 'in_progress',
          started_at: `${todayPrefix}T00:01:00.000Z`,
          completed_at: `${todayPrefix}T00:03:00.000Z`
        }
      });
      expect(macJobRes.statusCode).toBe(200);
      expect(macJobRes.json().ruleCode).toBe('DISALLOWED_RUNNER_SPIKE');
      expect(macJobRes.json().cancelled).toBe(true);
      expect(mockGitHub.requests.some((r) => r.url === '/repos/beta/ios/actions/runs/8001/cancel')).toBe(true);

      // Pattern 3B: Matrix Fan-out Spike (> maxMatrixJobs=3 parallel jobs on single run)
      for (let j = 1; j <= 4; j++) {
        const mRes = await sendSigned('workflow_job', `job-matrix-${j}`, {
          action: 'in_progress',
          organization: { login: 'beta' },
          repository: { full_name: 'beta/matrix-app', private: true },
          sender: { login: 'claude-code', type: 'User' },
          workflow_job: {
            id: 7100 + j,
            run_id: 8100,
            run_attempt: 1,
            name: `matrix-shard-${j}`,
            labels: ['ubuntu-latest'],
            status: 'in_progress',
            started_at: `${todayPrefix}T00:01:00.000Z`
          }
        });
        expect(mRes.statusCode).toBe(200);
        if (j <= 3) {
          expect(mRes.json().action).toBe('allow');
        } else {
          expect(mRes.json().action).toBe('trip_and_cancel');
          expect(mRes.json().ruleCode).toBe('MATRIX_FANOUT_SPIKE');
          expect(mRes.json().cancelled).toBe(true);
        }
      }
      expect(mockGitHub.requests.some((r) => r.url === '/repos/beta/matrix-app/actions/runs/8100/cancel')).toBe(true);

      // Pattern 2: Spend Cap Exceeded ($1.00 cap exceeded by 16-core runner running 20 mins = $1.28)
      const spendJobRes = await sendSigned('workflow_job', 'job-spend-1', {
        action: 'completed',
        organization: { login: 'beta' },
        repository: { full_name: 'beta/ml', private: true },
        sender: { login: 'alice', type: 'User' },
        workflow_job: {
          id: 7002,
          run_id: 8002,
          run_attempt: 1,
          name: 'heavy-test',
          labels: ['ubuntu-24.04-16-cores'],
          status: 'completed',
          conclusion: 'success',
          started_at: `${todayPrefix}T00:01:00.000Z`,
          completed_at: `${todayPrefix}T00:21:00.000Z`
        }
      });
      expect(spendJobRes.json().ruleCode).toBe('SPEND_CAP_EXCEEDED');
      expect(spendJobRes.json().cancelled).toBe(true);

      // Pattern 4: Force-Push Thrashing on a fresh repo with an active in_progress run
      await app.inject({
        method: 'PUT',
        url: '/api/org/policy?org=gamma',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { mode: 'active_kill', forcePushThreshold: 3, commentOnCancel: false }
      });

      await sendSigned('workflow_run', 'gamma-active-run', {
        action: 'in_progress',
        organization: { login: 'gamma' },
        repository: { full_name: 'gamma/service', private: true },
        sender: { login: 'cursor-agent', type: 'User' },
        workflow_run: {
          id: 9500,
          run_attempt: 1,
          name: 'CI',
          head_branch: 'cursor/refactor',
          head_sha: '1111111',
          status: 'in_progress',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
      });

      for (let i = 1; i <= 3; i++) {
        const pushRes = await sendSigned('push', `gamma-force-push-${i}`, {
          ref: 'refs/heads/cursor/refactor',
          forced: true,
          before: `000000${i}`,
          after: `abcdef${i}`,
          commits: [{ id: `abcdef${i}`, message: 'retry fix' }],
          organization: { login: 'gamma' },
          repository: { full_name: 'gamma/service', private: true },
          sender: { login: 'cursor-agent', type: 'User' }
        });
        if (i < 3) {
          expect(pushRes.json().action).toBe('allow');
        } else {
          expect(pushRes.json().action).toBe('trip_and_cancel');
          expect(pushRes.json().ruleCode).toBe('FORCE_PUSH_THRASHING');
          expect(pushRes.json().cancelledRunIds).toContain(9500);
        }
      }
      expect(mockGitHub.requests.some((r) => r.url === '/repos/gamma/service/actions/runs/9500/cancel')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('blocks plan/isEnterprise bypass via PUT /api/org/policy with 403 Forbidden, enforces Polar.sh whsec_<base64> & status gating, and isolates cross-org circuit controls', async () => {
    const apiKey = 'rf-billing-key';
    const rawPolarKey = Buffer.from('polar-standard-webhook-32byte-key', 'utf8');
    const polarSecret = `whsec_${rawPolarKey.toString('base64')}`;
    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: 'gh-sec',
      polarWebhookSecret: polarSecret,
      apiKey,
      logLevel: 'silent'
    });

    function signPolarStandard(whId: string, whTs: string, payloadStr: string): string {
      const sigBase64 = createHmac('sha256', rawPolarKey)
        .update(`${whId}.${whTs}.${payloadStr}`)
        .digest('base64');
      return `v1,${sigBase64}`;
    }

    try {
      // 1. Attempt to self-upgrade plan to 'scale' -> MUST return 403 Forbidden!
      const bypass1 = await app.inject({
        method: 'PUT',
        url: '/api/org/policy?org=startup-vn',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { plan: 'scale', dailyBudgetCents: 5000 }
      });
      expect(bypass1.statusCode).toBe(403);

      // 2. Attempt to set isEnterprise or maxPrivateRepos -> MUST return 403 Forbidden!
      const bypass2 = await app.inject({
        method: 'PUT',
        url: '/api/org/policy?org=startup-vn',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { isEnterprise: true }
      });
      expect(bypass2.statusCode).toBe(403);

      const bypass3 = await app.inject({
        method: 'PUT',
        url: '/api/org/policy?org=startup-vn',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { maxPrivateRepos: 9999 }
      });
      expect(bypass3.statusCode).toBe(403);

      // 2b. Attempt to save SSRF alertWebhookUrl (metadata IP or IPv4-mapped IPv6) -> MUST be rejected!
      const ssrfMeta = await app.inject({
        method: 'PUT',
        url: '/api/org/policy?org=startup-vn',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { alertWebhookUrl: 'https://169.254.169.254/latest/meta-data/' }
      });
      expect(ssrfMeta.statusCode).toBe(400);
      expect(ssrfMeta.json().code).toBe('SSRF_BLOCKED');

      const ssrfMappedV6 = await app.inject({
        method: 'PUT',
        url: '/api/org/policy?org=startup-vn',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { alertWebhookUrl: 'https://[::ffff:7f00:1]/admin' }
      });
      expect(ssrfMappedV6.statusCode).toBe(400);
      expect(ssrfMappedV6.json().code).toBe('SSRF_BLOCKED');

      // 2c. Cross-org circuit reset / override isolation -> MUST return 403 Forbidden!
      const crossReset = await app.inject({
        method: 'POST',
        url: '/api/circuit/reset?org=startup-vn',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { repo: 'other-org/prod-api', scopeKey: 'repo' }
      });
      expect(crossReset.statusCode).toBe(403);

      const crossOverride = await app.inject({
        method: 'POST',
        url: '/api/circuit/override?org=startup-vn',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { repo: 'other-org/prod-api', scopeKey: 'repo', durationMinutes: 30 }
      });
      expect(crossOverride.statusCode).toBe(403);

      // Verify org is still on 'free' plan
      expect(ledger.getOrCreateOrgPolicy('startup-vn').plan).toBe('free');
      expect(ledger.getOrCreateOrgPolicy('startup-vn').isEnterprise).toBe(false);

      const whTs = String(Math.floor(Date.now() / 1000));

      // 3. Unsigned / wrong-secret Polar webhook rejected with 401
      const badPolar = await app.inject({
        method: 'POST',
        url: '/webhooks/polar',
        headers: {
          'content-type': 'application/json',
          'webhook-id': 'msg_bad',
          'webhook-timestamp': whTs,
          'webhook-signature': 'v1,invalidbase64signature=='
        },
        payload: JSON.stringify({ type: 'subscription.created', data: { status: 'active', metadata: { github_org: 'startup-vn' } } })
      });
      expect(badPolar.statusCode).toBe(401);

      // 4. Polar subscription.created with status="incomplete" (abandoned checkout) MUST NOT upgrade Free org!
      const incompletePayload = JSON.stringify({
        type: 'subscription.created',
        data: {
          id: 'sub_polar_incomplete',
          customer_id: 'cust_vn_001',
          status: 'incomplete',
          product: { name: 'RunnerFuse Scale Unlimited' },
          metadata: { github_org: 'startup-vn' }
        }
      });
      const incompleteRes = await app.inject({
        method: 'POST',
        url: '/webhooks/polar',
        headers: {
          'content-type': 'application/json',
          'webhook-id': 'msg_polar_incomplete',
          'webhook-timestamp': whTs,
          'webhook-signature': signPolarStandard('msg_polar_incomplete', whTs, incompletePayload)
        },
        payload: incompletePayload
      });
      expect(incompleteRes.statusCode).toBe(200);
      expect(incompleteRes.json().applied).toBe(false);
      expect(incompleteRes.json().plan).toBe('free');
      expect(ledger.getOrCreateOrgPolicy('startup-vn').plan).toBe('free');
      expect(ledger.getOrCreateOrgPolicy('startup-vn').isEnterprise).toBe(false);

      // 5. Properly signed whsec_<base64> Polar.sh webhook with status="active" upgrades org to Scale!
      const activePayload = JSON.stringify({
        type: 'subscription.created',
        data: {
          id: 'sub_polar_999',
          customer_id: 'cust_vn_001',
          status: 'active',
          product: { name: 'RunnerFuse Scale Unlimited' },
          metadata: { github_org: 'startup-vn' }
        }
      });
      const goodPolar = await app.inject({
        method: 'POST',
        url: '/webhooks/polar',
        headers: {
          'content-type': 'application/json',
          'webhook-id': 'msg_polar_001',
          'webhook-timestamp': whTs,
          'webhook-signature': signPolarStandard('msg_polar_001', whTs, activePayload)
        },
        payload: activePayload
      });
      expect(goodPolar.statusCode).toBe(200);
      expect(goodPolar.json().applied).toBe(true);
      expect(goodPolar.json().plan).toBe('scale');
      expect(ledger.getOrCreateOrgPolicy('startup-vn').isEnterprise).toBe(true);
      expect(ledger.getOrCreateOrgPolicy('startup-vn').maxPrivateRepos).toBe(10000);

      // 6. Polar subscription.updated with status="unpaid" MUST downgrade back to Free!
      const unpaidPayload = JSON.stringify({
        type: 'subscription.updated',
        data: {
          id: 'sub_polar_999',
          customer_id: 'cust_vn_001',
          status: 'unpaid',
          product: { name: 'RunnerFuse Scale Unlimited' },
          metadata: { github_org: 'startup-vn' }
        }
      });
      const unpaidRes = await app.inject({
        method: 'POST',
        url: '/webhooks/polar',
        headers: {
          'content-type': 'application/json',
          'webhook-id': 'msg_polar_unpaid',
          'webhook-timestamp': whTs,
          'webhook-signature': signPolarStandard('msg_polar_unpaid', whTs, unpaidPayload)
        },
        payload: unpaidPayload
      });
      expect(unpaidRes.statusCode).toBe(200);
      expect(unpaidRes.json().plan).toBe('free');
      expect(unpaidRes.json().billingStatus).toBe('past_due');
      expect(ledger.getOrCreateOrgPolicy('startup-vn').plan).toBe('free');
      expect(ledger.getOrCreateOrgPolicy('startup-vn').isEnterprise).toBe(false);
    } finally {
      await app.close();
    }
  });
});
