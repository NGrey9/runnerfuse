export type PlanTier = 'free' | 'pro' | 'scale';

export type EnforcementMode = 'dry_run' | 'active_kill';

export type CircuitStateStatus = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type ActorCategory = 'ai_agent' | 'automation_bot' | 'human';

export type RunnerOs = 'linux' | 'windows' | 'macos' | 'self-hosted';

export type AlertProvider = 'slack' | 'discord' | 'json';

export type BreakerRuleCode =
  | 'CIRCUIT_OPEN'
  | 'RAPID_RERUN_LOOP'
  | 'CONSECUTIVE_FAILURE_LOOP'
  | 'SPEND_CAP_WARNING'
  | 'SPEND_CAP_EXCEEDED'
  | 'MATRIX_FANOUT_SPIKE'
  | 'DISALLOWED_RUNNER_SPIKE'
  | 'SINGLE_RUN_DURATION_SPIKE'
  | 'SINGLE_RUN_COST_SPIKE'
  | 'FORCE_PUSH_THRASHING';

export interface RunnerPricingSpec {
  readonly label: string;
  readonly os: RunnerOs;
  readonly arch: 'x64' | 'arm64';
  readonly cores: number;
  readonly tier: 'standard' | 'larger' | 'self-hosted';
  readonly multiplier: number;
  /** Exact per-minute price in micro-cents (1 USD = 100_000_000n micro-cents, 1 cent = 1_000_000n micro-cents). */
  readonly rateMicroCentsPerMin: bigint;
  readonly matchedBy: 'exact' | 'pattern' | 'fallback';
}

export interface JobCostCalculation {
  readonly runner: RunnerPricingSpec;
  readonly durationSeconds: number;
  readonly billableMinutes: bigint;
  readonly costMicroCents: bigint;
  readonly costCentsRounded: bigint;
  readonly costUsdFormatted: string;
  readonly billable: boolean;
}

export interface ActorClassification {
  readonly actor: string;
  readonly isAiOrBot: boolean;
  readonly category: ActorCategory;
  readonly matchedSignal: string | null;
}

export interface OrgPolicy {
  readonly org: string;
  // Server-managed billing entitlements (NEVER editable via PUT /api/org/policy)
  readonly plan: PlanTier;
  readonly isEnterprise: boolean;
  readonly maxPrivateRepos: number;
  readonly billingStatus: 'active' | 'trialing' | 'past_due' | 'canceled';
  readonly polarSubscriptionId: string | null;
  readonly polarCustomerId: string | null;
  // User-editable circuit breaker & FinOps policy settings
  readonly mode: EnforcementMode;
  readonly rapidRerunThreshold: number;
  readonly rapidRerunWindowMinutes: number;
  readonly consecutiveFailureThreshold: number;
  readonly aiFailureThreshold: number;
  readonly dailyBudgetCents: number;
  readonly monthlyBudgetCents: number;
  readonly spendWarningPercent: number;
  readonly maxMatrixJobs: number;
  readonly allowMacosRunners: boolean;
  readonly maxRunnerCores: number;
  readonly maxSingleRunMinutes: number;
  readonly maxSingleRunCents: number;
  readonly forcePushThreshold: number;
  readonly rapidPushThreshold: number;
  readonly forcePushWindowMinutes: number;
  readonly cooldownMinutes: number;
  readonly alertWebhookUrl: string | null;
  readonly alertProvider: AlertProvider;
  readonly commentOnCancel: boolean;
  readonly updatedAt: string;
}

/** Whitelisted fields clients are allowed to update via PUT /api/org/policy. */
export interface EditableOrgPolicyInput {
  mode?: EnforcementMode;
  rapidRerunThreshold?: number;
  rapidRerunWindowMinutes?: number;
  consecutiveFailureThreshold?: number;
  aiFailureThreshold?: number;
  dailyBudgetCents?: number;
  monthlyBudgetCents?: number;
  spendWarningPercent?: number;
  maxMatrixJobs?: number;
  allowMacosRunners?: boolean;
  maxRunnerCores?: number;
  maxSingleRunMinutes?: number;
  maxSingleRunCents?: number;
  forcePushThreshold?: number;
  rapidPushThreshold?: number;
  forcePushWindowMinutes?: number;
  cooldownMinutes?: number;
  alertWebhookUrl?: string | null;
  alertProvider?: AlertProvider;
  commentOnCancel?: boolean;
}

