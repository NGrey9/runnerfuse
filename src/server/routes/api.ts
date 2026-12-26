import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  classifyActor,
  isOverrideActive,
  resolveEffectiveCircuitState
} from '../../core/breaker.js';
import { buildSafeContentDisposition, exportFinOpsCsv } from '../../core/csv.js';
import type { FinOpsLedger } from '../../core/ledger.js';
import { lintWorkflowYaml } from '../../core/linter.js';
import { centsToMicroCents, formatCentsUsd, formatMicroCentsUsd } from '../../core/pricing.js';
import type { SendAlertOptions } from '../../github/alerts.js';
import {
  assertSafeGitHubSegment,
  GitHubSecurityError,
  parseSafeRepoFullName
} from '../../github/canceller.js';
import { authorizeApiRequest } from '../../security/auth.js';
import { PLAN_ENTITLEMENTS, validatePolicyUpdatePayload } from '../../security/billing.js';
import { redactWebhookUrl } from '../../security/html.js';
import { SsrfBlockedError, validateOutboundUrl } from '../../security/ssrf.js';

export interface ApiRoutesDeps {
  readonly ledger: FinOpsLedger;
  readonly apiKey: string;
  readonly defaultOrg: string;
  readonly alertOptions?: SendAlertOptions;
}

function extractValidatedOrgParam(
  request: FastifyRequest,
  defaultOrg: string
): { ok: true; org: string } | { ok: false; error: string } {
  const query = (request.query ?? {}) as Record<string, unknown>;
  if (query.org === undefined || query.org === null || String(query.org).trim() === '') {
    return { ok: true, org: defaultOrg };
  }
  if (typeof query.org !== 'string') {
    return { ok: false, error: 'Query parameter "org" must be a valid GitHub organization slug.' };
  }
  const raw = query.org.trim();
  try {
    return { ok: true, org: assertSafeGitHubSegment(raw, 'owner') };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof GitHubSecurityError ? err.message : 'Invalid org query parameter.'
    };
  }
}

function serializePolicyPublic(policy: ReturnType<FinOpsLedger['getOrCreateOrgPolicy']>) {
  return {
    org: policy.org,
    plan: policy.plan,
    planLabel: PLAN_ENTITLEMENTS[policy.plan].label,
    isEnterprise: policy.isEnterprise,
    maxPrivateRepos: policy.maxPrivateRepos,
    billingStatus: policy.billingStatus,
    mode: policy.mode,
    rapidRerunThreshold: policy.rapidRerunThreshold,
    rapidRerunWindowMinutes: policy.rapidRerunWindowMinutes,
    consecutiveFailureThreshold: policy.consecutiveFailureThreshold,
    aiFailureThreshold: policy.aiFailureThreshold,
    dailyBudgetCents: policy.dailyBudgetCents,
    dailyBudgetUsd: formatCentsUsd(policy.dailyBudgetCents),
    monthlyBudgetCents: policy.monthlyBudgetCents,
    monthlyBudgetUsd: formatCentsUsd(policy.monthlyBudgetCents),
    spendWarningPercent: policy.spendWarningPercent,
    maxMatrixJobs: policy.maxMatrixJobs,
    allowMacosRunners: policy.allowMacosRunners,
    maxRunnerCores: policy.maxRunnerCores,
    maxSingleRunMinutes: policy.maxSingleRunMinutes,
    maxSingleRunCents: policy.maxSingleRunCents,
    forcePushThreshold: policy.forcePushThreshold,
    rapidPushThreshold: policy.rapidPushThreshold,
    forcePushWindowMinutes: policy.forcePushWindowMinutes,
    cooldownMinutes: policy.cooldownMinutes,
    alertWebhookConfigured: Boolean(policy.alertWebhookUrl),
    alertWebhookRedacted: redactWebhookUrl(policy.alertWebhookUrl),
    alertProvider: policy.alertProvider,
    commentOnCancel: policy.commentOnCancel,
    updatedAt: policy.updatedAt
  };
}

