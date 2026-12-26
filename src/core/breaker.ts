import { centsToMicroCents, formatMicroCentsUsd } from './pricing.js';
import type {
  ActorClassification,
  BreakerEvaluation,
  BreakerFinding,
  CircuitStateRecord,
  CircuitStateStatus,
  OrgPolicy
} from './types.js';

const AI_AGENT_ACTOR_PATTERNS: readonly { pattern: RegExp; signal: string }[] = [
  { pattern: /\bclaude(?:-code|-bot|-ai)?\b/i, signal: 'actor:claude' },
  { pattern: /\banthropic\b/i, signal: 'actor:anthropic' },
  { pattern: /\bcodex\b/i, signal: 'actor:codex' },
  { pattern: /\bopenai\b/i, signal: 'actor:openai' },
  { pattern: /\bcopilot(?:-swe-agent|-workspace)?\b/i, signal: 'actor:copilot' },
  { pattern: /\bcursor(?:-agent|-bot)?\b/i, signal: 'actor:cursor' },
  { pattern: /\bdevin(?:-ai)?\b/i, signal: 'actor:devin' },
  { pattern: /\bsweep(?:-ai)?\b/i, signal: 'actor:sweep' },
  { pattern: /\baider\b/i, signal: 'actor:aider' },
  { pattern: /\bwindsurf\b/i, signal: 'actor:windsurf' }
];