export interface CircuitStateRecord {
  readonly org: string;
  readonly repoFullName: string;
  readonly scopeKey: string;
  readonly state: CircuitStateStatus;
  readonly tripReason: string | null;
  readonly ruleCode: BreakerRuleCode | null;
  readonly trippedAt: string | null;
  readonly cooldownUntil: string | null;
  readonly halfOpenProbeRunId: number | null;
  readonly overrideUntil: string | null;
  readonly overrideReason: string | null;
  readonly overrideBy: string | null;
  readonly tripCount: number;
  readonly updatedAt: string;
}

export interface WorkflowRunRecord {
  readonly org: string;
  readonly repoFullName: string;
  readonly runId: number;
  readonly runAttempt: number;
  readonly workflowId: number | null;
  readonly workflowName: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly actor: string;
  readonly actorCategory: ActorCategory;
  readonly eventTrigger: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly prNumber: number | null;
  readonly isPrivateRepo: boolean;
  readonly jobCount: number;
  readonly billableMinutes: bigint;
  readonly estimatedCostMicroCents: bigint;
  readonly actualCostMicroCents: bigint;
  readonly effectiveCostMicroCents: bigint;
  readonly runnerOsSummary: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface WorkflowJobRecord {
  readonly repoFullName: string;
  readonly runId: number;
  readonly runAttempt: number;
  readonly jobId: number;
  readonly jobName: string;
  readonly runnerLabel: string;
  readonly runnerOs: RunnerOs;
  readonly runnerCores: number;
  readonly runnerTier: 'standard' | 'larger' | 'self-hosted';
  readonly rateMicroCentsPerMin: bigint;
  readonly durationSeconds: number;
  readonly billableMinutes: bigint;
  readonly costMicroCents: bigint;
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface PushEventRecord {
  readonly org: string;
  readonly repoFullName: string;
  readonly branch: string;
  readonly actor: string;
  readonly actorCategory: ActorCategory;
  readonly forced: boolean;
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly commitCount: number;
  readonly deliveryId: string;
  readonly occurredAt: string;
}

export type AuditEventType =
  | 'CIRCUIT_TRIP'
  | 'CANCEL_EXECUTED'
  | 'CANCEL_DRY_RUN'
  | 'CANCEL_FAILED'
  | 'ALERT_SENT'
  | 'ALERT_BLOCKED'
  | 'CIRCUIT_HALF_OPEN'
  | 'CIRCUIT_CLOSED'
  | 'MANUAL_OVERRIDE'
  | 'MANUAL_RESET'
  | 'POLICY_UPDATED'
  | 'POLICY_FORBIDDEN'
  | 'BILLING_SYNCED'
  | 'PLAN_LIMIT_EXCEEDED';

export interface AuditLogEntry {
  readonly id: number;
  readonly timestamp: string;
  readonly org: string;
  readonly repoFullName: string | null;
  readonly runId: number | null;
  readonly eventType: AuditEventType;
  readonly actor: string | null;
  readonly ruleCode: BreakerRuleCode | null;
  readonly details: Record<string, unknown>;
  readonly prevHash: string;
  readonly entryHash: string;
}

export interface BreakerFinding {
  readonly ruleCode: BreakerRuleCode;
  readonly severity: 'warning' | 'critical';
  readonly message: string;
  readonly metrics: Record<string, string | number | boolean>;
}

export interface BreakerEvaluation {
  readonly action: 'allow' | 'alert' | 'trip_and_cancel';
  readonly nextCircuitState: CircuitStateStatus;
  readonly scopeKey: string;
  readonly overrideActive: boolean;
  readonly findings: readonly BreakerFinding[];
  readonly primaryFinding: BreakerFinding | null;
  readonly summary: string;
}

export interface SpendSummary {
  readonly dailyMicroCents: bigint;
  readonly dailyCents: bigint;
  readonly dailyUsd: string;
  readonly monthlyMicroCents: bigint;
  readonly monthlyCents: bigint;
  readonly monthlyUsd: string;
  readonly totalRunsToday: number;
  readonly totalRunsMonth: number;
  readonly aiAgentRunsMonth: number;
  readonly aiAgentSpendMicroCentsMonth: bigint;
  readonly aiAgentSpendUsdMonth: string;
}