export function registerApiRoutes(app: FastifyInstance, deps: ApiRoutesDeps): void {
  const { ledger, apiKey, defaultOrg, alertOptions } = deps;

  app.get('/health', async (_request, reply) => {
    return reply.code(200).send({
      ok: true,
      service: 'runnerfuse',
      journalMode: ledger.getJournalMode(),
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/dashboard', async (request, reply) => {
    if (!authorizeApiRequest(request, apiKey)) {
      return reply.code(401).send({ ok: false, error: 'Unauthorized API key.' });
    }
    const orgCheck = extractValidatedOrgParam(request, defaultOrg);
    if (!orgCheck.ok) {
      return reply.code(400).send({ ok: false, error: orgCheck.error });
    }
    const org = orgCheck.org;
    const now = new Date();
    const policy = ledger.getOrgPolicyOrDefault(org);
    const spend = ledger.getSpendSummary(org, now);
    const circuits = ledger.listCircuitStates(org).map((c) => ({
      ...c,
      effectiveState: resolveEffectiveCircuitState(c, now.getTime()),
      overrideActive: isOverrideActive(c, now.getTime())
    }));
    const runs = ledger.listRecentRuns(org, 50).map((r) => ({
      ...r,
      billableMinutes: r.billableMinutes.toString(),
      estimatedCostMicroCents: r.estimatedCostMicroCents.toString(),
      actualCostMicroCents: r.actualCostMicroCents.toString(),
      effectiveCostMicroCents: r.effectiveCostMicroCents.toString(),
      costUsd: formatMicroCentsUsd(r.effectiveCostMicroCents, 4)
    }));
    const auditLogs = ledger.listAuditLogs(org, 40);

    return reply.code(200).send({
      ok: true,
      org,
      policy: serializePolicyPublic(policy),
      spend: {
        dailyMicroCents: spend.dailyMicroCents.toString(),
        dailyCents: spend.dailyCents.toString(),
        dailyUsd: spend.dailyUsd,
        monthlyMicroCents: spend.monthlyMicroCents.toString(),
        monthlyCents: spend.monthlyCents.toString(),
        monthlyUsd: spend.monthlyUsd,
        totalRunsToday: spend.totalRunsToday,
        totalRunsMonth: spend.totalRunsMonth,
        aiAgentRunsMonth: spend.aiAgentRunsMonth,
        aiAgentSpendUsdMonth: spend.aiAgentSpendUsdMonth
      },
      privateReposTracked: ledger.countPrivateReposTracked(org),
      circuits,
      runs,
      auditLogs
    });
  });

  app.get('/api/org/policy', async (request, reply) => {
    if (!authorizeApiRequest(request, apiKey)) {
      return reply.code(401).send({ ok: false, error: 'Unauthorized API key.' });
    }
    const orgCheck = extractValidatedOrgParam(request, defaultOrg);
    if (!orgCheck.ok) {
      return reply.code(400).send({ ok: false, error: orgCheck.error });
    }
    const policy = ledger.getOrgPolicyOrDefault(orgCheck.org);
    return reply.code(200).send({
      ok: true,
      policy: serializePolicyPublic(policy)
    });
  });

  app.put('/api/org/policy', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!authorizeApiRequest(request, apiKey)) {
      return reply.code(401).send({ ok: false, error: 'Unauthorized API key.' });
    }
    const orgCheck = extractValidatedOrgParam(request, defaultOrg);
    if (!orgCheck.ok) {
      return reply.code(400).send({ ok: false, error: orgCheck.error });
    }
    const org = orgCheck.org;
    const validation = validatePolicyUpdatePayload(request.body);

    if (!validation.ok) {
      if (validation.statusCode === 403) {
        ledger.appendAuditLog({
          org,
          eventType: 'POLICY_FORBIDDEN',
          actor: 'api-client',
          details: {
            forbiddenKeys: validation.forbiddenKeys ?? [],
            error: validation.error
          }
        });
      }
      return reply.code(validation.statusCode).send({
        ok: false,
        error: validation.error
      });
    }

    // Validate alertWebhookUrl against SSRF before persisting
    if (validation.patch.alertWebhookUrl) {
      try {
        await validateOutboundUrl(validation.patch.alertWebhookUrl, alertOptions);
      } catch (err) {
        const msg = err instanceof SsrfBlockedError ? err.message : 'Invalid alert webhook URL.';
        ledger.appendAuditLog({
          org,
          eventType: 'ALERT_BLOCKED',
          actor: 'api-client',
          details: { reason: msg }
        });
        return reply.code(400).send({
          ok: false,
          code: 'SSRF_BLOCKED',
          error: msg
        });
      }
    }

    const updated = ledger.updateOrgPolicy(org, validation.patch, 'api-client');
    return reply.code(200).send({
      ok: true,
      policy: serializePolicyPublic(updated)
    });
  });

  app.post('/api/circuit/reset', async (request, reply) => {
    if (!authorizeApiRequest(request, apiKey)) {
      return reply.code(401).send({ ok: false, error: 'Unauthorized API key.' });
    }
    const orgCheck = extractValidatedOrgParam(request, defaultOrg);
    if (!orgCheck.ok) {
      return reply.code(400).send({ ok: false, error: orgCheck.error });
    }
    const org = orgCheck.org;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const repoRaw = typeof body.repo === 'string' ? body.repo.trim() : '';
    const scopeKey = typeof body.scopeKey === 'string' && body.scopeKey.trim() ? body.scopeKey.trim() : 'repo';
    const actor = typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim().slice(0, 80) : 'operator';
    const reason =
      typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 300)
        : 'Manual cooldown reset';

    let safeRepoFullName: string;
    try {
      const parsed = parseSafeRepoFullName(repoRaw);
      if (parsed.owner.toLowerCase() !== org.toLowerCase()) {
        return reply.code(403).send({
          ok: false,
          error: `Cross-organization access denied: repo owner "${parsed.owner}" does not belong to org "${org}".`
        });
      }
      safeRepoFullName = `${parsed.owner}/${parsed.repo}`;
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error: err instanceof GitHubSecurityError ? err.message : 'Invalid repo parameter.'
      });
    }

    const circuit = ledger.closeCircuit({
      org,
      repoFullName: safeRepoFullName,
      scopeKey,
      actor,
      reason,
      manual: true
    });

    return reply.code(200).send({ ok: true, circuit });
  });

  app.post('/api/circuit/override', async (request, reply) => {
    if (!authorizeApiRequest(request, apiKey)) {
      return reply.code(401).send({ ok: false, error: 'Unauthorized API key.' });
    }
    const orgCheck = extractValidatedOrgParam(request, defaultOrg);
    if (!orgCheck.ok) {
      return reply.code(400).send({ ok: false, error: orgCheck.error });
    }
    const org = orgCheck.org;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const repoRaw = typeof body.repo === 'string' ? body.repo.trim() : '';
    const scopeKey = typeof body.scopeKey === 'string' && body.scopeKey.trim() ? body.scopeKey.trim() : 'repo';
    const durationMinutes =
      typeof body.durationMinutes === 'number' &&
      Number.isInteger(body.durationMinutes) &&
      body.durationMinutes >= 1 &&
      body.durationMinutes <= 1440
        ? body.durationMinutes
        : 60;
    const actor = typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim().slice(0, 80) : 'operator';
    const reason =
      typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 300)
        : 'Manual emergency override';

    let safeRepoFullName: string;
    try {
      const parsed = parseSafeRepoFullName(repoRaw);
      if (parsed.owner.toLowerCase() !== org.toLowerCase()) {
        return reply.code(403).send({
          ok: false,
          error: `Cross-organization access denied: repo owner "${parsed.owner}" does not belong to org "${org}".`
        });
      }
      safeRepoFullName = `${parsed.owner}/${parsed.repo}`;
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error: err instanceof GitHubSecurityError ? err.message : 'Invalid repo parameter.'
      });
    }

    const circuit = ledger.setManualOverride({
      org,
      repoFullName: safeRepoFullName,
      scopeKey,
      durationMinutes,
      reason,
      actor
    });

    return reply.code(200).send({ ok: true, circuit });
  });

  /**
   * Companion GitHub Action preflight-guard endpoint:
   * Evaluates circuit state, spend cap, macOS policy, and AI-agent loop status BEFORE expensive jobs start.
   */
  app.post('/api/preflight', async (request, reply) => {
    if (!authorizeApiRequest(request, apiKey)) {
      return reply.code(401).send({ ok: false, error: 'Unauthorized API key.' });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const repoRaw = typeof body.repo === 'string' ? body.repo.trim() : '';
    const workflow = typeof body.workflow === 'string' && body.workflow.trim() ? body.workflow.trim() : 'CI';
    const branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : 'main';
    const actor = typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'unknown';
    const runnerOs = typeof body.runnerOs === 'string' ? body.runnerOs.toLowerCase() : 'linux';

    let owner: string;
    let repoFullName: string;
    try {
      const parsed = parseSafeRepoFullName(repoRaw);
      owner = parsed.owner;
      repoFullName = `${parsed.owner}/${parsed.repo}`;
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error: err instanceof GitHubSecurityError ? err.message : 'Invalid repo.'
      });
    }

    // Strict cross-org anti-spoofing: if body.org is supplied, it MUST match repo owner
    if (body.org !== undefined && body.org !== null && String(body.org).trim() !== '') {
      if (typeof body.org !== 'string') {
        return reply.code(400).send({ ok: false, error: 'Field "org" must be a valid GitHub org slug.' });
      }
      let requestedOrg: string;
      try {
        requestedOrg = assertSafeGitHubSegment(body.org.trim(), 'owner');
      } catch (err) {
        return reply.code(400).send({
          ok: false,
          error: err instanceof GitHubSecurityError ? err.message : 'Invalid org.'
        });
      }
      if (requestedOrg.toLowerCase() !== owner.toLowerCase()) {
        return reply.code(403).send({
          ok: false,
          error: `Cross-organization access denied: org "${requestedOrg}" does not match repository owner "${owner}".`
        });
      }
    }

    const org = owner;
    const now = new Date();
    const nowMs = now.getTime();
    const policy = ledger.getOrgPolicyOrDefault(org);
    const spend = ledger.getSpendSummary(org, now);
    const actorInfo = classifyActor(actor, { headBranch: branch });

    const repoCircuit = ledger.getCircuitState(org, repoFullName, 'repo');
    const wfCircuit = ledger.getCircuitState(org, repoFullName, `workflow:${workflow}`);
    const repoState = resolveEffectiveCircuitState(repoCircuit, nowMs);
    const wfState = resolveEffectiveCircuitState(wfCircuit, nowMs);
    const override = isOverrideActive(repoCircuit, nowMs) || isOverrideActive(wfCircuit, nowMs);

    const reasons: string[] = [];
    let circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';

    if (repoState === 'OPEN' || wfState === 'OPEN') {
      circuitState = 'OPEN';
      const activeCircuit = repoState === 'OPEN' ? repoCircuit : wfCircuit;
      reasons.push(activeCircuit?.tripReason ?? 'Circuit breaker is OPEN.');
    } else if (repoState === 'HALF_OPEN' || wfState === 'HALF_OPEN') {
      circuitState = 'HALF_OPEN';
    }

    if (policy.dailyBudgetCents > 0 && spend.dailyMicroCents >= centsToMicroCents(policy.dailyBudgetCents)) {
      circuitState = 'OPEN';
      reasons.push(`Daily spend cap (${formatCentsUsd(policy.dailyBudgetCents)}) exceeded (${spend.dailyUsd}).`);
    }

    if (policy.monthlyBudgetCents > 0 && spend.monthlyMicroCents >= centsToMicroCents(policy.monthlyBudgetCents)) {
      circuitState = 'OPEN';
      reasons.push(`Monthly spend cap (${formatCentsUsd(policy.monthlyBudgetCents)}) exceeded (${spend.monthlyUsd}).`);
    }

    if (!policy.allowMacosRunners && runnerOs.includes('mac')) {
      reasons.push('macOS runners are disabled by RunnerFuse org policy.');
    }

    const windowStartIso = new Date(
      nowMs - policy.rapidRerunWindowMinutes * 60_000
    ).toISOString();
    const recentRuns = ledger.countRecentRuns(repoFullName, branch, workflow, windowStartIso);
    if (recentRuns >= policy.rapidRerunThreshold) {
      circuitState = 'OPEN';
      reasons.push(
        `Rapid re-run loop threshold hit (${recentRuns}/${policy.rapidRerunThreshold} runs in ${policy.rapidRerunWindowMinutes}m).`
      );
    }

    const blocked = reasons.length > 0 && !override && policy.mode === 'active_kill';

    return reply.code(200).send({
      ok: true,
      allowed: !blocked,
      mode: policy.mode,
      overrideActive: override,
      circuitState,
      actorCategory: actorInfo.category,
      dailySpendUsd: spend.dailyUsd,
      monthlySpendUsd: spend.monthlyUsd,
      reason:
        reasons.length > 0
          ? override
            ? `Manual override active; bypassed: ${reasons.join(' | ')}`
            : policy.mode === 'dry_run'
              ? `[DRY-RUN] Would block: ${reasons.join(' | ')}`
              : reasons.join(' | ')
          : 'Preflight checks passed.'
    });
  });

  app.get('/api/export/csv', async (request, reply) => {
    if (!authorizeApiRequest(request, apiKey)) {
      return reply.code(401).send({ ok: false, error: 'Unauthorized API key.' });
    }
    const orgCheck = extractValidatedOrgParam(request, defaultOrg);
    if (!orgCheck.ok) {
      return reply.code(400).send({ ok: false, error: orgCheck.error });
    }
    const org = orgCheck.org;
    const runs = ledger.listRecentRuns(org, 1000);
    const csvContent = exportFinOpsCsv(runs);
    const disposition = buildSafeContentDisposition(org, new Date().toISOString());

    return reply
      .code(200)
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', disposition)
      .header('Cache-Control', 'no-store')
      .send(csvContent);
  });

  app.post('/api/lint', async (request, reply) => {
    if (!authorizeApiRequest(request, apiKey)) {
      return reply.code(401).send({ ok: false, error: 'Unauthorized API key.' });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const yaml = typeof body.yaml === 'string' ? body.yaml : '';
    if (!yaml.trim() || yaml.length > 200_000) {
      return reply.code(400).send({
        ok: false,
        error: 'Field "yaml" must be a non-empty workflow YAML string (max 200KB).'
      });
    }
    return reply.code(200).send({
      ok: true,
      result: lintWorkflowYaml(yaml)
    });
  });
}
