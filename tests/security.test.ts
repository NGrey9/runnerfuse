import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSafeContentDisposition, exportFinOpsCsv, sanitizeCsvCell } from '../src/core/csv.js';
import type { WorkflowRunRecord } from '../src/core/types.js';
import { sendWebhookAlert } from '../src/github/alerts.js';
import { signGitHubPayload, verifyGitHubWebhookSignature } from '../src/github/hmac.js';
import { escapeHtml, STRICT_DASHBOARD_CSP } from '../src/security/html.js';
import {
  isBlockedIp,
  safeFetchWithSsrfGuard,
  SsrfBlockedError,
  validateOutboundUrl
} from '../src/security/ssrf.js';
import { createRunnerFuseServer } from '../src/server/app.js';

describe('Security Controls: HMAC, SSRF Guard, CSV Injection, XSS & Strict CSP', () => {
  const activeServers: Server[] = [];

  afterEach(async () => {
    for (const srv of activeServers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('verifies GitHub X-Hub-Signature-256 on exact rawBody using timingSafeEqual (401 on invalid/missing, 200 on valid)', async () => {
    const secret = 'super-secret-webhook-key-2026';
    const rawBody = Buffer.from('{"zen":"Keep it logically awesome."}', 'utf8');
    const validSig = signGitHubPayload(rawBody, secret);

    expect(verifyGitHubWebhookSignature(rawBody, validSig, secret).valid).toBe(true);
    expect(verifyGitHubWebhookSignature(rawBody, undefined, secret).valid).toBe(false);
    expect(verifyGitHubWebhookSignature(rawBody, 'sha256=deadbeef', secret).valid).toBe(false);
    expect(
      verifyGitHubWebhookSignature(Buffer.from('{"zen":"tampered"}', 'utf8'), validSig, secret).valid
    ).toBe(false);
    expect(verifyGitHubWebhookSignature(rawBody, validSig, 'wrong-secret').valid).toBe(false);

    const { app } = createRunnerFuseServer({
      githubWebhookSecret: secret,
      logLevel: 'silent'
    });
    try {
      const noSigRes = await app.inject({
        method: 'POST',
        url: '/webhooks/github',
        headers: { 'content-type': 'application/json', 'x-github-event': 'ping' },
        payload: rawBody
      });
      expect(noSigRes.statusCode).toBe(401);

      const badSigRes = await app.inject({
        method: 'POST',
        url: '/webhooks/github',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'ping',
          'x-hub-signature-256': 'sha256=' + 'a'.repeat(64)
        },
        payload: rawBody
      });
      expect(badSigRes.statusCode).toBe(401);

      const okRes = await app.inject({
        method: 'POST',
        url: '/webhooks/github',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'ping',
          'x-hub-signature-256': validSig
        },
        payload: rawBody
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().ok).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('blocks IPv4 private, metadata 169.254.169.254, IPv4-mapped IPv6 (::ffff:127.0.0.1 & ::ffff:7f00:1), NAT64, Teredo, 6to4', async () => {
    // Direct IP checks
    const blockedIps = [
      '127.0.0.1',
      '127.1',
      '0x7f000001',
      '2130706433',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.10',
      '100.64.0.1',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1%eth0',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:10.0.0.5',
      '::ffff:0:127.0.0.1',
      '::ffff:0:169.254.169.254',
      '64:ff9b::127.0.0.1',
      '64:ff9b::7f00:1',
      '64:ff9b::169.254.169.254',
      '64:ff9b:1::1',
      '2001::1',
      '2002:7f00:1::1'
    ];

    for (const ip of blockedIps) {
      expect(isBlockedIp(ip), `Expected IP ${ip} to be blocked`).toBe(true);
    }

    // Public IPs must be permitted
    expect(isBlockedIp('93.184.216.34')).toBe(false);
    expect(isBlockedIp('1.1.1.1')).toBe(false);
    expect(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);

    // URL validation checks
    const blockedUrls = [
      'http://hooks.slack.com/services/T/B/X', // HTTP disallowed in prod
      'file:///etc/passwd',
      'https://user:pass@hooks.slack.com/services/T/B/X',
      'https://localhost/webhook',
      'https://127.0.0.1/webhook',
      'https://169.254.169.254/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:7f00:1]/hook',
      'https://[64:ff9b::169.254.169.254]/hook',
      'https://[fe80::1]/hook'
    ];

    for (const url of blockedUrls) {
      await expect(validateOutboundUrl(url), `Expected URL ${url} to be blocked`).rejects.toThrow(
        SsrfBlockedError
      );
    }

    // DNS resolution to private IP blocked
    await expect(
      validateOutboundUrl('https://rebind.attacker.example/hook', {
        dnsResolver: async () => [{ address: '169.254.169.254', family: 4 }]
      })
    ).rejects.toThrow(SsrfBlockedError);

    // DNS resolution to ::ffff:7f00:1 blocked
    await expect(
      validateOutboundUrl('https://ipv6-mapped.attacker.example/hook', {
        dnsResolver: async () => [{ address: '::ffff:7f00:1', family: 6 }]
      })
    ).rejects.toThrow(SsrfBlockedError);

    // Legitimate public HTTPS webhook passes
    const valid = await validateOutboundUrl('https://hooks.slack.com/services/T00/B00/XXXX', {
      dnsResolver: async () => [{ address: '54.230.12.10', family: 4 }]
    });
    expect(valid.hostname).toBe('hooks.slack.com');
  });

  it('blocks HTTP 3xx redirect to private/metadata IP without ever hitting the internal target', async () => {
    let internalHit = false;
    const internalServer = createServer((_req, res) => {
      internalHit = true;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('SECRET_METADATA_TOKEN');
    });
    activeServers.push(internalServer);
    await new Promise<void>((resolve) => internalServer.listen(0, '127.0.0.1', resolve));
    const internalPort = (internalServer.address() as { port: number }).port;

    const redirectorServer = createServer((_req, res) => {
      res.writeHead(302, {
        location: `http://127.0.0.1:${internalPort}/latest/meta-data/`
      });
      res.end();
    });
    activeServers.push(redirectorServer);
    await new Promise<void>((resolve) => redirectorServer.listen(0, '127.0.0.1', resolve));
    const redirectorPort = (redirectorServer.address() as { port: number }).port;

    // Even when initial test host is allowlisted, redirect target to private 127.0.0.1 MUST be blocked!
    await expect(
      safeFetchWithSsrfGuard(`http://127.0.0.1:${redirectorPort}/hook`, {
        allowHttpForTests: true,
        allowLoopbackHostsForTests: ['127.0.0.1'],
        allowValidatedRedirects: true
      })
    ).rejects.toThrow(SsrfBlockedError);

    expect(internalHit).toBe(false);

    // Also verify via sendWebhookAlert
    const alertRes = await sendWebhookAlert(
      `http://127.0.0.1:${redirectorPort}/hook`,
      'slack',
      {
        org: 'acme',
        repoFullName: 'acme/app',
        workflowName: 'CI',
        branch: 'main',
        actor: 'claude',
        ruleCode: 'RAPID_RERUN_LOOP',
        severity: 'critical',
        mode: 'dry_run',
        cancelled: false,
        summary: 'Loop test',
        dailySpendUsd: '$1.00',
        monthlySpendUsd: '$10.00'
      },
      {
        allowHttpForTests: true,
        allowLoopbackHostsForTests: ['127.0.0.1']
      }
    );
    expect(alertRes.sent).toBe(false);
    expect(alertRes.blockedBySsrf).toBe(true);
    expect(internalHit).toBe(false);
  });

  it('neutralizes CSV Formula Injection and sanitizes Content-Disposition filename', () => {
    expect(sanitizeCsvCell("=CMD|' /C calc'!A0")).toBe(`"'=CMD|' /C calc'!A0"`);
    expect(sanitizeCsvCell('+1+1')).toBe(`"'+1+1"`);
    expect(sanitizeCsvCell('-2+3')).toBe(`"'-2+3"`);
    expect(sanitizeCsvCell('@SUM(A1:A2)')).toBe(`"'@SUM(A1:A2)"`);
    expect(sanitizeCsvCell('\t=HYPERLINK("http://evil")')).toBe(`"'\t=HYPERLINK(""http://evil"")"`);
    expect(sanitizeCsvCell('   =1+1')).toBe(`"'   =1+1"`);
    expect(sanitizeCsvCell('safe-workflow')).toBe('safe-workflow');

    const fakeRun: WorkflowRunRecord = {
      org: 'acme',
      repoFullName: 'acme/app',
      runId: 1,
      runAttempt: 1,
      workflowId: 1,
      workflowName: '=IMPORTXML("http://evil.com","//a")',
      headBranch: '+evil-branch',
      headSha: 'abc1234',
      actor: '@attacker',
      actorCategory: 'human',
      eventTrigger: 'push',
      status: 'completed',
      conclusion: 'failure',
      prNumber: null,
      isPrivateRepo: true,
      jobCount: 1,
      billableMinutes: 2n,
      estimatedCostMicroCents: 1_600_000n,
      actualCostMicroCents: 1_600_000n,
      effectiveCostMicroCents: 1_600_000n,
      runnerOsSummary: 'linux',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:02:00.000Z',
      startedAt: '2026-12-26T00:00:00.000Z',
      completedAt: '2026-12-26T00:02:00.000Z'
    };

    const csv = exportFinOpsCsv([fakeRun]);
    expect(csv).toContain(`"'=IMPORTXML(""http://evil.com"",""//a"")"`);
    expect(csv).toContain(`"'+evil-branch"`);
    expect(csv).toContain(`"'@attacker"`);

    const header = buildSafeContentDisposition('../../evil\r\nSet-Cookie: pwn=1; ".csv', '2026-12-26T00:00:00Z');
    expect(header).not.toContain('\r');
    expect(header).not.toContain('\n');
    expect(header).not.toContain('..');
    expect(header).not.toContain('/');
    expect(header).toMatch(/^attachment; filename="runnerfuse-[A-Za-z0-9._-]+-2026-12-26\.csv"$/);
  });

  it('escapes all HTML XSS payloads on Dashboard (/), enforces strict CSP, and contains zero innerHTML or inline onclick', async () => {
    expect(escapeHtml('<script>alert("xss")</script>')).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
    );

    const { app, ledger } = createRunnerFuseServer({
      githubWebhookSecret: 'sec',
      logLevel: 'silent'
    });
    try {
      const xssPayload = '<img src=x onerror=alert(1)><script>alert(1)</script>';
      const nowIso = new Date().toISOString();
      ledger.upsertWorkflowRun({
        org: 'acme',
        repoFullName: 'acme/app',
        runId: 404,
        runAttempt: 1,
        workflowName: xssPayload,
        headBranch: 'feat/" onmouseover="alert(1)',
        headSha: 'abc1234',
        actor: '<svg/onload=alert(1)>',
        actorCategory: 'human',
        eventTrigger: 'push',
        status: 'completed',
        conclusion: 'failure',
        isPrivateRepo: true,
        billableMinutes: 1n,
        estimatedCostMicroCents: 800_000n,
        createdAt: nowIso,
        updatedAt: nowIso
      });

      const res = await app.inject({ method: 'GET', url: '/?org=acme' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-security-policy']).toBe(STRICT_DASHBOARD_CSP);
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['x-content-type-options']).toBe('nosniff');

      const html = res.body;
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).not.toContain('<img src=x onerror=alert(1)>');
      expect(html).not.toContain('<svg/onload=alert(1)>');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(html).not.toMatch(/\sonclick\s*=/i);
      expect(html).not.toContain('innerHTML');

      // Invalid org slug with XSS attempt MUST be rejected with 400 Bad Request
      const orgXssRes = await app.inject({
        method: 'GET',
        url: '/?org=%3Cscript%3Ealert(1)%3C/script%3E'
      });
      expect(orgXssRes.statusCode).toBe(400);
      expect(orgXssRes.body).not.toContain('<script>alert(1)</script>');

      // Also verify static dashboard.js has zero innerHTML or eval
      const jsRes = await app.inject({ method: 'GET', url: '/assets/dashboard.js' });
      expect(jsRes.statusCode).toBe(200);
      expect(jsRes.body).not.toContain('innerHTML');
      expect(jsRes.body).not.toContain('outerHTML');
      expect(jsRes.body).not.toContain('document.write');
      expect(jsRes.body).not.toMatch(/\beval\s*\(/);
    } finally {
      await app.close();
    }
  });
});
