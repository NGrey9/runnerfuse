import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  classifyActor,
  evaluatePushBreaker,
  evaluateWorkflowBreaker,
  resolveEffectiveCircuitState
} from '../../core/breaker.js';
import type { FinOpsLedger } from '../../core/ledger.js';
import { calculateJobCost } from '../../core/pricing.js';
import type { BreakerEvaluation, OrgPolicy } from '../../core/types.js';
import { sendWebhookAlert, type SendAlertOptions } from '../../github/alerts.js';
import {
  assertSafeGitHubSegment,
  GitHubSecurityError,
  parseSafeRepoFullName,
  type SafeGitHubCanceller
} from '../../github/canceller.js';
import { verifyGitHubWebhookSignature } from '../../github/hmac.js';
import {
  resolvePolarSubscriptionUpdate,
  verifyPolarWebhookSignature
} from '../../security/billing.js';

export interface WebhookRoutesDeps {
  readonly ledger: FinOpsLedger;
  readonly canceller: SafeGitHubCanceller;
  readonly githubWebhookSecret: string;
  readonly polarWebhookSecret: string;
  readonly alertOptions?: SendAlertOptions;
}

interface RawBodyRequest extends FastifyRequest {
  rawBody?: Buffer;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function extractString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function extractNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function getEffectiveCircuit(
  ledger: FinOpsLedger,
  org: string,
  repoFullName: string,
  workflowScopeKey: string,
  nowMs: number
) {
  const repoCircuit = ledger.getCircuitState(org, repoFullName, 'repo');
  if (repoCircuit && resolveEffectiveCircuitState(repoCircuit, nowMs) === 'OPEN') {
    return { circuit: repoCircuit, scopeKey: 'repo' };
  }
  const wfCircuit = ledger.getCircuitState(org, repoFullName, workflowScopeKey);
  if (wfCircuit) {
    return { circuit: wfCircuit, scopeKey: workflowScopeKey };
  }
  return { circuit: repoCircuit, scopeKey: workflowScopeKey };
}

async function dispatchAlertIfConfigured(
  ledger: FinOpsLedger,
  policy: OrgPolicy,
  params: {
    repoFullName: string;
    workflowName: string;
    branch: string;
    actor: string;
    runId?: number | null;
    evaluation: BreakerEvaluation;
    cancelled: boolean;
    dailySpendUsd: string;
    monthlySpendUsd: string;
  },
  alertOptions?: SendAlertOptions
): Promise<{ sent: boolean; blockedBySsrf: boolean }> {
  if (!policy.alertWebhookUrl || !params.evaluation.primaryFinding) {
    return { sent: false, blockedBySsrf: false };
  }

  const res = await sendWebhookAlert(
    policy.alertWebhookUrl,
    policy.alertProvider,
    {
      org: policy.org,
      repoFullName: params.repoFullName,
      workflowName: params.workflowName,
      branch: params.branch,
      actor: params.actor,
      runId: params.runId ?? null,
      ruleCode: params.evaluation.primaryFinding.ruleCode,
      severity: params.evaluation.primaryFinding.severity,
      mode: policy.mode,
      cancelled: params.cancelled,
      summary: params.evaluation.summary,
      dailySpendUsd: params.dailySpendUsd,
      monthlySpendUsd: params.monthlySpendUsd
    },
    alertOptions
  );

  ledger.appendAuditLog({
    org: policy.org,
    repoFullName: params.repoFullName,
    runId: params.runId ?? null,
    eventType: res.blockedBySsrf ? 'ALERT_BLOCKED' : 'ALERT_SENT',
    actor: 'runnerfuse',
    ruleCode: params.evaluation.primaryFinding.ruleCode,
    details: {
      provider: policy.alertProvider,
      sent: res.sent,
      blockedBySsrf: res.blockedBySsrf,
      statusCode: res.statusCode,
      error: res.error ?? null
    }
  });

  return { sent: res.sent, blockedBySsrf: res.blockedBySsrf };
}

export function registerWebhookRoutes(app: FastifyInstance, deps: WebhookRoutesDeps): void {
  const { ledger, canceller, githubWebhookSecret, polarWebhookSecret, alertOptions } = deps;

  app.post('/webhooks/github', async (request: RawBodyRequest, reply: FastifyReply) => {
    const rawBody = request.rawBody;
    const signature = request.headers['x-hub-signature-256'];
    const verification = verifyGitHubWebhookSignature(rawBody, signature, githubWebhookSecret);

    if (!verification.valid) {
      return reply.code(401).send({
        ok: false,
        error: verification.reason ?? 'Invalid GitHub webhook signature.'
      });
    }

    const event = extractString(request.headers['x-github-event']).toLowerCase();
    const deliveryId = extractString(request.headers['x-github-delivery']).trim();
    const payload = (request.body ?? {}) as Record<string, unknown>;

    if (!event) {
      return reply.code(400).send({ ok: false, error: 'Missing X-GitHub-Event header.' });
    }

    // 1. Ping event
    if (event === 'ping') {
      return reply.code(200).send({
        ok: true,
        event: 'ping',
        zen: extractString(payload.zen, 'RunnerFuse ready'),
        hookId: extractNumber(payload.hook_id)
      });
    }

    if (!deliveryId) {
      return reply.code(400).send({ ok: false, error: 'Missing X-GitHub-Delivery header.' });
    }

    const repoObj = (payload.repository ?? {}) as Record<string, unknown>;
    const repoFullNameRaw = extractString(repoObj.full_name);
    const orgObj = (payload.organization ?? {}) as Record<string, unknown>;
    const installObj = (payload.installation ?? {}) as Record<string, unknown>;
    const installAccount = (installObj.account ?? {}) as Record<string, unknown>;

    let org = extractString(orgObj.login) || extractString(installAccount.login);
    let safeOwner = '';
    let safeRepo = '';

    if (repoFullNameRaw) {
      try {
        const parsed = parseSafeRepoFullName(repoFullNameRaw);
        safeOwner = parsed.owner;
        safeRepo = parsed.repo;
        if (!org) org = safeOwner;
      } catch (err) {
        const msg = err instanceof GitHubSecurityError ? err.message : 'Invalid repository name.';
        return reply.code(400).send({ ok: false, error: msg });
      }
    }

    const repoFullName = safeOwner && safeRepo ? `${safeOwner}/${safeRepo}` : '';
    const payloadHash = sha256Hex(rawBody!);

    // Atomic idempotency claim on X-GitHub-Delivery
    const claimed = ledger.claimDelivery(deliveryId, event, payloadHash, org || null, repoFullName || null);
    if (!claimed) {
      return reply.code(200).send({
        ok: true,
        duplicate: true,
        deliveryId,
        event
      });
    }

    // 2. Installation event
    if (event === 'installation') {
      const action = extractString(payload.action, 'created');
      const targetOrg = org || 'default-org';
      const policy = ledger.getOrCreateOrgPolicy(targetOrg);
      ledger.appendAuditLog({
        org: targetOrg,
        eventType: 'POLICY_UPDATED',
        actor: extractString((payload.sender as Record<string, unknown> | undefined)?.login, 'github'),
        details: { installationAction: action, installationId: extractNumber(installObj.id) }
      });
      return reply.code(200).send({
        ok: true,
        event: 'installation',
        action,
        org: policy.org,
        plan: policy.plan
      });
    }

    if (!repoFullName) {
      return reply.code(400).send({ ok: false, error: 'Missing repository.full_name in webhook payload.' });
    }

    const policy = ledger.getOrCreateOrgPolicy(org);
    const isPrivateRepo = repoObj.private !== false;
    const senderObj = (payload.sender ?? {}) as Record<string, unknown>;
    const senderLogin = extractString(senderObj.login, 'unknown');
    const senderType = extractString(senderObj.type, 'User');
    const now = new Date();
    const nowMs = now.getTime();

    // Enforce plan maxPrivateRepos limit on private repositories (Free = 1, Pro = 15, Scale = unlimited).
    // Public repositories are always unlimited on every tier.
    if (
      isPrivateRepo &&
      (event === 'workflow_run' || event === 'workflow_job' || event === 'push')
    ) {
      const slot = ledger.tryClaimPrivateRepoSlot(org, repoFullName, policy.maxPrivateRepos);
      if (!slot.allowed) {
        ledger.appendAuditLog({
          org,
          repoFullName,
          eventType: 'PLAN_LIMIT_EXCEEDED',
          actor: senderLogin,
          details: {
            event,
            plan: policy.plan,
            trackedPrivateRepos: slot.currentCount,
            maxPrivateRepos: policy.maxPrivateRepos
          }
        });
        return reply.code(200).send({
          ok: true,
          event,
          deliveryId,
          planLimitExceeded: true,
          upgradeRequired: true,
          org,
          repo: repoFullName,
          plan: policy.plan,
          trackedPrivateRepos: slot.currentCount,
          maxPrivateRepos: policy.maxPrivateRepos
        });
      }
    }

    // 3. workflow_run event
    if (event === 'workflow_run') {
      const wr = (payload.workflow_run ?? {}) as Record<string, unknown>;
      const runId = extractNumber(wr.id);
      if (!runId || runId <= 0) {
        return reply.code(400).send({ ok: false, error: 'Missing valid workflow_run.id.' });
      }

      const runAttempt = extractNumber(wr.run_attempt) ?? 1;
      const workflowName = extractString(wr.name, 'CI');
      const workflowId = extractNumber(wr.workflow_id);
      const headBranch = extractString(wr.head_branch, 'main');
      const headSha = extractString(wr.head_sha, '0000000');
      const triggerActor =
        extractString((wr.triggering_actor as Record<string, unknown> | undefined)?.login) ||
        extractString((wr.actor as Record<string, unknown> | undefined)?.login) ||
        senderLogin;
      const headCommitMsg = extractString((wr.head_commit as Record<string, unknown> | undefined)?.message);
      const actorInfo = classifyActor(triggerActor, {
        senderType,
        headBranch,
        commitMessage: headCommitMsg
      });

      const status = extractString(wr.status, extractString(payload.action, 'queued'));
      const conclusion = typeof wr.conclusion === 'string' ? wr.conclusion : null;
      const createdAt = extractString(wr.created_at, now.toISOString());
      const updatedAt = extractString(wr.updated_at, now.toISOString());
      const startedAt = extractString(wr.run_started_at) || null;
      const completedAt = status === 'completed' ? updatedAt : null;

      const prs = Array.isArray(wr.pull_requests) ? wr.pull_requests : [];
      const firstPr = prs[0] as Record<string, unknown> | undefined;
      const prNumber = extractNumber(firstPr?.number);

      // Estimate cost from run timestamps if completed and jobs not yet recorded
      const runnerHint = extractString(wr.runner_label, 'ubuntu-latest');
      const runCostEst =
        startedAt && completedAt
          ? calculateJobCost({
              labels: [runnerHint],
              startedAt,
              completedAt,
              isPrivateRepo
            })
          : null;

      const { record: runRecord } = ledger.upsertWorkflowRun({
        org,
        repoFullName,
        runId,
        runAttempt,
        workflowId,
        workflowName,
        headBranch,
        headSha,
        actor: actorInfo.actor,
        actorCategory: actorInfo.category,
        eventTrigger: extractString(wr.event, 'push'),
        status,
        conclusion,
        prNumber,
        isPrivateRepo,
        billableMinutes: runCostEst?.billableMinutes ?? 0n,
        estimatedCostMicroCents: runCostEst?.costMicroCents ?? 0n,
        createdAt,
        updatedAt,
        startedAt,
        completedAt
      });

      const windowStartIso = new Date(
        nowMs - policy.rapidRerunWindowMinutes * 60_000
      ).toISOString();
      const recentRunsInWindow = ledger.countRecentRuns(
        repoFullName,
        headBranch,
        workflowName,
        windowStartIso
      );
      const consecutiveFailures = ledger.countConsecutiveFailures(
        repoFullName,
        headBranch,
        workflowName,
        actorInfo.actor
      );
      const spend = ledger.getSpendSummary(org, now);
      const jobStats = ledger.getRunJobStats(repoFullName, runId, runAttempt);

      const workflowScope = `workflow:${workflowName}`;
      const { circuit, scopeKey } = getEffectiveCircuit(
        ledger,
        org,
        repoFullName,
        workflowScope,
        nowMs
      );

      const evaluation = evaluateWorkflowBreaker({
        policy,
        circuit,
        scopeKey,
        nowMs,
        runId,
        runStatus: status,
        runConclusion: conclusion,
        workflowName,
        branch: headBranch,
        actor: actorInfo,
        recentRunsInWindow,
        consecutiveFailuresSameActor: consecutiveFailures,
        dailySpendMicroCents: spend.dailyMicroCents,
        monthlySpendMicroCents: spend.monthlyMicroCents,
        currentRunJobCount: Math.max(runRecord.jobCount, jobStats.jobCount),
        currentRunDurationMinutes: runRecord.billableMinutes,
        currentRunCostMicroCents: runRecord.effectiveCostMicroCents,
        hasMacosRunner: jobStats.hasMacosRunner,
        maxJobCoresInRun: jobStats.maxCores
      });

      let cancelled = false;
      let cancelResult = null;

      if (evaluation.action === 'trip_and_cancel' && evaluation.primaryFinding) {
        const tripScope =
          evaluation.primaryFinding.ruleCode === 'SPEND_CAP_EXCEEDED' ? 'repo' : scopeKey;

        if (evaluation.primaryFinding.ruleCode !== 'CIRCUIT_OPEN') {
          ledger.tripCircuit({
            org,
            repoFullName,
            scopeKey: tripScope,
            ruleCode: evaluation.primaryFinding.ruleCode,
            reason: evaluation.summary,
            cooldownMinutes: policy.cooldownMinutes,
            actor: actorInfo.actor,
            runId,
            now
          });
        }

        // Cancel this run if it is not already completed
        if (status !== 'completed') {
          cancelResult = await canceller.executeCancel({
            owner: safeOwner,
            repo: safeRepo,
            runId,
            mode: policy.mode,
            ruleCode: evaluation.primaryFinding.ruleCode,
            reason: evaluation.summary,
            dailySpendUsd: spend.dailyUsd,
            workflowName,
            branch: headBranch,
            actor: actorInfo.actor,
            prNumber,
            commitSha: headSha,
            commentOnCancel: policy.commentOnCancel
          });
          cancelled = cancelResult.cancelled;

          ledger.appendAuditLog({
            org,
            repoFullName,
            runId,
            eventType: cancelResult.dryRun
              ? 'CANCEL_DRY_RUN'
              : cancelResult.cancelled
                ? 'CANCEL_EXECUTED'
                : 'CANCEL_FAILED',
            actor: 'runnerfuse',
            ruleCode: evaluation.primaryFinding.ruleCode,
            details: {
              mode: cancelResult.mode,
              httpStatus: cancelResult.httpStatus,
              commentPosted: cancelResult.commentPosted,
              commentTarget: cancelResult.commentTarget,
              error: cancelResult.error ?? null
            }
          });
        }

        await dispatchAlertIfConfigured(
          ledger,
          policy,
          {
            repoFullName,
            workflowName,
            branch: headBranch,
            actor: actorInfo.actor,
            runId,
            evaluation,
            cancelled,
            dailySpendUsd: spend.dailyUsd,
            monthlySpendUsd: spend.monthlyUsd
          },
          alertOptions
        );
      } else if (evaluation.nextCircuitState === 'HALF_OPEN' && circuit) {
        ledger.transitionCircuitToHalfOpen(org, repoFullName, scopeKey, runId);
      } else if (
        evaluation.nextCircuitState === 'CLOSED' &&
        circuit &&
        circuit.state !== 'CLOSED'
      ) {
        ledger.closeCircuit({
          org,
          repoFullName,
          scopeKey,
          actor: 'runnerfuse',
          reason: evaluation.summary,
          manual: false,
          runId
        });
      }

      if (evaluation.action === 'alert') {
        await dispatchAlertIfConfigured(
          ledger,
          policy,
          {
            repoFullName,
            workflowName,
            branch: headBranch,
            actor: actorInfo.actor,
            runId,
            evaluation,
            cancelled: false,
            dailySpendUsd: spend.dailyUsd,
            monthlySpendUsd: spend.monthlyUsd
          },
          alertOptions
        );
      }

      return reply.code(200).send({
        ok: true,
        event: 'workflow_run',
        deliveryId,
        runId,
        action: evaluation.action,
        circuitState: evaluation.nextCircuitState,
        cancelled,
        cancelResult,
        ruleCode: evaluation.primaryFinding?.ruleCode ?? null,
        summary: evaluation.summary,
        spend: {
          dailyUsd: spend.dailyUsd,
          monthlyUsd: spend.monthlyUsd
        }
      });
    }

    // 4. workflow_job event
    if (event === 'workflow_job') {
      const job = (payload.workflow_job ?? {}) as Record<string, unknown>;
      const jobId = extractNumber(job.id);
      const runId = extractNumber(job.run_id);
      if (!jobId || !runId) {
        return reply.code(400).send({ ok: false, error: 'Missing valid workflow_job.id or run_id.' });
      }

      const runAttempt = extractNumber(job.run_attempt) ?? 1;
      const jobName = extractString(job.name, `job-${jobId}`);
      const labels = Array.isArray(job.labels)
        ? job.labels.map((l) => String(l))
        : [extractString(job.runner_name, 'ubuntu-latest')];
      const status = extractString(job.status, extractString(payload.action, 'queued'));
      const conclusion = typeof job.conclusion === 'string' ? job.conclusion : null;
      const startedAt = extractString(job.started_at) || null;
      const completedAt = extractString(job.completed_at) || null;

      const costCalc = calculateJobCost({
        labels,
        startedAt,
        completedAt,
        isPrivateRepo
      });

      const jobWorkflowName = extractString(job.workflow_name, 'unknown-workflow');
      const jobHeadBranch = extractString(job.head_branch, 'unknown');
      const jobHeadSha = extractString(job.head_sha, '0000000');
      const jobActorInfo = classifyActor(senderLogin, {
        senderType,
        headBranch: jobHeadBranch !== 'unknown' ? jobHeadBranch : undefined
      });

      const jobUpdate = ledger.upsertWorkflowJob({
        org,
        repoFullName,
        runId,
        runAttempt,
        jobId,
        jobName,
        runnerLabel: costCalc.runner.label,
        runnerOs: costCalc.runner.os,
        runnerCores: costCalc.runner.cores,
        runnerTier: costCalc.runner.tier,
        rateMicroCentsPerMin: costCalc.runner.rateMicroCentsPerMin,
        durationSeconds: costCalc.durationSeconds,
        billableMinutes: costCalc.billableMinutes,
        costMicroCents: costCalc.costMicroCents,
        status,
        conclusion,
        isPrivateRepo,
        workflowName: jobWorkflowName,
        headBranch: jobHeadBranch,
        headSha: jobHeadSha,
        actor: jobActorInfo.actor,
        actorCategory: jobActorInfo.category,
        startedAt,
        completedAt
      });

      const parentRun = ledger.getWorkflowRun(repoFullName, runId, runAttempt);
      const workflowName = parentRun?.workflowName ?? extractString(job.workflow_name, 'CI');
      const headBranch = parentRun?.headBranch ?? extractString(job.head_branch, 'main');
      const headSha = parentRun?.headSha ?? extractString(job.head_sha, '0000000');
      const actorInfo = classifyActor(parentRun?.actor ?? senderLogin, {
        senderType,
        headBranch
      });
      const spend = ledger.getSpendSummary(org, now);

      const workflowScope = `workflow:${workflowName}`;
      const { circuit, scopeKey } = getEffectiveCircuit(
        ledger,
        org,
        repoFullName,
        workflowScope,
        nowMs
      );

      const evaluation = evaluateWorkflowBreaker({
        policy,
        circuit,
        scopeKey,
        nowMs,
        runId,
        runStatus: status,
        runConclusion: conclusion,
        workflowName,
        branch: headBranch,
        actor: actorInfo,
        recentRunsInWindow: 0,
        consecutiveFailuresSameActor: 0,
        dailySpendMicroCents: spend.dailyMicroCents,
        monthlySpendMicroCents: spend.monthlyMicroCents,
        currentRunJobCount: jobUpdate.runJobCount,
        currentRunDurationMinutes: jobUpdate.runTotalMinutes,
        currentRunCostMicroCents: jobUpdate.runActualCostMicroCents,
        hasMacosRunner: jobUpdate.hasMacosRunner,
        maxJobCoresInRun: jobUpdate.maxJobCoresInRun
      });

      let cancelled = false;
      if (evaluation.action === 'trip_and_cancel' && evaluation.primaryFinding) {
        const tripScope =
          evaluation.primaryFinding.ruleCode === 'SPEND_CAP_EXCEEDED' ? 'repo' : scopeKey;
        if (evaluation.primaryFinding.ruleCode !== 'CIRCUIT_OPEN') {
          ledger.tripCircuit({
            org,
            repoFullName,
            scopeKey: tripScope,
            ruleCode: evaluation.primaryFinding.ruleCode,
            reason: evaluation.summary,
            cooldownMinutes: policy.cooldownMinutes,
            actor: actorInfo.actor,
            runId,
            now
          });
        }

        const cancelResult = await canceller.executeCancel({
          owner: safeOwner,
          repo: safeRepo,
          runId,
          mode: policy.mode,
          ruleCode: evaluation.primaryFinding.ruleCode,
          reason: evaluation.summary,
          dailySpendUsd: spend.dailyUsd,
          workflowName,
          branch: headBranch,
          actor: actorInfo.actor,
          prNumber: parentRun?.prNumber ?? null,
          commitSha: headSha,
          commentOnCancel: policy.commentOnCancel
        });
        cancelled = cancelResult.cancelled;

        ledger.appendAuditLog({
          org,
          repoFullName,
          runId,
          eventType: cancelResult.dryRun
            ? 'CANCEL_DRY_RUN'
            : cancelResult.cancelled
              ? 'CANCEL_EXECUTED'
              : 'CANCEL_FAILED',
          actor: 'runnerfuse',
          ruleCode: evaluation.primaryFinding.ruleCode,
          details: {
            jobId,
            runnerLabel: costCalc.runner.label,
            jobCount: jobUpdate.runJobCount,
            mode: cancelResult.mode,
            httpStatus: cancelResult.httpStatus,
            commentPosted: cancelResult.commentPosted
          }
        });

        await dispatchAlertIfConfigured(
          ledger,
          policy,
          {
            repoFullName,
            workflowName,
            branch: headBranch,
            actor: actorInfo.actor,
            runId,
            evaluation,
            cancelled,
            dailySpendUsd: spend.dailyUsd,
            monthlySpendUsd: spend.monthlyUsd
          },
          alertOptions
        );
      } else if (evaluation.action === 'alert') {
        await dispatchAlertIfConfigured(
          ledger,
          policy,
          {
            repoFullName,
            workflowName,
            branch: headBranch,
            actor: actorInfo.actor,
            runId,
            evaluation,
            cancelled: false,
            dailySpendUsd: spend.dailyUsd,
            monthlySpendUsd: spend.monthlyUsd
          },
          alertOptions
        );
      }

      return reply.code(200).send({
        ok: true,
        event: 'workflow_job',
        deliveryId,
        jobId,
        runId,
        billableMinutes: costCalc.billableMinutes.toString(),
        costMicroCents: costCalc.costMicroCents.toString(),
        costUsd: costCalc.costUsdFormatted,
        runJobCount: jobUpdate.runJobCount,
        action: evaluation.action,
        cancelled,
        ruleCode: evaluation.primaryFinding?.ruleCode ?? null
      });
    }

    // 5. push event (Rule 4: Force-Push Thrashing)
    if (event === 'push') {
      const ref = extractString(payload.ref, 'refs/heads/main');
      const branch = ref.replace(/^refs\/heads\//, '');
      const forced = Boolean(payload.forced);
      const beforeSha = extractString(payload.before, '0000000');
      const afterSha = extractString(payload.after, '0000000');
      const commits = Array.isArray(payload.commits) ? payload.commits : [];
      const headCommitMsg = extractString((payload.head_commit as Record<string, unknown> | undefined)?.message);
      const pusherLogin =
        extractString((payload.pusher as Record<string, unknown> | undefined)?.name) || senderLogin;

      const actorInfo = classifyActor(senderLogin || pusherLogin, {
        senderType,
        headBranch: branch,
        commitMessage: headCommitMsg
      });

      ledger.recordPushEvent({
        org,
        repoFullName,
        branch,
        actor: actorInfo.actor,
        actorCategory: actorInfo.category,
        forced,
        beforeSha,
        afterSha,
        commitCount: commits.length || 1,
        deliveryId,
        occurredAt: now.toISOString()
      });

      const windowStartIso = new Date(
        nowMs - policy.forcePushWindowMinutes * 60_000
      ).toISOString();
      const pushCounts = ledger.countRecentPushes(repoFullName, branch, windowStartIso);
      const repoCircuit = ledger.getCircuitState(org, repoFullName, 'repo');

      const evaluation = evaluatePushBreaker({
        policy,
        circuit: repoCircuit,
        scopeKey: 'repo',
        nowMs,
        branch,
        actor: actorInfo,
        forcedPushCountInWindow: pushCounts.forced,
        totalPushCountInWindow: pushCounts.total
      });

      const cancelledRunIds: number[] = [];
      if (evaluation.action === 'trip_and_cancel' && evaluation.primaryFinding) {
        ledger.tripCircuit({
          org,
          repoFullName,
          scopeKey: 'repo',
          ruleCode: evaluation.primaryFinding.ruleCode,
          reason: evaluation.summary,
          cooldownMinutes: policy.cooldownMinutes,
          actor: actorInfo.actor,
          now
        });

        const spend = ledger.getSpendSummary(org, now);
        const activeRuns = ledger.listActiveRunsForBranch(repoFullName, branch);
        for (const activeRun of activeRuns) {
          const cancelResult = await canceller.executeCancel({
            owner: safeOwner,
            repo: safeRepo,
            runId: activeRun.runId,
            mode: policy.mode,
            ruleCode: evaluation.primaryFinding.ruleCode,
            reason: evaluation.summary,
            dailySpendUsd: spend.dailyUsd,
            workflowName: activeRun.workflowName,
            branch,
            actor: actorInfo.actor,
            prNumber: activeRun.prNumber,
            commitSha: afterSha,
            commentOnCancel: policy.commentOnCancel
          });
          if (cancelResult.cancelled) {
            cancelledRunIds.push(activeRun.runId);
          }
          ledger.appendAuditLog({
            org,
            repoFullName,
            runId: activeRun.runId,
            eventType: cancelResult.dryRun
              ? 'CANCEL_DRY_RUN'
              : cancelResult.cancelled
                ? 'CANCEL_EXECUTED'
                : 'CANCEL_FAILED',
            actor: 'runnerfuse',
            ruleCode: evaluation.primaryFinding.ruleCode,
            details: {
              trigger: 'force_push_thrashing',
              httpStatus: cancelResult.httpStatus
            }
          });
        }

        await dispatchAlertIfConfigured(
          ledger,
          policy,
          {
            repoFullName,
            workflowName: '*',
            branch,
            actor: actorInfo.actor,
            runId: cancelledRunIds[0] ?? null,
            evaluation,
            cancelled: cancelledRunIds.length > 0,
            dailySpendUsd: spend.dailyUsd,
            monthlySpendUsd: spend.monthlyUsd
          },
          alertOptions
        );
      }

      return reply.code(200).send({
        ok: true,
        event: 'push',
        deliveryId,
        branch,
        forced,
        pushCounts,
        action: evaluation.action,
        cancelledRunIds,
        ruleCode: evaluation.primaryFinding?.ruleCode ?? null,
        summary: evaluation.summary
      });
    }

    return reply.code(200).send({
      ok: true,
      ignored: true,
      event,
      deliveryId
    });
  });

  // Polar.sh Merchant of Record Billing Webhook (ONLY authorized path to change org plan/entitlements)
  app.post('/webhooks/polar', async (request: RawBodyRequest, reply: FastifyReply) => {
    const rawBody = request.rawBody;
    if (!rawBody) {
      return reply.code(400).send({ ok: false, error: 'Missing raw request body.' });
    }

    const check = verifyPolarWebhookSignature({
      rawBody,
      secret: polarWebhookSecret,
      webhookId: extractString(request.headers['webhook-id']) || undefined,
      webhookTimestamp: extractString(request.headers['webhook-timestamp']) || undefined,
      webhookSignature: extractString(request.headers['webhook-signature']) || undefined,
      legacySignature: extractString(request.headers['x-polar-signature-256']) || undefined
    });

    if (!check.valid) {
      return reply.code(401).send({ ok: false, error: check.reason ?? 'Invalid Polar signature.' });
    }

    const payload = (request.body ?? {}) as Record<string, unknown>;
    const eventType = extractString(payload.type);
    const data = (payload.data ?? {}) as Record<string, unknown>;
    const metadata = (data.metadata ?? {}) as Record<string, unknown>;
    const rawOrg = extractString(metadata.github_org || metadata.org || data.org).trim();

    if (!rawOrg) {
      return reply.code(400).send({ ok: false, error: 'Missing metadata.github_org in Polar event.' });
    }

    let org: string;
    try {
      org = assertSafeGitHubSegment(rawOrg, 'owner');
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error:
          err instanceof GitHubSecurityError
            ? err.message
            : 'Invalid metadata.github_org slug in Polar event.'
      });
    }

    const deliveryKey =
      extractString(request.headers['webhook-id']).trim() || `polar:${sha256Hex(rawBody)}`;
    const claimed = ledger.claimDelivery(deliveryKey, `polar:${eventType}`, sha256Hex(rawBody), org, null);
    if (!claimed) {
      return reply.code(200).send({ ok: true, duplicate: true });
    }

    const productObj = (data.product ?? {}) as Record<string, unknown>;
    const productName = extractString(productObj.name || data.plan || metadata.plan);
    const rawStatus = extractString(data.status);

    const resolution = resolvePolarSubscriptionUpdate({
      eventType,
      rawStatus,
      productName
    });

    if (!resolution.shouldApply) {
      const current = ledger.getOrgPolicyOrDefault(org);
      ledger.appendAuditLog({
        org,
        eventType: 'BILLING_SYNCED',
        actor: 'polar.sh',
        details: {
          applied: false,
          eventType,
          rawStatus,
          reason: resolution.reason
        }
      });
      return reply.code(200).send({
        ok: true,
        applied: false,
        reason: resolution.reason,
        org: current.org,
        plan: current.plan,
        maxPrivateRepos: current.maxPrivateRepos,
        billingStatus: current.billingStatus
      });
    }

    const updated = ledger.applyBillingEntitlement({
      org,
      plan: resolution.entitlement.plan,
      isEnterprise: resolution.entitlement.isEnterprise,
      maxPrivateRepos: resolution.entitlement.maxPrivateRepos,
      billingStatus: resolution.billingStatus,
      polarSubscriptionId: extractString(data.id) || null,
      polarCustomerId: extractString(data.customer_id) || null
    });

    return reply.code(200).send({
      ok: true,
      applied: true,
      org: updated.org,
      plan: updated.plan,
      maxPrivateRepos: updated.maxPrivateRepos,
      billingStatus: updated.billingStatus
    });
  });
}
