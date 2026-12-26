import { describe, expect, it } from 'vitest';
import {
  classifyActor,
  evaluatePushBreaker,
  evaluateWorkflowBreaker
} from '../src/core/breaker.js';
import { centsToMicroCents } from '../src/core/pricing.js';
import type { CircuitStateRecord, OrgPolicy } from '../src/core/types.js';

function makePolicy(overrides: Partial<OrgPolicy> = {}): OrgPolicy {
  return {
    org: 'acme-inc',
    plan: 'pro',
    isEnterprise: false,
    maxPrivateRepos: 15,
    billingStatus: 'active',
    polarSubscriptionId: null,
    polarCustomerId: null,
    mode: 'active_kill',
    rapidRerunThreshold: 6,
    rapidRerunWindowMinutes: 15,
    consecutiveFailureThreshold: 4,
    aiFailureThreshold: 3,
    dailyBudgetCents: 2000, // $20/day
    monthlyBudgetCents: 20000, // $200/mo
    spendWarningPercent: 80,
    maxMatrixJobs: 20,
    allowMacosRunners: false,
    maxRunnerCores: 16,
    maxSingleRunMinutes: 60,
    maxSingleRunCents: 500, // $5/run
    forcePushThreshold: 4,
    rapidPushThreshold: 8,
    forcePushWindowMinutes: 10,
    cooldownMinutes: 15,
    alertWebhookUrl: null,
    alertProvider: 'slack',
    commentOnCancel: true,
    updatedAt: '2026-12-26T00:00:00.000Z',
    ...overrides
  };
}

