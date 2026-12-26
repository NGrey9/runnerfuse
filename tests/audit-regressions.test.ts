import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { signGitHubPayload } from '../src/github/hmac.js';
import { decodePolarWebhookKey, verifyPolarWebhookSignature } from '../src/security/billing.js';
import { STRICT_DASHBOARD_CSP } from '../src/security/html.js';
import { createRunnerFuseServer } from '../src/server/app.js';

describe('Security & Correctness Audit Regressions', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('Finding #1 [CRITICAL]: locks GET / when apiKey is configured, prevents cross-org leak, rejects bad org slug, and never pollutes org_policies on GET', async () => {
    const apiKey = 'rf_prod_secret_key';
    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: 'gh-sec',
      apiKey,
      defaultOrg: 'default-org',
      logLevel: 'silent'
    });

    try {
      const nowIso = new Date().toISOString();
      ledger.upsertWorkflowRun({
        org: 'acme-victim',
        repoFullName: 'acme-victim/secret-monorepo',
        runId: 9901,
        runAttempt: 1,
        workflowName: 'SecretProdDeploy',
        headBranch: 'claude/internal-hotfix',
        headSha: 'abc1234',
        actor: 'claude-code',
        actorCategory: 'ai_agent',
        eventTrigger: 'push',
        status: 'completed',
        conclusion: 'failure',
        isPrivateRepo: true,
        billableMinutes: 10n,
        estimatedCostMicroCents: 80_000_000n,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      ledger.tripCircuit({
        org: 'acme-victim',
        repoFullName: 'acme-victim/secret-monorepo',
        scopeKey: 'workflow:SecretProdDeploy',
        ruleCode: 'RAPID_RERUN_LOOP',
        reason: 'Confidential loop trip',
        cooldownMinutes: 15
      });

      // 1. Unauthenticated GET /?org=acme-victim MUST return 401 and leak ZERO private telemetry
      const unauthVictim = await app.inject({ method: 'GET', url: '/?org=acme-victim' });
      expect(unauthVictim.statusCode).toBe(401);
      expect(unauthVictim.headers['content-security-policy']).toBe(STRICT_DASHBOARD_CSP);
      expect(unauthVictim.body).not.toContain('secret-monorepo');
      expect(unauthVictim.body).not.toContain('SecretProdDeploy');
      expect(unauthVictim.body).not.toContain('claude/internal-hotfix');
      expect(unauthVictim.body).not.toContain('Confidential loop trip');
      expect(unauthVictim.body).not.toContain('$0.8000');
      expect(unauthVictim.body).not.toContain('innerHTML');
      expect(unauthVictim.body).not.toMatch(/\sonclick\s*=/i);

      // 2. Unauthenticated GET /?org=unauth-spam-org-999 MUST NOT insert into org_policies
      const unauthSpam = await app.inject({ method: 'GET', url: '/?org=unauth-spam-org-999' });
      expect(unauthSpam.statusCode).toBe(401);
      expect(ledger.hasOrgPolicyRow('unauth-spam-org-999')).toBe(false);

      // 3. Even authenticated read-only GETs MUST NOT pollute org_policies
      const authReadOnly = await app.inject({
        method: 'GET',
        url: '/?org=nonexistent-ro-org',
        headers: { authorization: `Bearer ${apiKey}` }
      });
      expect(authReadOnly.statusCode).toBe(200);
      expect(ledger.hasOrgPolicyRow('nonexistent-ro-org')).toBe(false);

      const authApiRo = await app.inject({
        method: 'GET',
        url: '/api/org/policy?org=nonexistent-ro-org-2',
        headers: { 'x-runnerfuse-api-key': apiKey }
      });
      expect(authApiRo.statusCode).toBe(200);
      expect(ledger.hasOrgPolicyRow('nonexistent-ro-org-2')).toBe(false);

      // 4. Invalid org slug returns 400 Bad Request
      const badOrg = await app.inject({
        method: 'GET',
        url: '/?org=..%2Fevil-org',
        headers: { authorization: `Bearer ${apiKey}` }
      });
      expect(badOrg.statusCode).toBe(400);

      // 5. Authenticated GET /?org=acme-victim returns 200 with full telemetry
      const authVictim = await app.inject({
        method: 'GET',
        url: '/?org=acme-victim',
        headers: { authorization: `Bearer ${apiKey}` }
      });
      expect(authVictim.statusCode).toBe(200);
      expect(authVictim.body).toContain('acme-victim/secret-monorepo');
      expect(authVictim.body).toContain('SecretProdDeploy');
    } finally {
      await app.close();
    }
  });

  it('Finding #2 [HIGH]: blocks cross-org spoofing & spend leak on POST /api/preflight with 403 Forbidden', async () => {
    const apiKey = 'rf_preflight_key';
    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: 'gh-sec',
      apiKey,
      logLevel: 'silent'
    });

    try {
      const nowIso = new Date().toISOString();
      ledger.updateOrgPolicy('acme-victim', { allowMacosRunners: false });
      ledger.upsertWorkflowRun({
        org: 'acme-victim',
        repoFullName: 'acme-victim/secret-monorepo',
        runId: 111,
        runAttempt: 1,
        workflowName: 'CI',
        headBranch: 'main',
        headSha: 'abcdef1',
        actor: 'alice',
        actorCategory: 'human',
        eventTrigger: 'push',
        status: 'completed',
        conclusion: 'success',
        isPrivateRepo: true,
        billableMinutes: 100n,
        estimatedCostMicroCents: 80_000_000n,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      ledger.tripCircuit({
        org: 'acme-victim',
        repoFullName: 'acme-victim/secret-monorepo',
        scopeKey: 'repo',
        ruleCode: 'SPEND_CAP_EXCEEDED',
        reason: 'Daily cap hit',
        cooldownMinutes: 15
      });

      // Legitimate preflight is blocked as expected
      const normal = await app.inject({
        method: 'POST',
        url: '/api/preflight',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { repo: 'acme-victim/secret-monorepo', runnerOs: 'macOS' }
      });
      expect(normal.statusCode).toBe(200);
      expect(normal.json().allowed).toBe(false);
      expect(normal.json().circuitState).toBe('OPEN');

      // Bypass attempt: spoofing body.org="fresh-spoofed-org" for acme-victim repo -> 403 Forbidden!
      const bypass = await app.inject({
        method: 'POST',
        url: '/api/preflight',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: {
          repo: 'acme-victim/secret-monorepo',
          org: 'fresh-spoofed-org',
          runnerOs: 'macOS'
        }
      });
      expect(bypass.statusCode).toBe(403);
      expect(ledger.hasOrgPolicyRow('fresh-spoofed-org')).toBe(false);

      // Spend leak attempt: attacker repo with body.org="acme-victim" -> 403 Forbidden!
      const spendLeak = await app.inject({
        method: 'POST',
        url: '/api/preflight',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: {
          repo: 'attacker/r',
          org: 'acme-victim'
        }
      });
      expect(spendLeak.statusCode).toBe(403);
      expect(spendLeak.body).not.toContain('$0.8000');
    } finally {
      await app.close();
    }
  });

  it('Finding #3 [HIGH]: handles out-of-order workflow_job arriving before workflow_run without breaking AI loop detection, attribution, or public repo flag', async () => {
    const secret = 'ooo-secret';
    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: secret,
      logLevel: 'silent'
    });

    async function sendSigned(event: string, deliveryId: string, bodyObj: Record<string, unknown>) {
      const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
      return app.inject({
        method: 'POST',
        url: '/webhooks/github',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': deliveryId,
          'x-hub-signature-256': signGitHubPayload(raw, secret)
        },
        payload: raw
      });
    }

    try {
      // Send 5 failing runs on PUBLIC repo ooo-org/app where workflow_job arrives BEFORE workflow_run
      for (let i = 1; i <= 5; i++) {
        const nowIso = new Date().toISOString();
        const runId = 5000 + i;

        const jobRes = await sendSigned('workflow_job', `ooo-job-${i}`, {
          action: 'queued',
          organization: { login: 'ooo-org' },
          repository: { full_name: 'ooo-org/app', private: false },
          sender: { login: 'claude-code[bot]', type: 'Bot' },
          workflow_job: {
            id: 6000 + i,
            run_id: runId,
            run_attempt: 1,
            name: 'test',
            labels: ['ubuntu-latest'],
            status: 'queued',
            started_at: nowIso
          }
        });
        expect(jobRes.statusCode).toBe(200);

        const runRes = await sendSigned('workflow_run', `ooo-run-${i}`, {
          action: 'completed',
          organization: { login: 'ooo-org' },
          repository: { full_name: 'ooo-org/app', private: false },
          sender: { login: 'claude-code[bot]', type: 'Bot' },
          workflow_run: {
            id: runId,
            run_attempt: 1,
            workflow_id: 12,
            name: 'CI',
            head_branch: 'claude/fix-tests',
            head_sha: `deadbee${i}`,
            status: 'completed',
            conclusion: 'failure',
            event: 'push',
            created_at: nowIso,
            updated_at: nowIso
          }
        });
        expect(runRes.statusCode).toBe(200);
        if (i === 3) {
          // AI failure threshold is 3 -> MUST trip CONSECUTIVE_FAILURE_LOOP on 3rd failure!
          expect(runRes.json().action).toBe('trip_and_cancel');
          expect(runRes.json().ruleCode).toBe('CONSECUTIVE_FAILURE_LOOP');
        }
      }

      const run1 = ledger.getWorkflowRun('ooo-org/app', 5001, 1);
      expect(run1).not.toBeNull();
      expect(run1?.workflowName).toBe('CI');
      expect(run1?.headBranch).toBe('claude/fix-tests');
      expect(run1?.actor).toBe('claude-code[bot]');
      expect(run1?.actorCategory).toBe('ai_agent');
      expect(run1?.isPrivateRepo).toBe(false);

      // Public repo MUST NOT be counted as a private repo
      expect(ledger.countPrivateReposTracked('ooo-org')).toBe(0);

      const spend = ledger.getSpendSummary('ooo-org');
      expect(spend.aiAgentRunsMonth).toBe(5);

      const recentRuns = ledger.countRecentRuns(
        'ooo-org/app',
        'claude/fix-tests',
        'CI',
        new Date(Date.now() - 15 * 60_000).toISOString()
      );
      expect(recentRuns).toBe(5);

      const consecutiveFailures = ledger.countConsecutiveFailures(
        'ooo-org/app',
        'claude/fix-tests',
        'CI',
        'claude-code[bot]'
      );
      expect(consecutiveFailures).toBe(5);

      const circuits = ledger.listCircuitStates('ooo-org');
      expect(circuits.length).toBeGreaterThan(0);
      expect(circuits[0]?.state).toBe('OPEN');
    } finally {
      await app.close();
    }
  });

  it('Finding #4 [HIGH]: hardens Polar.sh event allowlist, partial-update non-downgrade, strict timestamp/base64, and org slug validation', async () => {
    // 1. Strict whsec_ base64 validation
    expect(decodePolarWebhookKey('whsec_!!!not-base64!!!')).toBeNull();
    expect(decodePolarWebhookKey('whsec_abc')).toBeNull();
    const badKeyVerify = verifyPolarWebhookSignature({
      rawBody: Buffer.from('{}'),
      secret: 'whsec_!!!not-base64!!!',
      webhookId: 'msg_1',
      webhookTimestamp: String(Math.floor(Date.now() / 1000)),
      webhookSignature: 'v1,AAAA'
    });
    expect(badKeyVerify.valid).toBe(false);

    const rawKey = Buffer.from('polar-strict-secret-key-32bytes!', 'utf8');
    const polarSecret = `whsec_${rawKey.toString('base64')}`;
    const nowSec = Math.floor(Date.now() / 1000);

    // 2. Strict integer timestamp validation rejects trailing garbage
    const garbageTs = `${nowSec}abc-garbage`;
    const bodyBuf = Buffer.from('{"type":"subscription.active"}', 'utf8');
    const sigForGarbageTs = createHmac('sha256', rawKey)
      .update(`msg_garbage.${garbageTs}.${bodyBuf.toString('utf8')}`)
      .digest('base64');
    expect(
      verifyPolarWebhookSignature({
        rawBody: bodyBuf,
        secret: polarSecret,
        webhookId: 'msg_garbage',
        webhookTimestamp: garbageTs,
        webhookSignature: `v1,${sigForGarbageTs}`,
        nowSeconds: nowSec
      }).valid
    ).toBe(false);

    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: 'gh-sec',
      polarWebhookSecret: polarSecret,
      logLevel: 'silent'
    });

    async function sendPolar(id: string, payloadObj: Record<string, unknown>, tsOverride?: string) {
      const payloadStr = JSON.stringify(payloadObj);
      const ts = tsOverride ?? String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', rawKey)
        .update(`${id}.${ts}.${payloadStr}`)
        .digest('base64');
      return app.inject({
        method: 'POST',
        url: '/webhooks/polar',
        headers: {
          'content-type': 'application/json',
          'webhook-id': id,
          'webhook-timestamp': ts,
          'webhook-signature': `v1,${sig}`
        },
        payload: payloadStr
      });
    }

    try {
      // 3. Reject unsanitized metadata.github_org with 400
      const badOrgRes = await sendPolar('msg_bad_org', {
        type: 'subscription.created',
        data: {
          id: 'sub_bad',
          status: 'active',
          product: { name: 'Scale' },
          metadata: { github_org: '../evil org\r\n<svg>' }
        }
      });
      expect(badOrgRes.statusCode).toBe(400);

      // 4. Reject garbage timestamp header with 401
      const badTsRes = await sendPolar(
        'msg_bad_ts',
        {
          type: 'subscription.created',
          data: { status: 'active', product: { name: 'Scale' }, metadata: { github_org: 'polar-org' } }
        },
        `${nowSec}abc-garbage`
      );
      expect(badTsRes.statusCode).toBe(401);

      // 5. Upgrade polar-org to Scale via valid subscription.created (active)
      const upRes = await sendPolar('msg_up_scale', {
        type: 'subscription.created',
        data: {
          id: 'sub_scale_1',
          customer_id: 'cust_1',
          status: 'active',
          product: { name: 'RunnerFuse Scale Unlimited' },
          metadata: { github_org: 'polar-org' }
        }
      });
      expect(upRes.statusCode).toBe(200);
      expect(upRes.json().plan).toBe('scale');
      expect(ledger.getOrgPolicyOrDefault('polar-org').plan).toBe('scale');

      // 6. Non-subscription event checkout.updated MUST NOT downgrade Scale -> Free
      const checkoutRes = await sendPolar('msg_checkout_upd', {
        type: 'checkout.updated',
        data: {
          id: 'chk_1',
          status: 'active',
          metadata: { github_org: 'polar-org' }
        }
      });
      expect(checkoutRes.statusCode).toBe(200);
      expect(checkoutRes.json().applied).toBe(false);
      expect(ledger.getOrgPolicyOrDefault('polar-org').plan).toBe('scale');

      // 7. Non-subscription event benefit_grant.created MUST NOT unlock Scale on a Free org
      const benefitRes = await sendPolar('msg_benefit_grant', {
        type: 'benefit_grant.created',
        data: {
          id: 'bg_1',
          status: 'active',
          product: { name: 'RunnerFuse Scale Unlimited' },
          metadata: { github_org: 'free-target-org' }
        }
      });
      expect(benefitRes.statusCode).toBe(200);
      expect(benefitRes.json().applied).toBe(false);
      expect(ledger.getOrgPolicyOrDefault('free-target-org').plan).toBe('free');

      // 8. Partial subscription.updated missing data.product MUST NOT downgrade Scale -> Free
      const partialRes = await sendPolar('msg_partial_upd', {
        type: 'subscription.updated',
        data: {
          id: 'sub_scale_1',
          status: 'active',
          metadata: { github_org: 'polar-org' }
        }
      });
      expect(partialRes.statusCode).toBe(200);
      expect(partialRes.json().applied).toBe(false);
      expect(ledger.getOrgPolicyOrDefault('polar-org').plan).toBe('scale');
    } finally {
      await app.close();
    }
  });

  it('Finding #5 [MEDIUM]: enforces maxPrivateRepos (Free = 1 private repo) on webhooks while keeping public repos unlimited', async () => {
    const cancelRequests: string[] = [];
    const mockGitHub = createServer((req, res) => {
      cancelRequests.push(req.url ?? '');
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end('{}');
    });
    servers.push(mockGitHub);
    await new Promise<void>((resolve) => mockGitHub.listen(0, '127.0.0.1', resolve));
    const port = (mockGitHub.address() as { port: number }).port;

    const secret = 'paywall-secret';
    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: secret,
      githubToken: 'ghs_tok',
      cancellerOptions: {
        apiBaseUrl: `http://127.0.0.1:${port}`,
        allowCustomBaseUrlForTests: true
      },
      logLevel: 'silent'
    });

    async function sendRun(deliveryId: string, repo: string, isPrivate: boolean, runId: number) {
      const raw = Buffer.from(
        JSON.stringify({
          action: 'requested',
          organization: { login: 'free-org' },
          repository: { full_name: `free-org/${repo}`, private: isPrivate },
          sender: { login: 'claude-code', type: 'User' },
          workflow_run: {
            id: runId,
            run_attempt: 1,
            name: 'CI',
            head_branch: 'main',
            head_sha: 'abcdef1',
            status: 'queued',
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
          'x-hub-signature-256': signGitHubPayload(raw, secret)
        },
        payload: raw
      });
    }

    try {
      // Lower rapidRerunThreshold=2 to confirm blocked repos do NOT trigger active_kill cancel
      ledger.updateOrgPolicy('free-org', { rapidRerunThreshold: 2, mode: 'active_kill' });

      // 1st private repo allowed on Free tier (maxPrivateRepos = 1)
      const p1 = await sendRun('pw-1', 'priv-1', true, 101);
      expect(p1.statusCode).toBe(200);
      expect(p1.json().planLimitExceeded).toBeUndefined();
      expect(ledger.countPrivateReposTracked('free-org')).toBe(1);

      // Subsequent events on the SAME 1st private repo remain allowed
      const p1Again = await sendRun('pw-1b', 'priv-1', true, 102);
      expect(p1Again.statusCode).toBe(200);
      expect(p1Again.json().planLimitExceeded).toBeUndefined();
      expect(p1Again.json().cancelled).toBe(true);
      expect(cancelRequests).toContain('/repos/free-org/priv-1/actions/runs/102/cancel');

      // 2nd and 3rd private repos MUST be blocked by Free paywall (no ingest, no active_kill!)
      const p2 = await sendRun('pw-2', 'priv-2', true, 201);
      expect(p2.statusCode).toBe(200);
      expect(p2.json().planLimitExceeded).toBe(true);
      expect(p2.json().upgradeRequired).toBe(true);
      expect(p2.json().maxPrivateRepos).toBe(1);
      expect(ledger.getWorkflowRun('free-org/priv-2', 201, 1)).toBeNull();

      const p3 = await sendRun('pw-3', 'priv-3', true, 301);
      expect(p3.statusCode).toBe(200);
      expect(p3.json().planLimitExceeded).toBe(true);
      expect(ledger.countPrivateReposTracked('free-org')).toBe(1);
      expect(cancelRequests.some((u) => u.includes('priv-2') || u.includes('priv-3'))).toBe(false);

      // Unlimited public repos MUST remain allowed on Free tier
      for (let i = 1; i <= 3; i++) {
        const pub = await sendRun(`pw-pub-${i}`, `pub-${i}`, false, 400 + i);
        expect(pub.statusCode).toBe(200);
        expect(pub.json().planLimitExceeded).toBeUndefined();
        expect(ledger.getWorkflowRun(`free-org/pub-${i}`, 400 + i, 1)).not.toBeNull();
      }
      expect(ledger.countPrivateReposTracked('free-org')).toBe(1);

      // Audit log recorded PLAN_LIMIT_EXCEEDED and maintains valid SHA-256 chain
      const audits = ledger.listAuditLogs('free-org', 20);
      expect(audits.some((a) => a.eventType === 'PLAN_LIMIT_EXCEEDED')).toBe(true);
      expect(ledger.verifyAuditChain().valid).toBe(true);
    } finally {
      await app.close();
    }
  });
});