const AI_AGENT_BRANCH_OR_COMMIT_PATTERNS: readonly { pattern: RegExp; signal: string }[] = [
  { pattern: /^(?:claude|codex|copilot|cursor|devin|ai-agent|agent)\//i, signal: 'branch:ai-agent' },
  { pattern: /Co-Authored-By:\s*(?:Claude|Codex|Copilot|Cursor|Devin)/i, signal: 'commit:ai-coauthor' },
  { pattern: /Generated (?:with|by)\s+(?:Claude|Codex|Copilot|Cursor)/i, signal: 'commit:ai-generated' }
];

const AUTOMATION_BOT_PATTERNS: readonly { pattern: RegExp; signal: string }[] = [
  { pattern: /^dependabot(?:\[bot\])?$/i, signal: 'bot:dependabot' },
  { pattern: /^renovate(?:\[bot\])?$/i, signal: 'bot:renovate' },
  { pattern: /^github-actions(?:\[bot\])?$/i, signal: 'bot:github-actions' },
  { pattern: /^snyk-bot$/i, signal: 'bot:snyk' },
  { pattern: /^pre-commit-ci(?:\[bot\])?$/i, signal: 'bot:pre-commit-ci' },
  { pattern: /^mergify(?:\[bot\])?$/i, signal: 'bot:mergify' },
  { pattern: /\[bot\]$/i, signal: 'bot:github-app-suffix' }
];

export interface ActorClassifyContext {
  readonly senderType?: string | null;
  readonly headBranch?: string | null;
  readonly commitMessage?: string | null;
}

/**
 * Classifies an event actor as an AI coding agent, automation bot, or human.
 */
export function classifyActor(actor: string, ctx: ActorClassifyContext = {}): ActorClassification {
  const cleaned = actor.trim() || 'unknown';

  for (const { pattern, signal } of AI_AGENT_ACTOR_PATTERNS) {
    if (pattern.test(cleaned)) {
      return { actor: cleaned, isAiOrBot: true, category: 'ai_agent', matchedSignal: signal };
    }
  }

  for (const { pattern, signal } of AI_AGENT_BRANCH_OR_COMMIT_PATTERNS) {
    if (ctx.headBranch && pattern.test(ctx.headBranch)) {
      return { actor: cleaned, isAiOrBot: true, category: 'ai_agent', matchedSignal: signal };
    }
    if (ctx.commitMessage && pattern.test(ctx.commitMessage)) {
      return { actor: cleaned, isAiOrBot: true, category: 'ai_agent', matchedSignal: signal };
    }
  }

  for (const { pattern, signal } of AUTOMATION_BOT_PATTERNS) {
    if (pattern.test(cleaned)) {
      return { actor: cleaned, isAiOrBot: true, category: 'automation_bot', matchedSignal: signal };
    }
  }

  if (ctx.senderType?.toLowerCase() === 'bot') {
    return { actor: cleaned, isAiOrBot: true, category: 'automation_bot', matchedSignal: 'senderType:Bot' };
  }

  return { actor: cleaned, isAiOrBot: false, category: 'human', matchedSignal: null };
}

export function isOverrideActive(circuit: CircuitStateRecord | null, nowMs: number): boolean {
  if (!circuit?.overrideUntil) return false;
  const untilMs = Date.parse(circuit.overrideUntil);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

/**
 * Computes effective circuit state accounting for cooldown expiry (OPEN -> HALF_OPEN).
 */
export function resolveEffectiveCircuitState(
  circuit: CircuitStateRecord | null,
  nowMs: number
): CircuitStateStatus {
  if (!circuit) return 'CLOSED';
  if (circuit.state === 'OPEN') {
    if (circuit.cooldownUntil) {
      const cooldownMs = Date.parse(circuit.cooldownUntil);
      if (Number.isFinite(cooldownMs) && nowMs >= cooldownMs) {
        return 'HALF_OPEN';
      }
    }
    return 'OPEN';
  }
  return circuit.state;
}

export interface WorkflowEvaluationInput {
  readonly policy: OrgPolicy;
  readonly circuit: CircuitStateRecord | null;
  readonly scopeKey: string;
  readonly nowMs: number;
  readonly runId: number;
  readonly runStatus: string;
  readonly runConclusion: string | null;
  readonly workflowName: string;
  readonly branch: string;
  readonly actor: ActorClassification;
  readonly recentRunsInWindow: number;
  readonly consecutiveFailuresSameActor: number;
  readonly dailySpendMicroCents: bigint;
  readonly monthlySpendMicroCents: bigint;
  readonly currentRunJobCount: number;
  readonly currentRunDurationMinutes: bigint;
  readonly currentRunCostMicroCents: bigint;
  readonly hasMacosRunner: boolean;
  readonly maxJobCoresInRun: number;
}

/**
 * Evaluates all real-time circuit breaker rules for a workflow_run / workflow_job event:
 * 1. Rapid Re-Run / Retry Loop + Consecutive Failure Loop (tighter for AI agents/bots)
 * 2. Daily / Monthly Hard Spend Cap (80% warning alert, 100% hard kill)
 * 3. Single-Run Duration, Cost, Matrix Fan-out & Disallowed Runner (macOS / oversized cores) Spike
 * Plus OPEN / HALF_OPEN / CLOSED state machine & Manual Override support.
 */
export function evaluateWorkflowBreaker(input: WorkflowEvaluationInput): BreakerEvaluation {
  const { policy, circuit, scopeKey, nowMs, actor } = input;
  const overrideActive = isOverrideActive(circuit, nowMs);
  const effectiveState = resolveEffectiveCircuitState(circuit, nowMs);
  const findings: BreakerFinding[] = [];

  // 0. Existing OPEN circuit short-circuits immediately (unless manual override is active)
  if (effectiveState === 'OPEN') {
    findings.push({
      ruleCode: 'CIRCUIT_OPEN',
      severity: 'critical',
      message: `Circuit is OPEN for ${scopeKey} until ${circuit?.cooldownUntil ?? 'manual reset'} (${circuit?.tripReason ?? 'previous anomaly'}).`,
      metrics: {
        cooldownUntil: circuit?.cooldownUntil ?? '',
        tripCount: circuit?.tripCount ?? 1
      }
    });
  } else if (
    effectiveState === 'HALF_OPEN' &&
    circuit?.halfOpenProbeRunId !== null &&
    circuit?.halfOpenProbeRunId !== undefined &&
    circuit.halfOpenProbeRunId !== input.runId &&
    input.runStatus !== 'completed'
  ) {
    findings.push({
      ruleCode: 'CIRCUIT_OPEN',
      severity: 'critical',
      message: `Circuit is HALF_OPEN for ${scopeKey}; probe run #${circuit.halfOpenProbeRunId} is already active, blocking concurrent run #${input.runId}.`,
      metrics: {
        probeRunId: circuit.halfOpenProbeRunId,
        blockedRunId: input.runId
      }
    });
  }

  // 1A. Rapid Re-Run / Retry Loop
  if (input.recentRunsInWindow >= policy.rapidRerunThreshold) {
    findings.push({
      ruleCode: 'RAPID_RERUN_LOOP',
      severity: 'critical',
      message: `Rapid re-run loop detected: ${input.recentRunsInWindow} runs of "${input.workflowName}" on branch "${input.branch}" within ${policy.rapidRerunWindowMinutes} min (threshold: ${policy.rapidRerunThreshold}, actor: ${actor.actor} [${actor.category}]).`,
      metrics: {
        recentRuns: input.recentRunsInWindow,
        threshold: policy.rapidRerunThreshold,
        windowMinutes: policy.rapidRerunWindowMinutes,
        isAiOrBot: actor.isAiOrBot
      }
    });
  }

  // 1B. Consecutive Failure Loop (stricter threshold for AI agents & automation bots)
  const failureThreshold = actor.isAiOrBot
    ? Math.min(policy.aiFailureThreshold, policy.consecutiveFailureThreshold)
    : policy.consecutiveFailureThreshold;
  if (input.consecutiveFailuresSameActor >= failureThreshold) {
    findings.push({
      ruleCode: 'CONSECUTIVE_FAILURE_LOOP',
      severity: 'critical',
      message: `Consecutive failure retry loop: ${input.consecutiveFailuresSameActor} failed runs in a row by ${actor.actor} (${actor.category}) on "${input.workflowName}" / "${input.branch}" (threshold: ${failureThreshold}).`,
      metrics: {
        consecutiveFailures: input.consecutiveFailuresSameActor,
        threshold: failureThreshold,
        actorCategory: actor.category
      }
    });
  }

  // 2. Daily & Monthly Hard Spend Cap (80% warning, 100% hard kill) using pure BigInt math
  const dailyCapMicro = centsToMicroCents(policy.dailyBudgetCents);
  const monthlyCapMicro = centsToMicroCents(policy.monthlyBudgetCents);
  const warnPct = BigInt(policy.spendWarningPercent);

  const dailyExceeded = dailyCapMicro > 0n && input.dailySpendMicroCents >= dailyCapMicro;
  const monthlyExceeded = monthlyCapMicro > 0n && input.monthlySpendMicroCents >= monthlyCapMicro;

  if (dailyExceeded || monthlyExceeded) {
    const capLabel = dailyExceeded ? 'daily' : 'monthly';
    const spendVal = dailyExceeded ? input.dailySpendMicroCents : input.monthlySpendMicroCents;
    const capVal = dailyExceeded ? dailyCapMicro : monthlyCapMicro;
    findings.push({
      ruleCode: 'SPEND_CAP_EXCEEDED',
      severity: 'critical',
      message: `Hard ${capLabel} spend cap exceeded: ${formatMicroCentsUsd(spendVal, 2)} reached cap of ${formatMicroCentsUsd(capVal, 2)}.`,
      metrics: {
        period: capLabel,
        spendUsd: formatMicroCentsUsd(spendVal, 4, false),
        capUsd: formatMicroCentsUsd(capVal, 2, false)
      }
    });
  } else {
    const dailyWarn = dailyCapMicro > 0n && input.dailySpendMicroCents * 100n >= dailyCapMicro * warnPct;
    const monthlyWarn = monthlyCapMicro > 0n && input.monthlySpendMicroCents * 100n >= monthlyCapMicro * warnPct;
    if (dailyWarn || monthlyWarn) {
      const capLabel = dailyWarn ? 'daily' : 'monthly';
      const spendVal = dailyWarn ? input.dailySpendMicroCents : input.monthlySpendMicroCents;
      const capVal = dailyWarn ? dailyCapMicro : monthlyCapMicro;
      const pct = Number((spendVal * 100n) / capVal);
      findings.push({
        ruleCode: 'SPEND_CAP_WARNING',
        severity: 'warning',
        message: `${capLabel.toUpperCase()} spend warning (${pct}%): ${formatMicroCentsUsd(spendVal, 2)} of ${formatMicroCentsUsd(capVal, 2)} budget consumed.`,
        metrics: {
          period: capLabel,
          percent: pct,
          warningThresholdPercent: policy.spendWarningPercent
        }
      });
    }
  }

  // 3A. Matrix Fan-out Spike
  if (input.currentRunJobCount > policy.maxMatrixJobs) {
    findings.push({
      ruleCode: 'MATRIX_FANOUT_SPIKE',
      severity: 'critical',
      message: `Matrix fan-out spike: run #${input.runId} spawned ${input.currentRunJobCount} parallel jobs (limit: ${policy.maxMatrixJobs}).`,
      metrics: {
        jobCount: input.currentRunJobCount,
        maxMatrixJobs: policy.maxMatrixJobs
      }
    });
  }

  // 3B. Unexpected Expensive Runner (macOS or oversized larger runner cores)
  if (!policy.allowMacosRunners && input.hasMacosRunner) {
    findings.push({
      ruleCode: 'DISALLOWED_RUNNER_SPIKE',
      severity: 'critical',
      message: `Unexpected macOS runner (10x = $0.08/min) detected in run #${input.runId} while macOS runners are blocked by org policy.`,
      metrics: {
        hasMacosRunner: true,
        allowMacosRunners: false
      }
    });
  } else if (input.maxJobCoresInRun > policy.maxRunnerCores) {
    findings.push({
      ruleCode: 'DISALLOWED_RUNNER_SPIKE',
      severity: 'critical',
      message: `Oversized larger runner (${input.maxJobCoresInRun} cores) detected in run #${input.runId} (policy max: ${policy.maxRunnerCores} cores).`,
      metrics: {
        cores: input.maxJobCoresInRun,
        maxRunnerCores: policy.maxRunnerCores
      }
    });
  }

  // 3C. Single-Run Duration Spike
  if (input.currentRunDurationMinutes > BigInt(policy.maxSingleRunMinutes)) {
    findings.push({
      ruleCode: 'SINGLE_RUN_DURATION_SPIKE',
      severity: 'critical',
      message: `Single-run duration spike: run #${input.runId} consumed ${input.currentRunDurationMinutes.toString()} billable minutes (limit: ${policy.maxSingleRunMinutes} min).`,
      metrics: {
        billableMinutes: Number(input.currentRunDurationMinutes),
        maxSingleRunMinutes: policy.maxSingleRunMinutes
      }
    });
  }

  // 3D. Single-Run Cost Spike
  const maxSingleRunMicro = centsToMicroCents(policy.maxSingleRunCents);
  if (maxSingleRunMicro > 0n && input.currentRunCostMicroCents > maxSingleRunMicro) {
    findings.push({
      ruleCode: 'SINGLE_RUN_COST_SPIKE',
      severity: 'critical',
      message: `Single-run cost spike: run #${input.runId} reached ${formatMicroCentsUsd(input.currentRunCostMicroCents, 2)} (limit: ${formatMicroCentsUsd(maxSingleRunMicro, 2)}).`,
      metrics: {
        costUsd: formatMicroCentsUsd(input.currentRunCostMicroCents, 4, false),
        limitUsd: formatMicroCentsUsd(maxSingleRunMicro, 2, false)
      }
    });
  }

  const criticalFinding = findings.find((f) => f.severity === 'critical') ?? null;
  const primaryFinding = criticalFinding ?? findings[0] ?? null;

  if (criticalFinding) {
    if (overrideActive) {
      return {
        action: 'alert',
        nextCircuitState: effectiveState,
        scopeKey,
        overrideActive: true,
        findings,
        primaryFinding: criticalFinding,
        summary: `[MANUAL OVERRIDE ACTIVE] Suppressed auto-cancel for: ${criticalFinding.message}`
      };
    }

    return {
      action: 'trip_and_cancel',
      nextCircuitState: 'OPEN',
      scopeKey,
      overrideActive: false,
      findings,
      primaryFinding: criticalFinding,
      summary: criticalFinding.message
    };
  }

  // HALF_OPEN probe recovery: if a completed run succeeds cleanly with 0 critical findings, heal to CLOSED!
  if (effectiveState === 'HALF_OPEN') {
    if (input.runStatus === 'completed' && input.runConclusion === 'success') {
      return {
        action: primaryFinding ? 'alert' : 'allow',
        nextCircuitState: 'CLOSED',
        scopeKey,
        overrideActive,
        findings,
        primaryFinding,
        summary: `Half-open probe run #${input.runId} succeeded; circuit healed back to CLOSED.`
      };
    }
    if (
      input.runStatus === 'completed' &&
      (input.runConclusion === 'failure' || input.runConclusion === 'timed_out')
    ) {
      const probeFailFinding: BreakerFinding = {
        ruleCode: 'CONSECUTIVE_FAILURE_LOOP',
        severity: 'critical',
        message: `Half-open probe run #${input.runId} ended with "${input.runConclusion}"; re-opening circuit for cooldown.`,
        metrics: { probeRunId: input.runId, conclusion: input.runConclusion }
      };
      return {
        action: overrideActive ? 'alert' : 'trip_and_cancel',
        nextCircuitState: overrideActive ? 'HALF_OPEN' : 'OPEN',
        scopeKey,
        overrideActive,
        findings: [...findings, probeFailFinding],
        primaryFinding: probeFailFinding,
        summary: probeFailFinding.message
      };
    }
  }

  if (primaryFinding) {
    return {
      action: 'alert',
      nextCircuitState: effectiveState,
      scopeKey,
      overrideActive,
      findings,
      primaryFinding,
      summary: primaryFinding.message
    };
  }

  return {
    action: 'allow',
    nextCircuitState: effectiveState,
    scopeKey,
    overrideActive,
    findings: [],
    primaryFinding: null,
    summary: 'Within FinOps and CI loop guardrails.'
  };
}

export interface PushEvaluationInput {
  readonly policy: OrgPolicy;
  readonly circuit: CircuitStateRecord | null;
  readonly scopeKey: string;
  readonly nowMs: number;
  readonly branch: string;
  readonly actor: ActorClassification;
  readonly forcedPushCountInWindow: number;
  readonly totalPushCountInWindow: number;
}

/**
 * Rule 4: Detects Force-Push Thrashing and rapid push bursts on the same branch/PR.
 */
export function evaluatePushBreaker(input: PushEvaluationInput): BreakerEvaluation {
  const { policy, circuit, scopeKey, nowMs, actor } = input;
  const overrideActive = isOverrideActive(circuit, nowMs);
  const effectiveState = resolveEffectiveCircuitState(circuit, nowMs);
  const findings: BreakerFinding[] = [];

  const isForceThrash = input.forcedPushCountInWindow >= policy.forcePushThreshold;
  const isRapidPushThrash = input.totalPushCountInWindow >= policy.rapidPushThreshold;

  if (isForceThrash || isRapidPushThrash) {
    findings.push({
      ruleCode: 'FORCE_PUSH_THRASHING',
      severity: 'critical',
      message: isForceThrash
        ? `Force-push thrashing detected: ${input.forcedPushCountInWindow} force-pushes to "${input.branch}" within ${policy.forcePushWindowMinutes} min by ${actor.actor} (${actor.category}).`
        : `Rapid push thrashing detected: ${input.totalPushCountInWindow} pushes to "${input.branch}" within ${policy.forcePushWindowMinutes} min by ${actor.actor} (${actor.category}).`,
      metrics: {
        forcedPushes: input.forcedPushCountInWindow,
        totalPushes: input.totalPushCountInWindow,
        forcePushThreshold: policy.forcePushThreshold,
        rapidPushThreshold: policy.rapidPushThreshold,
        windowMinutes: policy.forcePushWindowMinutes
      }
    });
  }

  const primary = findings[0] ?? null;
  if (primary) {
    if (overrideActive) {
      return {
        action: 'alert',
        nextCircuitState: effectiveState,
        scopeKey,
        overrideActive: true,
        findings,
        primaryFinding: primary,
        summary: `[MANUAL OVERRIDE ACTIVE] ${primary.message}`
      };
    }
    return {
      action: 'trip_and_cancel',
      nextCircuitState: 'OPEN',
      scopeKey,
      overrideActive: false,
      findings,
      primaryFinding: primary,
      summary: primary.message
    };
  }

  return {
    action: 'allow',
    nextCircuitState: effectiveState,
    scopeKey,
    overrideActive,
    findings: [],
    primaryFinding: null,
    summary: 'Push rate within guardrails.'
  };
}