describe('AI-Agent CI Loop Circuit Breaker Detector', () => {
  it('classifies AI coding agents, automation bots, and human developers', () => {
    expect(classifyActor('claude-code').category).toBe('ai_agent');
    expect(classifyActor('codex-bot').category).toBe('ai_agent');
    expect(classifyActor('copilot-swe-agent').category).toBe('ai_agent');
    expect(classifyActor('dev-user', { headBranch: 'claude/fix-lint' }).category).toBe('ai_agent');
    expect(
      classifyActor('dev-user', { commitMessage: 'fix tests\n\nCo-Authored-By: Claude <noreply@anthropic.com>' }).category
    ).toBe('ai_agent');
    expect(classifyActor('dependabot[bot]').category).toBe('automation_bot');
    expect(classifyActor('github-actions[bot]').category).toBe('automation_bot');
    expect(classifyActor('alice-engineer').category).toBe('human');
  });

  it('Pattern 1: detects Rapid Re-Run Loop and tighter AI Consecutive Failure Loop', () => {
    const policy = makePolicy();
    const aiActor = classifyActor('claude-code');
    const humanActor = classifyActor('alice');

    const rapidTrip = evaluateWorkflowBreaker({
      policy,
      circuit: null,
      scopeKey: 'workflow:CI',
      nowMs: Date.parse('2026-12-26T03:00:00.000Z'),
      runId: 101,
      runStatus: 'queued',
      runConclusion: null,
      workflowName: 'CI',
      branch: 'claude/retry-loop',
      actor: aiActor,
      recentRunsInWindow: 6,
      consecutiveFailuresSameActor: 1,
      dailySpendMicroCents: 0n,
      monthlySpendMicroCents: 0n,
      currentRunJobCount: 2,
      currentRunDurationMinutes: 2n,
      currentRunCostMicroCents: 1_600_000n,
      hasMacosRunner: false,
      maxJobCoresInRun: 2
    });
    expect(rapidTrip.action).toBe('trip_and_cancel');
    expect(rapidTrip.primaryFinding?.ruleCode).toBe('RAPID_RERUN_LOOP');
    expect(rapidTrip.nextCircuitState).toBe('OPEN');

    // 3 consecutive failures trips for AI agent (aiFailureThreshold=3) but NOT yet for human (consecutiveFailureThreshold=4)
    const aiFailTrip = evaluateWorkflowBreaker({
      policy,
      circuit: null,
      scopeKey: 'workflow:CI',
      nowMs: Date.parse('2026-12-26T03:00:00.000Z'),
      runId: 102,
      runStatus: 'queued',
      runConclusion: null,
      workflowName: 'CI',
      branch: 'claude/retry-loop',
      actor: aiActor,
      recentRunsInWindow: 3,
      consecutiveFailuresSameActor: 3,
      dailySpendMicroCents: 0n,
      monthlySpendMicroCents: 0n,
      currentRunJobCount: 1,
      currentRunDurationMinutes: 1n,
      currentRunCostMicroCents: 800_000n,
      hasMacosRunner: false,
      maxJobCoresInRun: 2
    });
    expect(aiFailTrip.action).toBe('trip_and_cancel');
    expect(aiFailTrip.primaryFinding?.ruleCode).toBe('CONSECUTIVE_FAILURE_LOOP');

    const humanFailOk = evaluateWorkflowBreaker({
      policy,
      circuit: null,
      scopeKey: 'workflow:CI',
      nowMs: Date.parse('2026-12-26T03:00:00.000Z'),
      runId: 103,
      runStatus: 'queued',
      runConclusion: null,
      workflowName: 'CI',
      branch: 'feat/login',
      actor: humanActor,
      recentRunsInWindow: 3,
      consecutiveFailuresSameActor: 3,
      dailySpendMicroCents: 0n,
      monthlySpendMicroCents: 0n,
      currentRunJobCount: 1,
      currentRunDurationMinutes: 1n,
      currentRunCostMicroCents: 800_000n,
      hasMacosRunner: false,
      maxJobCoresInRun: 2
    });
    expect(humanFailOk.action).toBe('allow');
  });

  it('Pattern 2: alerts at 80% spend cap and hard-kills at 100% spend cap', () => {
    const policy = makePolicy({ dailyBudgetCents: 1000, spendWarningPercent: 80 }); // $10/day
    const actor = classifyActor('alice');

    const warn80 = evaluateWorkflowBreaker({
      policy,
      circuit: null,
      scopeKey: 'workflow:CI',
      nowMs: Date.now(),
      runId: 201,
      runStatus: 'in_progress',
      runConclusion: null,
      workflowName: 'CI',
      branch: 'main',
      actor,
      recentRunsInWindow: 1,
      consecutiveFailuresSameActor: 0,
      dailySpendMicroCents: centsToMicroCents(800), // $8.00 = 80%
      monthlySpendMicroCents: centsToMicroCents(800),
      currentRunJobCount: 1,
      currentRunDurationMinutes: 10n,
      currentRunCostMicroCents: centsToMicroCents(100),
      hasMacosRunner: false,
      maxJobCoresInRun: 2
    });
    expect(warn80.action).toBe('alert');
    expect(warn80.primaryFinding?.ruleCode).toBe('SPEND_CAP_WARNING');
    expect(warn80.nextCircuitState).toBe('CLOSED');

    const hardKill = evaluateWorkflowBreaker({
      policy,
      circuit: null,
      scopeKey: 'workflow:CI',
      nowMs: Date.now(),
      runId: 202,
      runStatus: 'in_progress',
      runConclusion: null,
      workflowName: 'CI',
      branch: 'main',
      actor,
      recentRunsInWindow: 1,
      consecutiveFailuresSameActor: 0,
      dailySpendMicroCents: centsToMicroCents(1000), // $10.00 = 100%
      monthlySpendMicroCents: centsToMicroCents(1000),
      currentRunJobCount: 1,
      currentRunDurationMinutes: 10n,
      currentRunCostMicroCents: centsToMicroCents(100),
      hasMacosRunner: false,
      maxJobCoresInRun: 2
    });
    expect(hardKill.action).toBe('trip_and_cancel');
    expect(hardKill.primaryFinding?.ruleCode).toBe('SPEND_CAP_EXCEEDED');
    expect(hardKill.nextCircuitState).toBe('OPEN');
  });

  it('Pattern 3: detects Matrix Fan-out Spike, Disallowed macOS Runner, Oversized Cores & Duration Spike', () => {
    const policy = makePolicy({ maxMatrixJobs: 20, allowMacosRunners: false, maxRunnerCores: 16 });
    const actor = classifyActor('codex');

    const matrixSpike = evaluateWorkflowBreaker({
      policy,
      circuit: null,
      scopeKey: 'workflow:Test',
      nowMs: Date.now(),
      runId: 301,
      runStatus: 'in_progress',
      runConclusion: null,
      workflowName: 'Test',
      branch: 'codex/matrix',
      actor,
      recentRunsInWindow: 1,
      consecutiveFailuresSameActor: 0,
      dailySpendMicroCents: 0n,
      monthlySpendMicroCents: 0n,
      currentRunJobCount: 25,
      currentRunDurationMinutes: 5n,
      currentRunCostMicroCents: 4_000_000n,
      hasMacosRunner: false,
      maxJobCoresInRun: 2
    });
    expect(matrixSpike.action).toBe('trip_and_cancel');
    expect(matrixSpike.primaryFinding?.ruleCode).toBe('MATRIX_FANOUT_SPIKE');

    const macosSpike = evaluateWorkflowBreaker({
      policy,
      circuit: null,
      scopeKey: 'workflow:Test',
      nowMs: Date.now(),
      runId: 302,
      runStatus: 'in_progress',
      runConclusion: null,
      workflowName: 'Test',
      branch: 'codex/ios',
      actor,
      recentRunsInWindow: 1,
      consecutiveFailuresSameActor: 0,
      dailySpendMicroCents: 0n,
      monthlySpendMicroCents: 0n,
      currentRunJobCount: 1,
      currentRunDurationMinutes: 1n,
      currentRunCostMicroCents: 8_000_000n,
      hasMacosRunner: true,
      maxJobCoresInRun: 3
    });
    expect(macosSpike.action).toBe('trip_and_cancel');
    expect(macosSpike.primaryFinding?.ruleCode).toBe('DISALLOWED_RUNNER_SPIKE');

    const coresSpike = evaluateWorkflowBreaker({
      policy: makePolicy({ allowMacosRunners: true, maxRunnerCores: 8 }),
      circuit: null,
      scopeKey: 'workflow:Test',
      nowMs: Date.now(),
      runId: 303,
      runStatus: 'in_progress',
      runConclusion: null,
      workflowName: 'Test',
      branch: 'main',
      actor,
      recentRunsInWindow: 1,
      consecutiveFailuresSameActor: 0,
      dailySpendMicroCents: 0n,
      monthlySpendMicroCents: 0n,
      currentRunJobCount: 1,
      currentRunDurationMinutes: 1n,
      currentRunCostMicroCents: 25_600_000n,
      hasMacosRunner: false,
      maxJobCoresInRun: 64
    });
    expect(coresSpike.action).toBe('trip_and_cancel');
    expect(coresSpike.primaryFinding?.ruleCode).toBe('DISALLOWED_RUNNER_SPIKE');
  });

  it('Pattern 4: detects Force-Push Thrashing', () => {
    const policy = makePolicy({ forcePushThreshold: 4, forcePushWindowMinutes: 10 });
    const res = evaluatePushBreaker({
      policy,
      circuit: null,
      scopeKey: 'repo',
      nowMs: Date.now(),
      branch: 'pr/agent-refactor',
      actor: classifyActor('cursor-agent'),
      forcedPushCountInWindow: 4,
      totalPushCountInWindow: 4
    });
    expect(res.action).toBe('trip_and_cancel');
    expect(res.primaryFinding?.ruleCode).toBe('FORCE_PUSH_THRASHING');
    expect(res.nextCircuitState).toBe('OPEN');
  });

  it('supports OPEN -> HALF_OPEN -> CLOSED recovery and Manual Override bypass', () => {
    const policy = makePolicy();
    const nowMs = Date.parse('2026-12-26T04:00:00.000Z');
    const expiredOpenCircuit: CircuitStateRecord = {
      org: 'acme-inc',
      repoFullName: 'acme-inc/web',
      scopeKey: 'workflow:CI',
      state: 'OPEN',
      tripReason: 'Rapid loop',
      ruleCode: 'RAPID_RERUN_LOOP',
      trippedAt: '2026-12-26T03:40:00.000Z',
      cooldownUntil: '2026-12-26T03:55:00.000Z', // expired 5 mins ago
      halfOpenProbeRunId: null,
      overrideUntil: null,
      overrideReason: null,
      overrideBy: null,
      tripCount: 1,
      updatedAt: '2026-12-26T03:40:00.000Z'
    };

    // Probe run succeeds -> heals back to CLOSED!
    const healed = evaluateWorkflowBreaker({
      policy,
      circuit: expiredOpenCircuit,
      scopeKey: 'workflow:CI',
      nowMs,
      runId: 500,
      runStatus: 'completed',
      runConclusion: 'success',
      workflowName: 'CI',
      branch: 'main',
      actor: classifyActor('alice'),
      recentRunsInWindow: 1,
      consecutiveFailuresSameActor: 0,
      dailySpendMicroCents: 0n,
      monthlySpendMicroCents: 0n,
      currentRunJobCount: 1,
      currentRunDurationMinutes: 2n,
      currentRunCostMicroCents: 1_600_000n,
      hasMacosRunner: false,
      maxJobCoresInRun: 2
    });
    expect(healed.action).toBe('allow');
    expect(healed.nextCircuitState).toBe('CLOSED');

    // Active OPEN circuit WITH valid Manual Override suppresses cancel!
    const overriddenCircuit: CircuitStateRecord = {
      ...expiredOpenCircuit,
      cooldownUntil: '2026-12-26T05:00:00.000Z',
      overrideUntil: '2026-12-26T04:30:00.000Z',
      overrideReason: 'Emergency prod hotfix',
      overrideBy: 'cto'
    };
    const bypassed = evaluateWorkflowBreaker({
      policy,
      circuit: overriddenCircuit,
      scopeKey: 'workflow:CI',
      nowMs,
      runId: 501,
      runStatus: 'queued',
      runConclusion: null,
      workflowName: 'CI',
      branch: 'hotfix/auth',
      actor: classifyActor('cto'),
      recentRunsInWindow: 1,
      consecutiveFailuresSameActor: 0,
      dailySpendMicroCents: 0n,
      monthlySpendMicroCents: 0n,
      currentRunJobCount: 1,
      currentRunDurationMinutes: 1n,
      currentRunCostMicroCents: 800_000n,
      hasMacosRunner: false,
      maxJobCoresInRun: 2
    });
    expect(bypassed.overrideActive).toBe(true);
    expect(bypassed.action).toBe('alert');
  });
});
