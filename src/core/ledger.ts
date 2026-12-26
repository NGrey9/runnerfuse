import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatMicroCentsUsd, microCentsToCents } from './pricing.js';
import type {
  ActorCategory,
  AlertProvider,
  AuditEventType,
  AuditLogEntry,
  BreakerRuleCode,
  CircuitStateRecord,
  CircuitStateStatus,
  EditableOrgPolicyInput,
  EnforcementMode,
  OrgPolicy,
  PlanTier,
  PushEventRecord,
  RunnerOs,
  SpendSummary,
  WorkflowJobRecord,
  WorkflowRunRecord
} from './types.js';

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function syncBackoffMs(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

export interface UpsertRunInput {
  readonly org: string;
  readonly repoFullName: string;
  readonly runId: number;
  readonly runAttempt: number;
  readonly workflowId?: number | null;
  readonly workflowName: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly actor: string;
  readonly actorCategory: ActorCategory;
  readonly eventTrigger: string;
  readonly status: string;
  readonly conclusion?: string | null;
  readonly prNumber?: number | null;
  readonly isPrivateRepo: boolean;
  readonly jobCount?: number;
  readonly billableMinutes?: bigint;
  readonly estimatedCostMicroCents?: bigint;
  readonly runnerOsSummary?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string | null;
  readonly completedAt?: string | null;
}

export interface UpsertJobInput {
  readonly org: string;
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
  readonly conclusion?: string | null;
  readonly isPrivateRepo?: boolean;
  readonly workflowName?: string;
  readonly headBranch?: string;
  readonly headSha?: string;
  readonly actor?: string;
  readonly actorCategory?: ActorCategory;
  readonly startedAt?: string | null;
  readonly completedAt?: string | null;
}

export interface BillingEntitlementUpdate {
  readonly org: string;
  readonly plan: PlanTier;
  readonly isEnterprise: boolean;
  readonly maxPrivateRepos: number;
  readonly billingStatus: 'active' | 'trialing' | 'past_due' | 'canceled';
  readonly polarSubscriptionId: string | null;
  readonly polarCustomerId: string | null;
}

const DEFAULT_POLICY_VALUES = {
  plan: 'free' as PlanTier,
  isEnterprise: false,
  maxPrivateRepos: 1,
  billingStatus: 'active' as const,
  mode: 'active_kill' as EnforcementMode,
  rapidRerunThreshold: 6,
  rapidRerunWindowMinutes: 15,
  consecutiveFailureThreshold: 4,
  aiFailureThreshold: 3,
  dailyBudgetCents: 2500,    // $25.00 / day default cap
  monthlyBudgetCents: 25000, // $250.00 / month default cap
  spendWarningPercent: 80,
  maxMatrixJobs: 20,
  allowMacosRunners: true,
  maxRunnerCores: 16,
  maxSingleRunMinutes: 120,
  maxSingleRunCents: 1500,   // $15.00 / single run cap
  forcePushThreshold: 4,
  rapidPushThreshold: 8,
  forcePushWindowMinutes: 10,
  cooldownMinutes: 15,
  alertProvider: 'slack' as AlertProvider,
  commentOnCancel: true
};

/**
 * Immutable FinOps SQLite WAL Ledger with BEGIN IMMEDIATE atomic transactions,
 * delivery/run idempotency, tamper-evident audit log hash chain, and circuit breaker persistence.
 */
export class FinOpsLedger {
  private readonly db: DatabaseSync;
  private inTransaction = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  public getJournalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode;').get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? '').toLowerCase();
  }

  public close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        event TEXT NOT NULL,
        org TEXT,
        repo_full_name TEXT,
        payload_sha256 TEXT NOT NULL,
        received_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS org_policies (
        org TEXT PRIMARY KEY,
        plan TEXT NOT NULL DEFAULT 'free',
        is_enterprise INTEGER NOT NULL DEFAULT 0,
        max_private_repos INTEGER NOT NULL DEFAULT 1,
        billing_status TEXT NOT NULL DEFAULT 'active',
        polar_subscription_id TEXT,
        polar_customer_id TEXT,
        mode TEXT NOT NULL DEFAULT 'active_kill',
        rapid_rerun_threshold INTEGER NOT NULL DEFAULT 6,
        rapid_rerun_window_minutes INTEGER NOT NULL DEFAULT 15,
        consecutive_failure_threshold INTEGER NOT NULL DEFAULT 4,
        ai_failure_threshold INTEGER NOT NULL DEFAULT 3,
        daily_budget_cents INTEGER NOT NULL DEFAULT 2500,
        monthly_budget_cents INTEGER NOT NULL DEFAULT 25000,
        spend_warning_percent INTEGER NOT NULL DEFAULT 80,
        max_matrix_jobs INTEGER NOT NULL DEFAULT 20,
        allow_macos_runners INTEGER NOT NULL DEFAULT 1,
        max_runner_cores INTEGER NOT NULL DEFAULT 16,
        max_single_run_minutes INTEGER NOT NULL DEFAULT 120,
        max_single_run_cents INTEGER NOT NULL DEFAULT 1500,
        force_push_threshold INTEGER NOT NULL DEFAULT 4,
        rapid_push_threshold INTEGER NOT NULL DEFAULT 8,
        force_push_window_minutes INTEGER NOT NULL DEFAULT 10,
        cooldown_minutes INTEGER NOT NULL DEFAULT 15,
        alert_webhook_url TEXT,
        alert_provider TEXT NOT NULL DEFAULT 'slack',
        comment_on_cancel INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        org TEXT NOT NULL,
        repo_full_name TEXT NOT NULL,
        run_id INTEGER NOT NULL,
        run_attempt INTEGER NOT NULL DEFAULT 1,
        workflow_id INTEGER,
        workflow_name TEXT NOT NULL,
        head_branch TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        actor TEXT NOT NULL,
        actor_category TEXT NOT NULL,
        event_trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        conclusion TEXT,
        pr_number INTEGER,
        is_private_repo INTEGER NOT NULL DEFAULT 1,
        job_count INTEGER NOT NULL DEFAULT 0,
        billable_minutes TEXT NOT NULL DEFAULT '0',
        estimated_cost_micro_cents TEXT NOT NULL DEFAULT '0',
        actual_cost_micro_cents TEXT NOT NULL DEFAULT '0',
        runner_os_summary TEXT NOT NULL DEFAULT 'linux',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        UNIQUE(repo_full_name, run_id, run_attempt)
      );

      CREATE INDEX IF NOT EXISTS idx_runs_org_created ON workflow_runs(org, created_at);
      CREATE INDEX IF NOT EXISTS idx_runs_loop_lookup ON workflow_runs(repo_full_name, head_branch, workflow_name, created_at);
      CREATE INDEX IF NOT EXISTS idx_runs_repo_status ON workflow_runs(repo_full_name, status);

      CREATE TABLE IF NOT EXISTS workflow_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_full_name TEXT NOT NULL,
        run_id INTEGER NOT NULL,
        run_attempt INTEGER NOT NULL DEFAULT 1,
        job_id INTEGER NOT NULL,
        job_name TEXT NOT NULL,
        runner_label TEXT NOT NULL,
        runner_os TEXT NOT NULL,
        runner_cores INTEGER NOT NULL DEFAULT 2,
        runner_tier TEXT NOT NULL DEFAULT 'standard',
        rate_micro_cents_per_min TEXT NOT NULL DEFAULT '0',
        duration_seconds INTEGER NOT NULL DEFAULT 0,
        billable_minutes TEXT NOT NULL DEFAULT '0',
        cost_micro_cents TEXT NOT NULL DEFAULT '0',
        status TEXT NOT NULL,
        conclusion TEXT,
        started_at TEXT,
        completed_at TEXT,
        UNIQUE(repo_full_name, job_id, run_attempt)
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_run ON workflow_jobs(repo_full_name, run_id, run_attempt);

      CREATE TABLE IF NOT EXISTS push_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        org TEXT NOT NULL,
        repo_full_name TEXT NOT NULL,
        branch TEXT NOT NULL,
        actor TEXT NOT NULL,
        actor_category TEXT NOT NULL,
        forced INTEGER NOT NULL DEFAULT 0,
        before_sha TEXT NOT NULL,
        after_sha TEXT NOT NULL,
        commit_count INTEGER NOT NULL DEFAULT 1,
        delivery_id TEXT NOT NULL UNIQUE,
        occurred_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pushes_window ON push_events(repo_full_name, branch, occurred_at);

      CREATE TABLE IF NOT EXISTS circuit_states (
        org TEXT NOT NULL,
        repo_full_name TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'CLOSED',
        trip_reason TEXT,
        rule_code TEXT,
        tripped_at TEXT,
        cooldown_until TEXT,
        half_open_probe_run_id INTEGER,
        override_until TEXT,
        override_reason TEXT,
        override_by TEXT,
        trip_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (org, repo_full_name, scope_key)
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        org TEXT NOT NULL,
        repo_full_name TEXT,
        run_id INTEGER,
        event_type TEXT NOT NULL,
        actor TEXT,
        rule_code TEXT,
        details_json TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        entry_hash TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_org_id ON audit_log(org, id DESC);

      CREATE TABLE IF NOT EXISTS tracked_private_repos (
        org TEXT NOT NULL,
        repo_full_name TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        PRIMARY KEY (org, repo_full_name)
      );
    `);
  }

  /**
   * Executes a synchronous unit of work inside SQLite BEGIN IMMEDIATE transaction,
   * with retry backoff on transient SQLITE_BUSY under multi-connection WAL contention.
   */
  public withImmediateTransaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn();
    }

    const maxAttempts = 25;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        this.db.exec('BEGIN IMMEDIATE;');
        this.inTransaction = true;
        try {
          const result = fn();
          this.db.exec('COMMIT;');
          return result;
        } catch (innerErr) {
          try {
            this.db.exec('ROLLBACK;');
          } catch {
            // Ignore rollback error if connection already aborted tx
          }
          throw innerErr;
        } finally {
          this.inTransaction = false;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const isBusy = /SQLITE_BUSY|database is locked/i.test(message);
        if (isBusy && attempt < maxAttempts) {
          syncBackoffMs(Math.min(100, attempt * 5));
          continue;
        }
        throw err;
      }
    }

    throw new Error('Failed to acquire SQLite BEGIN IMMEDIATE lock after retries');
  }

  /**
   * Atomically claims a webhook delivery ID. Returns true if new, false if already processed (idempotent).
   */
  public claimDelivery(
    deliveryId: string,
    event: string,
    payloadSha256: string,
    org?: string | null,
    repoFullName?: string | null,
    receivedAt = new Date().toISOString()
  ): boolean {
    return this.withImmediateTransaction(() => {
      const result = this.db
        .prepare(
          `INSERT OR IGNORE INTO webhook_deliveries
            (delivery_id, event, org, repo_full_name, payload_sha256, received_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(deliveryId, event, org ?? null, repoFullName ?? null, payloadSha256, receivedAt);
      return Number(result.changes) > 0;
    });
  }

  /**
   * Read-only lookup: returns persisted org policy or an in-memory default without writing to SQLite.
   * Use on all HTTP GET / read-only endpoints to prevent unauthenticated/arbitrary org DB pollution.
   */
  public getOrgPolicyOrDefault(org: string): OrgPolicy {
    const normalizedOrg = org.trim() || 'default-org';
    const existing = this.db
      .prepare('SELECT * FROM org_policies WHERE org = ?')
      .get(normalizedOrg) as Record<string, unknown> | undefined;

    if (existing) {
      return this.mapOrgPolicyRow(existing);
    }

    return {
      org: normalizedOrg,
      plan: DEFAULT_POLICY_VALUES.plan,
      isEnterprise: DEFAULT_POLICY_VALUES.isEnterprise,
      maxPrivateRepos: DEFAULT_POLICY_VALUES.maxPrivateRepos,
      billingStatus: DEFAULT_POLICY_VALUES.billingStatus,
      polarSubscriptionId: null,
      polarCustomerId: null,
      mode: DEFAULT_POLICY_VALUES.mode,
      rapidRerunThreshold: DEFAULT_POLICY_VALUES.rapidRerunThreshold,
      rapidRerunWindowMinutes: DEFAULT_POLICY_VALUES.rapidRerunWindowMinutes,
      consecutiveFailureThreshold: DEFAULT_POLICY_VALUES.consecutiveFailureThreshold,
      aiFailureThreshold: DEFAULT_POLICY_VALUES.aiFailureThreshold,
      dailyBudgetCents: DEFAULT_POLICY_VALUES.dailyBudgetCents,
      monthlyBudgetCents: DEFAULT_POLICY_VALUES.monthlyBudgetCents,
      spendWarningPercent: DEFAULT_POLICY_VALUES.spendWarningPercent,
      maxMatrixJobs: DEFAULT_POLICY_VALUES.maxMatrixJobs,
      allowMacosRunners: DEFAULT_POLICY_VALUES.allowMacosRunners,
      maxRunnerCores: DEFAULT_POLICY_VALUES.maxRunnerCores,
      maxSingleRunMinutes: DEFAULT_POLICY_VALUES.maxSingleRunMinutes,
      maxSingleRunCents: DEFAULT_POLICY_VALUES.maxSingleRunCents,
      forcePushThreshold: DEFAULT_POLICY_VALUES.forcePushThreshold,
      rapidPushThreshold: DEFAULT_POLICY_VALUES.rapidPushThreshold,
      forcePushWindowMinutes: DEFAULT_POLICY_VALUES.forcePushWindowMinutes,
      cooldownMinutes: DEFAULT_POLICY_VALUES.cooldownMinutes,
      alertWebhookUrl: null,
      alertProvider: DEFAULT_POLICY_VALUES.alertProvider,
      commentOnCancel: DEFAULT_POLICY_VALUES.commentOnCancel,
      updatedAt: new Date(0).toISOString()
    };
  }

  public hasOrgPolicyRow(org: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS ok FROM org_policies WHERE org = ?')
      .get(org.trim()) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  public getOrCreateOrgPolicy(org: string): OrgPolicy {
    const normalizedOrg = org.trim() || 'default-org';
    const existing = this.db
      .prepare('SELECT * FROM org_policies WHERE org = ?')
      .get(normalizedOrg) as Record<string, unknown> | undefined;

    if (existing) {
      return this.mapOrgPolicyRow(existing);
    }

    const nowIso = new Date().toISOString();
    this.withImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO org_policies (
            org, plan, is_enterprise, max_private_repos, billing_status,
            mode, rapid_rerun_threshold, rapid_rerun_window_minutes,
            consecutive_failure_threshold, ai_failure_threshold,
            daily_budget_cents, monthly_budget_cents, spend_warning_percent,
            max_matrix_jobs, allow_macos_runners, max_runner_cores,
            max_single_run_minutes, max_single_run_cents,
            force_push_threshold, rapid_push_threshold, force_push_window_minutes,
            cooldown_minutes, alert_provider, comment_on_cancel, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          normalizedOrg,
          DEFAULT_POLICY_VALUES.plan,
          DEFAULT_POLICY_VALUES.isEnterprise ? 1 : 0,
          DEFAULT_POLICY_VALUES.maxPrivateRepos,
          DEFAULT_POLICY_VALUES.billingStatus,
          DEFAULT_POLICY_VALUES.mode,
          DEFAULT_POLICY_VALUES.rapidRerunThreshold,
          DEFAULT_POLICY_VALUES.rapidRerunWindowMinutes,
          DEFAULT_POLICY_VALUES.consecutiveFailureThreshold,
          DEFAULT_POLICY_VALUES.aiFailureThreshold,
          DEFAULT_POLICY_VALUES.dailyBudgetCents,
          DEFAULT_POLICY_VALUES.monthlyBudgetCents,
          DEFAULT_POLICY_VALUES.spendWarningPercent,
          DEFAULT_POLICY_VALUES.maxMatrixJobs,
          DEFAULT_POLICY_VALUES.allowMacosRunners ? 1 : 0,
          DEFAULT_POLICY_VALUES.maxRunnerCores,
          DEFAULT_POLICY_VALUES.maxSingleRunMinutes,
          DEFAULT_POLICY_VALUES.maxSingleRunCents,
          DEFAULT_POLICY_VALUES.forcePushThreshold,
          DEFAULT_POLICY_VALUES.rapidPushThreshold,
          DEFAULT_POLICY_VALUES.forcePushWindowMinutes,
          DEFAULT_POLICY_VALUES.cooldownMinutes,
          DEFAULT_POLICY_VALUES.alertProvider,
          DEFAULT_POLICY_VALUES.commentOnCancel ? 1 : 0,
          nowIso
        );
    });

    const created = this.db
      .prepare('SELECT * FROM org_policies WHERE org = ?')
      .get(normalizedOrg) as Record<string, unknown>;
    return this.mapOrgPolicyRow(created);
  }

  /**
   * Updates ONLY whitelisted user-editable policy fields. Billing entitlements are untouched.
   */
  public updateOrgPolicy(org: string, patch: EditableOrgPolicyInput, actor = 'admin'): OrgPolicy {
    return this.withImmediateTransaction(() => {
      const current = this.getOrCreateOrgPolicy(org);
      const nowIso = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE org_policies SET
            mode = ?,
            rapid_rerun_threshold = ?,
            rapid_rerun_window_minutes = ?,
            consecutive_failure_threshold = ?,
            ai_failure_threshold = ?,
            daily_budget_cents = ?,
            monthly_budget_cents = ?,
            spend_warning_percent = ?,
            max_matrix_jobs = ?,
            allow_macos_runners = ?,
            max_runner_cores = ?,
            max_single_run_minutes = ?,
            max_single_run_cents = ?,
            force_push_threshold = ?,
            rapid_push_threshold = ?,
            force_push_window_minutes = ?,
            cooldown_minutes = ?,
            alert_webhook_url = ?,
            alert_provider = ?,
            comment_on_cancel = ?,
            updated_at = ?
           WHERE org = ?`
        )
        .run(
          patch.mode ?? current.mode,
          patch.rapidRerunThreshold ?? current.rapidRerunThreshold,
          patch.rapidRerunWindowMinutes ?? current.rapidRerunWindowMinutes,
          patch.consecutiveFailureThreshold ?? current.consecutiveFailureThreshold,
          patch.aiFailureThreshold ?? current.aiFailureThreshold,
          patch.dailyBudgetCents ?? current.dailyBudgetCents,
          patch.monthlyBudgetCents ?? current.monthlyBudgetCents,
          patch.spendWarningPercent ?? current.spendWarningPercent,
          patch.maxMatrixJobs ?? current.maxMatrixJobs,
          (patch.allowMacosRunners ?? current.allowMacosRunners) ? 1 : 0,
          patch.maxRunnerCores ?? current.maxRunnerCores,
          patch.maxSingleRunMinutes ?? current.maxSingleRunMinutes,
          patch.maxSingleRunCents ?? current.maxSingleRunCents,
          patch.forcePushThreshold ?? current.forcePushThreshold,
          patch.rapidPushThreshold ?? current.rapidPushThreshold,
          patch.forcePushWindowMinutes ?? current.forcePushWindowMinutes,
          patch.cooldownMinutes ?? current.cooldownMinutes,
          patch.alertWebhookUrl !== undefined ? patch.alertWebhookUrl : current.alertWebhookUrl,
          patch.alertProvider ?? current.alertProvider,
          (patch.commentOnCancel ?? current.commentOnCancel) ? 1 : 0,
          nowIso,
          current.org
        );

      this.appendAuditLog({
        org: current.org,
        eventType: 'POLICY_UPDATED',
        actor,
        details: { updatedKeys: Object.keys(patch) }
      });

      return this.getOrCreateOrgPolicy(current.org);
    });
  }

  /**
   * Server-only billing entitlement sync invoked ONLY by verified Polar.sh webhooks.
   */
  public applyBillingEntitlement(update: BillingEntitlementUpdate): OrgPolicy {
    return this.withImmediateTransaction(() => {
      const current = this.getOrCreateOrgPolicy(update.org);
      const nowIso = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE org_policies SET
            plan = ?,
            is_enterprise = ?,
            max_private_repos = ?,
            billing_status = ?,
            polar_subscription_id = ?,
            polar_customer_id = ?,
            updated_at = ?
           WHERE org = ?`
        )
        .run(
          update.plan,
          update.isEnterprise ? 1 : 0,
          update.maxPrivateRepos,
          update.billingStatus,
          update.polarSubscriptionId,
          update.polarCustomerId,
          nowIso,
          current.org
        );

      this.appendAuditLog({
        org: current.org,
        eventType: 'BILLING_SYNCED',
        actor: 'polar.sh',
        details: {
          plan: update.plan,
          maxPrivateRepos: update.maxPrivateRepos,
          billingStatus: update.billingStatus
        }
      });

      return this.getOrCreateOrgPolicy(current.org);
    });
  }

  /**
   * Idempotently inserts or updates a workflow run keyed by (repo_full_name, run_id, run_attempt).
   */
  public upsertWorkflowRun(input: UpsertRunInput): { record: WorkflowRunRecord; inserted: boolean } {
    return this.withImmediateTransaction(() => {
      this.getOrCreateOrgPolicy(input.org);

      const existing = this.db
        .prepare(
          `SELECT * FROM workflow_runs
           WHERE repo_full_name = ? AND run_id = ? AND run_attempt = ?`
        )
        .get(input.repoFullName, input.runId, input.runAttempt) as Record<string, unknown> | undefined;

      if (!existing) {
        if (input.isPrivateRepo) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO tracked_private_repos (org, repo_full_name, first_seen_at)
               VALUES (?, ?, ?)`
            )
            .run(input.org, input.repoFullName, input.createdAt);
        }

        this.db
          .prepare(
            `INSERT INTO workflow_runs (
              org, repo_full_name, run_id, run_attempt, workflow_id, workflow_name,
              head_branch, head_sha, actor, actor_category, event_trigger,
              status, conclusion, pr_number, is_private_repo, job_count,
              billable_minutes, estimated_cost_micro_cents, actual_cost_micro_cents,
              runner_os_summary, created_at, updated_at, started_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '0', ?, ?, ?, ?, ?)`
          )
          .run(
            input.org,
            input.repoFullName,
            input.runId,
            input.runAttempt,
            input.workflowId ?? null,
            input.workflowName,
            input.headBranch,
            input.headSha,
            input.actor,
            input.actorCategory,
            input.eventTrigger,
            input.status,
            input.conclusion ?? null,
            input.prNumber ?? null,
            input.isPrivateRepo ? 1 : 0,
            input.jobCount ?? 0,
            (input.billableMinutes ?? 0n).toString(),
            (input.estimatedCostMicroCents ?? 0n).toString(),
            input.runnerOsSummary ?? 'linux',
            input.createdAt,
            input.updatedAt,
            input.startedAt ?? null,
            input.completedAt ?? null
          );

        const row = this.db
          .prepare(
            `SELECT * FROM workflow_runs
             WHERE repo_full_name = ? AND run_id = ? AND run_attempt = ?`
          )
          .get(input.repoFullName, input.runId, input.runAttempt) as Record<string, unknown>;
        return { record: this.mapRunRow(row), inserted: true };
      }

      if (input.isPrivateRepo) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO tracked_private_repos (org, repo_full_name, first_seen_at)
             VALUES (?, ?, ?)`
          )
          .run(input.org, input.repoFullName, input.createdAt);
      }

      const prevMinutes = BigInt(String(existing.billable_minutes ?? '0'));
      const nextMinutes =
        input.billableMinutes !== undefined && input.billableMinutes > prevMinutes
          ? input.billableMinutes
          : prevMinutes;

      const prevEst = BigInt(String(existing.estimated_cost_micro_cents ?? '0'));
      const nextEst =
        input.estimatedCostMicroCents !== undefined && input.estimatedCostMicroCents > prevEst
          ? input.estimatedCostMicroCents
          : prevEst;

      const prevJobs = Number(existing.job_count ?? 0);
      const nextJobs = Math.max(prevJobs, input.jobCount ?? 0);

      // Authoritative workflow_run metadata MUST overwrite placeholder defaults from out-of-order workflow_job events
      this.db
        .prepare(
          `UPDATE workflow_runs SET
            workflow_id = COALESCE(?, workflow_id),
            workflow_name = ?,
            head_branch = ?,
            head_sha = ?,
            actor = ?,
            actor_category = ?,
            event_trigger = ?,
            status = ?,
            conclusion = COALESCE(?, conclusion),
            pr_number = COALESCE(?, pr_number),
            is_private_repo = ?,
            job_count = ?,
            billable_minutes = ?,
            estimated_cost_micro_cents = ?,
            runner_os_summary = COALESCE(?, runner_os_summary),
            created_at = ?,
            updated_at = ?,
            started_at = COALESCE(started_at, ?),
            completed_at = COALESCE(?, completed_at)
           WHERE repo_full_name = ? AND run_id = ? AND run_attempt = ?`
        )
        .run(
          input.workflowId ?? null,
          input.workflowName,
          input.headBranch,
          input.headSha,
          input.actor,
          input.actorCategory,
          input.eventTrigger,
          input.status,
          input.conclusion ?? null,
          input.prNumber ?? null,
          input.isPrivateRepo ? 1 : 0,
          nextJobs,
          nextMinutes.toString(),
          nextEst.toString(),
          input.runnerOsSummary ?? null,
          input.createdAt,
          input.updatedAt,
          input.startedAt ?? null,
          input.completedAt ?? null,
          input.repoFullName,
          input.runId,
          input.runAttempt
        );

      const updated = this.db
        .prepare(
          `SELECT * FROM workflow_runs
           WHERE repo_full_name = ? AND run_id = ? AND run_attempt = ?`
        )
        .get(input.repoFullName, input.runId, input.runAttempt) as Record<string, unknown>;
      return { record: this.mapRunRow(updated), inserted: false };
    });
  }

  /**
   * Idempotently records a workflow_job and atomically reconciles the parent workflow_run's
   * job count, runner OS summary, billable minutes, and exact actual micro-cent cost.
   */
  public upsertWorkflowJob(input: UpsertJobInput): {
    job: WorkflowJobRecord;
    runJobCount: number;
    runActualCostMicroCents: bigint;
    runTotalMinutes: bigint;
    hasMacosRunner: boolean;
    maxJobCoresInRun: number;
  } {
    return this.withImmediateTransaction(() => {
      this.getOrCreateOrgPolicy(input.org);

      this.db
        .prepare(
          `INSERT INTO workflow_jobs (
            repo_full_name, run_id, run_attempt, job_id, job_name,
            runner_label, runner_os, runner_cores, runner_tier,
            rate_micro_cents_per_min, duration_seconds, billable_minutes,
            cost_micro_cents, status, conclusion, started_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(repo_full_name, job_id, run_attempt) DO UPDATE SET
            runner_label = excluded.runner_label,
            runner_os = excluded.runner_os,
            runner_cores = excluded.runner_cores,
            runner_tier = excluded.runner_tier,
            rate_micro_cents_per_min = excluded.rate_micro_cents_per_min,
            duration_seconds = MAX(workflow_jobs.duration_seconds, excluded.duration_seconds),
            billable_minutes = CASE
              WHEN CAST(excluded.billable_minutes AS INTEGER) > CAST(workflow_jobs.billable_minutes AS INTEGER)
              THEN excluded.billable_minutes ELSE workflow_jobs.billable_minutes END,
            cost_micro_cents = CASE
              WHEN CAST(excluded.cost_micro_cents AS INTEGER) > CAST(workflow_jobs.cost_micro_cents AS INTEGER)
              THEN excluded.cost_micro_cents ELSE workflow_jobs.cost_micro_cents END,
            status = excluded.status,
            conclusion = COALESCE(excluded.conclusion, workflow_jobs.conclusion),
            started_at = COALESCE(workflow_jobs.started_at, excluded.started_at),
            completed_at = COALESCE(excluded.completed_at, workflow_jobs.completed_at)`
        )
        .run(
          input.repoFullName,
          input.runId,
          input.runAttempt,
          input.jobId,
          input.jobName,
          input.runnerLabel,
          input.runnerOs,
          input.runnerCores,
          input.runnerTier,
          input.rateMicroCentsPerMin.toString(),
          input.durationSeconds,
          input.billableMinutes.toString(),
          input.costMicroCents.toString(),
          input.status,
          input.conclusion ?? null,
          input.startedAt ?? null,
          input.completedAt ?? null
        );

      const jobRows = this.db
        .prepare(
          `SELECT * FROM workflow_jobs
           WHERE repo_full_name = ? AND run_id = ? AND run_attempt = ?`
        )
        .all(input.repoFullName, input.runId, input.runAttempt) as Record<string, unknown>[];

      let totalCostMicro = 0n;
      let totalMinutes = 0n;
      let hasMacosRunner = false;
      let maxCores = 0;
      const osSet = new Set<string>();

      for (const row of jobRows) {
        totalCostMicro += BigInt(String(row.cost_micro_cents ?? '0'));
        totalMinutes += BigInt(String(row.billable_minutes ?? '0'));
        const os = String(row.runner_os ?? 'linux');
        osSet.add(os);
        if (os === 'macos') hasMacosRunner = true;
        maxCores = Math.max(maxCores, Number(row.runner_cores ?? 2));
      }

      const osSummary = [...osSet].sort().join(',') || 'linux';

      // Ensure parent run exists (create placeholder if job webhook arrived before workflow_run)
      const parentRun = this.db
        .prepare(
          `SELECT id FROM workflow_runs
           WHERE repo_full_name = ? AND run_id = ? AND run_attempt = ?`
        )
        .get(input.repoFullName, input.runId, input.runAttempt);

      const nowIso = new Date().toISOString();
      const isPrivate = input.isPrivateRepo !== false;
      if (isPrivate) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO tracked_private_repos (org, repo_full_name, first_seen_at)
             VALUES (?, ?, ?)`
          )
          .run(input.org, input.repoFullName, input.startedAt ?? nowIso);
      }

      if (!parentRun) {
        this.db
          .prepare(
            `INSERT INTO workflow_runs (
              org, repo_full_name, run_id, run_attempt, workflow_name,
              head_branch, head_sha, actor, actor_category, event_trigger,
              status, is_private_repo, job_count, billable_minutes,
              estimated_cost_micro_cents, actual_cost_micro_cents,
              runner_os_summary, created_at, updated_at, started_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'workflow_job',
                      ?, ?, ?, ?, '0', ?, ?, ?, ?, ?, ?)`
          )
          .run(
            input.org,
            input.repoFullName,
            input.runId,
            input.runAttempt,
            input.workflowName ?? 'unknown-workflow',
            input.headBranch ?? 'unknown',
            input.headSha ?? '0000000',
            input.actor ?? 'unknown',
            input.actorCategory ?? 'human',
            input.status,
            isPrivate ? 1 : 0,
            jobRows.length,
            totalMinutes.toString(),
            totalCostMicro.toString(),
            osSummary,
            input.startedAt ?? nowIso,
            nowIso,
            input.startedAt ?? null,
            input.completedAt ?? null
          );
      } else {
        this.db
          .prepare(
            `UPDATE workflow_runs SET
              job_count = MAX(job_count, ?),
              billable_minutes = CASE
                WHEN CAST(? AS INTEGER) > CAST(billable_minutes AS INTEGER) THEN ? ELSE billable_minutes END,
              actual_cost_micro_cents = ?,
              runner_os_summary = ?,
              updated_at = ?
             WHERE repo_full_name = ? AND run_id = ? AND run_attempt = ?`
          )
          .run(
            jobRows.length,
            totalMinutes.toString(),
            totalMinutes.toString(),
            totalCostMicro.toString(),
            osSummary,
            nowIso,
            input.repoFullName,
            input.runId,
            input.runAttempt
          );
      }

      const savedJob = this.db
        .prepare(
          `SELECT * FROM workflow_jobs
           WHERE repo_full_name = ? AND job_id = ? AND run_attempt = ?`
        )
        .get(input.repoFullName, input.jobId, input.runAttempt) as Record<string, unknown>;

      return {
        job: this.mapJobRow(savedJob),
        runJobCount: jobRows.length,
        runActualCostMicroCents: totalCostMicro,
        runTotalMinutes: totalMinutes,
        hasMacosRunner,
        maxJobCoresInRun: maxCores
      };
    });
  }

  public recordPushEvent(input: PushEventRecord): boolean {
    return this.withImmediateTransaction(() => {
      this.getOrCreateOrgPolicy(input.org);
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO push_events (
            org, repo_full_name, branch, actor, actor_category,
            forced, before_sha, after_sha, commit_count, delivery_id, occurred_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.org,
          input.repoFullName,
          input.branch,
          input.actor,
          input.actorCategory,
          input.forced ? 1 : 0,
          input.beforeSha,
          input.afterSha,
          input.commitCount,
          input.deliveryId,
          input.occurredAt
        );
      return Number(res.changes) > 0;
    });
  }

  public countRecentRuns(
    repoFullName: string,
    headBranch: string,
    workflowName: string,
    sinceIso: string
  ): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM workflow_runs
         WHERE repo_full_name = ? AND head_branch = ? AND workflow_name = ? AND created_at >= ?`
      )
      .get(repoFullName, headBranch, workflowName, sinceIso) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Counts consecutive failure/timed_out runs (most recent first) for the same (repo, branch, workflow, actor).
   */
  public countConsecutiveFailures(
    repoFullName: string,
    headBranch: string,
    workflowName: string,
    actor: string,
    limit = 20
  ): number {
    const rows = this.db
      .prepare(
        `SELECT conclusion FROM workflow_runs
         WHERE repo_full_name = ? AND head_branch = ? AND workflow_name = ? AND actor = ?
           AND conclusion IS NOT NULL
         ORDER BY created_at DESC, run_id DESC, run_attempt DESC
         LIMIT ?`
      )
      .all(repoFullName, headBranch, workflowName, actor, limit) as { conclusion?: string }[];

    let streak = 0;
    for (const row of rows) {
      if (row.conclusion === 'failure' || row.conclusion === 'timed_out') {
        streak += 1;
      } else {
        break;
      }
    }
    return streak;
  }

  public countRecentPushes(
    repoFullName: string,
    branch: string,
    sinceIso: string
  ): { total: number; forced: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(forced), 0) AS forced
         FROM push_events
         WHERE repo_full_name = ? AND branch = ? AND occurred_at >= ?`
      )
      .get(repoFullName, branch, sinceIso) as { total?: number; forced?: number } | undefined;
    return {
      total: Number(row?.total ?? 0),
      forced: Number(row?.forced ?? 0)
    };
  }

  public listActiveRunsForBranch(repoFullName: string, branch: string): WorkflowRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workflow_runs
         WHERE repo_full_name = ? AND head_branch = ?
           AND status IN ('queued', 'in_progress', 'requested', 'waiting', 'pending')
         ORDER BY created_at DESC`
      )
      .all(repoFullName, branch) as Record<string, unknown>[];
    return rows.map((r) => this.mapRunRow(r));
  }

  public getWorkflowRun(
    repoFullName: string,
    runId: number,
    runAttempt = 1
  ): WorkflowRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM workflow_runs
         WHERE repo_full_name = ? AND run_id = ? AND run_attempt = ?`
      )
      .get(repoFullName, runId, runAttempt) as Record<string, unknown> | undefined;
    return row ? this.mapRunRow(row) : null;
  }

  public getRunJobStats(
    repoFullName: string,
    runId: number,
    runAttempt = 1
  ): { jobCount: number; hasMacosRunner: boolean; maxCores: number } {
    const rows = this.db
      .prepare(
        `SELECT runner_os, runner_cores FROM workflow_jobs
         WHERE repo_full_name = ? AND run_id = ? AND run_attempt = ?`
      )
      .all(repoFullName, runId, runAttempt) as { runner_os?: string; runner_cores?: number }[];
    let hasMacosRunner = false;
    let maxCores = 0;
    for (const row of rows) {
      if (row.runner_os === 'macos') hasMacosRunner = true;
      maxCores = Math.max(maxCores, Number(row.runner_cores ?? 2));
    }
    return { jobCount: rows.length, hasMacosRunner, maxCores };
  }

  public isPrivateRepoTracked(org: string, repoFullName: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM tracked_private_repos
         WHERE org = ? AND repo_full_name = ?`
      )
      .get(org, repoFullName) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  public countPrivateReposTracked(org: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM tracked_private_repos
         WHERE org = ?`
      )
      .get(org) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Atomically verifies and claims a private repository slot under org plan entitlement limits
   * (Free = 1, Pro = 15, Scale = unlimited). Public repos bypass this check entirely.
   */
  public tryClaimPrivateRepoSlot(
    org: string,
    repoFullName: string,
    maxPrivateRepos: number
  ): { allowed: boolean; alreadyTracked: boolean; currentCount: number } {
    return this.withImmediateTransaction(() => {
      const existing = this.isPrivateRepoTracked(org, repoFullName);
      const currentCount = this.countPrivateReposTracked(org);
      if (existing) {
        return { allowed: true, alreadyTracked: true, currentCount };
      }
      if (currentCount >= maxPrivateRepos) {
        return { allowed: false, alreadyTracked: false, currentCount };
      }
      this.db
        .prepare(
          `INSERT OR IGNORE INTO tracked_private_repos (org, repo_full_name, first_seen_at)
           VALUES (?, ?, ?)`
        )
        .run(org, repoFullName, new Date().toISOString());
      return { allowed: true, alreadyTracked: false, currentCount: currentCount + 1 };
    });
  }

  public getSpendSummary(org: string, now = new Date()): SpendSummary {
    const dayPrefix = now.toISOString().slice(0, 10);
    const monthPrefix = now.toISOString().slice(0, 7);
    const dayStart = `${dayPrefix}T00:00:00.000Z`;
    const monthStart = `${monthPrefix}-01T00:00:00.000Z`;

    const monthRows = this.db
      .prepare(
        `SELECT created_at, actor_category, estimated_cost_micro_cents, actual_cost_micro_cents
         FROM workflow_runs
         WHERE org = ? AND created_at >= ?`
      )
      .all(org, monthStart) as {
      created_at: string;
      actor_category: string;
      estimated_cost_micro_cents: string;
      actual_cost_micro_cents: string;
    }[];

    let dailyMicroCents = 0n;
    let monthlyMicroCents = 0n;
    let totalRunsToday = 0;
    let totalRunsMonth = 0;
    let aiAgentRunsMonth = 0;
    let aiAgentSpendMicroCentsMonth = 0n;

    for (const row of monthRows) {
      const actual = BigInt(row.actual_cost_micro_cents || '0');
      const estimated = BigInt(row.estimated_cost_micro_cents || '0');
      const effective = actual > 0n ? actual : estimated;

      monthlyMicroCents += effective;
      totalRunsMonth += 1;

      if (row.actor_category === 'ai_agent' || row.actor_category === 'automation_bot') {
        aiAgentRunsMonth += 1;
        aiAgentSpendMicroCentsMonth += effective;
      }

      if (row.created_at >= dayStart) {
        dailyMicroCents += effective;
        totalRunsToday += 1;
      }
    }

    const dailyCents = microCentsToCents(dailyMicroCents);
    const monthlyCents = microCentsToCents(monthlyMicroCents);

    return {
      dailyMicroCents,
      dailyCents,
      dailyUsd: formatMicroCentsUsd(dailyMicroCents, 4),
      monthlyMicroCents,
      monthlyCents,
      monthlyUsd: formatMicroCentsUsd(monthlyMicroCents, 4),
      totalRunsToday,
      totalRunsMonth,
      aiAgentRunsMonth,
      aiAgentSpendMicroCentsMonth,
      aiAgentSpendUsdMonth: formatMicroCentsUsd(aiAgentSpendMicroCentsMonth, 4)
    };
  }

  public getCircuitState(
    org: string,
    repoFullName: string,
    scopeKey: string
  ): CircuitStateRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM circuit_states
         WHERE org = ? AND repo_full_name = ? AND scope_key = ?`
      )
      .get(org, repoFullName, scopeKey) as Record<string, unknown> | undefined;
    return row ? this.mapCircuitRow(row) : null;
  }

  public listCircuitStates(org: string): CircuitStateRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM circuit_states WHERE org = ? ORDER BY updated_at DESC')
      .all(org) as Record<string, unknown>[];
    return rows.map((r) => this.mapCircuitRow(r));
  }

  public tripCircuit(params: {
    org: string;
    repoFullName: string;
    scopeKey: string;
    ruleCode: BreakerRuleCode;
    reason: string;
    cooldownMinutes: number;
    actor?: string;
    runId?: number | null;
    now?: Date;
  }): CircuitStateRecord {
    return this.withImmediateTransaction(() => {
      const now = params.now ?? new Date();
      const nowIso = now.toISOString();
      const cooldownUntil = new Date(now.getTime() + params.cooldownMinutes * 60_000).toISOString();
      const existing = this.getCircuitState(params.org, params.repoFullName, params.scopeKey);
      const nextTripCount = (existing?.tripCount ?? 0) + 1;

      this.db
        .prepare(
          `INSERT INTO circuit_states (
            org, repo_full_name, scope_key, state, trip_reason, rule_code,
            tripped_at, cooldown_until, half_open_probe_run_id,
            override_until, override_reason, override_by, trip_count, updated_at
          ) VALUES (?, ?, ?, 'OPEN', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
          ON CONFLICT(org, repo_full_name, scope_key) DO UPDATE SET
            state = 'OPEN',
            trip_reason = excluded.trip_reason,
            rule_code = excluded.rule_code,
            tripped_at = excluded.tripped_at,
            cooldown_until = excluded.cooldown_until,
            half_open_probe_run_id = NULL,
            trip_count = excluded.trip_count,
            updated_at = excluded.updated_at`
        )
        .run(
          params.org,
          params.repoFullName,
          params.scopeKey,
          params.reason,
          params.ruleCode,
          nowIso,
          cooldownUntil,
          existing?.overrideUntil ?? null,
          existing?.overrideReason ?? null,
          existing?.overrideBy ?? null,
          nextTripCount,
          nowIso
        );

      this.appendAuditLog({
        org: params.org,
        repoFullName: params.repoFullName,
        runId: params.runId ?? null,
        eventType: 'CIRCUIT_TRIP',
        actor: params.actor ?? 'runnerfuse',
        ruleCode: params.ruleCode,
        details: {
          scopeKey: params.scopeKey,
          reason: params.reason,
          cooldownUntil,
          tripCount: nextTripCount
        }
      });

      return this.getCircuitState(params.org, params.repoFullName, params.scopeKey)!;
    });
  }

  public transitionCircuitToHalfOpen(
    org: string,
    repoFullName: string,
    scopeKey: string,
    probeRunId: number
  ): CircuitStateRecord | null {
    return this.withImmediateTransaction(() => {
      const existing = this.getCircuitState(org, repoFullName, scopeKey);
      if (!existing) return null;
      const nowIso = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE circuit_states SET
            state = 'HALF_OPEN',
            half_open_probe_run_id = COALESCE(half_open_probe_run_id, ?),
            updated_at = ?
           WHERE org = ? AND repo_full_name = ? AND scope_key = ?`
        )
        .run(probeRunId, nowIso, org, repoFullName, scopeKey);

      if (existing.state !== 'HALF_OPEN') {
        this.appendAuditLog({
          org,
          repoFullName,
          runId: probeRunId,
          eventType: 'CIRCUIT_HALF_OPEN',
          actor: 'runnerfuse',
          details: { scopeKey, probeRunId }
        });
      }

      return this.getCircuitState(org, repoFullName, scopeKey);
    });
  }

  public closeCircuit(params: {
    org: string;
    repoFullName: string;
    scopeKey: string;
    actor: string;
    reason: string;
    manual?: boolean;
    runId?: number | null;
  }): CircuitStateRecord {
    return this.withImmediateTransaction(() => {
      const nowIso = new Date().toISOString();
      const existing = this.getCircuitState(params.org, params.repoFullName, params.scopeKey);

      this.db
        .prepare(
          `INSERT INTO circuit_states (
            org, repo_full_name, scope_key, state, trip_reason, rule_code,
            tripped_at, cooldown_until, half_open_probe_run_id,
            override_until, override_reason, override_by, trip_count, updated_at
          ) VALUES (?, ?, ?, 'CLOSED', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)
          ON CONFLICT(org, repo_full_name, scope_key) DO UPDATE SET
            state = 'CLOSED',
            trip_reason = NULL,
            rule_code = NULL,
            cooldown_until = NULL,
            half_open_probe_run_id = NULL,
            updated_at = excluded.updated_at`
        )
        .run(params.org, params.repoFullName, params.scopeKey, existing?.tripCount ?? 0, nowIso);

      this.appendAuditLog({
        org: params.org,
        repoFullName: params.repoFullName,
        runId: params.runId ?? null,
        eventType: params.manual ? 'MANUAL_RESET' : 'CIRCUIT_CLOSED',
        actor: params.actor,
        details: { scopeKey: params.scopeKey, reason: params.reason }
      });

      return this.getCircuitState(params.org, params.repoFullName, params.scopeKey)!;
    });
  }

  public setManualOverride(params: {
    org: string;
    repoFullName: string;
    scopeKey: string;
    durationMinutes: number;
    reason: string;
    actor: string;
    now?: Date;
  }): CircuitStateRecord {
    return this.withImmediateTransaction(() => {
      const now = params.now ?? new Date();
      const nowIso = now.toISOString();
      const overrideUntil = new Date(now.getTime() + params.durationMinutes * 60_000).toISOString();
      const existing = this.getCircuitState(params.org, params.repoFullName, params.scopeKey);

      this.db
        .prepare(
          `INSERT INTO circuit_states (
            org, repo_full_name, scope_key, state, trip_reason, rule_code,
            tripped_at, cooldown_until, half_open_probe_run_id,
            override_until, override_reason, override_by, trip_count, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(org, repo_full_name, scope_key) DO UPDATE SET
            override_until = excluded.override_until,
            override_reason = excluded.override_reason,
            override_by = excluded.override_by,
            updated_at = excluded.updated_at`
        )
        .run(
          params.org,
          params.repoFullName,
          params.scopeKey,
          existing?.state ?? 'CLOSED',
          existing?.tripReason ?? null,
          existing?.ruleCode ?? null,
          existing?.trippedAt ?? null,
          existing?.cooldownUntil ?? null,
          existing?.halfOpenProbeRunId ?? null,
          overrideUntil,
          params.reason,
          params.actor,
          existing?.tripCount ?? 0,
          nowIso
        );

      this.appendAuditLog({
        org: params.org,
        repoFullName: params.repoFullName,
        eventType: 'MANUAL_OVERRIDE',
        actor: params.actor,
        details: {
          scopeKey: params.scopeKey,
          overrideUntil,
          durationMinutes: params.durationMinutes,
          reason: params.reason
        }
      });

      return this.getCircuitState(params.org, params.repoFullName, params.scopeKey)!;
    });
  }

  /**
   * Appends a tamper-evident hash-chained record into the immutable audit_log table.
   */
  public appendAuditLog(params: {
    org: string;
    repoFullName?: string | null;
    runId?: number | null;
    eventType: AuditEventType;
    actor?: string | null;
    ruleCode?: BreakerRuleCode | null;
    details: Record<string, unknown>;
    timestamp?: string;
  }): AuditLogEntry {
    return this.withImmediateTransaction(() => {
      const timestamp = params.timestamp ?? new Date().toISOString();
      const detailsJson = JSON.stringify(params.details);
      const prevRow = this.db
        .prepare('SELECT entry_hash FROM audit_log ORDER BY id DESC LIMIT 1')
        .get() as { entry_hash?: string } | undefined;
      const prevHash = prevRow?.entry_hash ?? 'GENESIS';

      const entryHash = createHash('sha256')
        .update(
          [
            prevHash,
            timestamp,
            params.org,
            params.repoFullName ?? '',
            params.runId !== null && params.runId !== undefined ? String(params.runId) : '',
            params.eventType,
            params.actor ?? '',
            params.ruleCode ?? '',
            detailsJson
          ].join('|')
        )
        .digest('hex');

      const result = this.db
        .prepare(
          `INSERT INTO audit_log (
            timestamp, org, repo_full_name, run_id, event_type, actor, rule_code,
            details_json, prev_hash, entry_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          timestamp,
          params.org,
          params.repoFullName ?? null,
          params.runId ?? null,
          params.eventType,
          params.actor ?? null,
          params.ruleCode ?? null,
          detailsJson,
          prevHash,
          entryHash
        );

      return {
        id: Number(result.lastInsertRowid),
        timestamp,
        org: params.org,
        repoFullName: params.repoFullName ?? null,
        runId: params.runId ?? null,
        eventType: params.eventType,
        actor: params.actor ?? null,
        ruleCode: params.ruleCode ?? null,
        details: params.details,
        prevHash,
        entryHash
      };
    });
  }

  /**
   * Verifies SHA-256 hash chain integrity of the entire audit log.
   */
  public verifyAuditChain(): { valid: boolean; totalEntries: number; brokenAtId: number | null } {
    const rows = this.db
      .prepare('SELECT * FROM audit_log ORDER BY id ASC')
      .all() as Record<string, unknown>[];

    let expectedPrev = 'GENESIS';
    for (const row of rows) {
      const id = Number(row.id);
      if (String(row.prev_hash) !== expectedPrev) {
        return { valid: false, totalEntries: rows.length, brokenAtId: id };
      }
      const recomputed = createHash('sha256')
        .update(
          [
            String(row.prev_hash),
            String(row.timestamp),
            String(row.org),
            row.repo_full_name !== null ? String(row.repo_full_name) : '',
            row.run_id !== null ? String(row.run_id) : '',
            String(row.event_type),
            row.actor !== null ? String(row.actor) : '',
            row.rule_code !== null ? String(row.rule_code) : '',
            String(row.details_json)
          ].join('|')
        )
        .digest('hex');

      if (recomputed !== String(row.entry_hash)) {
        return { valid: false, totalEntries: rows.length, brokenAtId: id };
      }
      expectedPrev = String(row.entry_hash);
    }

    return { valid: true, totalEntries: rows.length, brokenAtId: null };
  }

  public listRecentRuns(org: string, limit = 50): WorkflowRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workflow_runs
         WHERE org = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(org, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapRunRow(r));
  }

  public listAuditLogs(org: string, limit = 50): AuditLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_log
         WHERE org = ?
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(org, limit) as Record<string, unknown>[];

    return rows.map((row) => ({
      id: Number(row.id),
      timestamp: String(row.timestamp),
      org: String(row.org),
      repoFullName: row.repo_full_name !== null ? String(row.repo_full_name) : null,
      runId: row.run_id !== null ? Number(row.run_id) : null,
      eventType: String(row.event_type) as AuditEventType,
      actor: row.actor !== null ? String(row.actor) : null,
      ruleCode: row.rule_code !== null ? (String(row.rule_code) as BreakerRuleCode) : null,
      details: JSON.parse(String(row.details_json || '{}')) as Record<string, unknown>,
      prevHash: String(row.prev_hash),
      entryHash: String(row.entry_hash)
    }));
  }

  private mapOrgPolicyRow(row: Record<string, unknown>): OrgPolicy {
    return {
      org: String(row.org),
      plan: String(row.plan) as PlanTier,
      isEnterprise: Number(row.is_enterprise) === 1,
      maxPrivateRepos: Number(row.max_private_repos),
      billingStatus: String(row.billing_status) as OrgPolicy['billingStatus'],
      polarSubscriptionId: row.polar_subscription_id !== null ? String(row.polar_subscription_id) : null,
      polarCustomerId: row.polar_customer_id !== null ? String(row.polar_customer_id) : null,
      mode: String(row.mode) as EnforcementMode,
      rapidRerunThreshold: Number(row.rapid_rerun_threshold),
      rapidRerunWindowMinutes: Number(row.rapid_rerun_window_minutes),
      consecutiveFailureThreshold: Number(row.consecutive_failure_threshold),
      aiFailureThreshold: Number(row.ai_failure_threshold),
      dailyBudgetCents: Number(row.daily_budget_cents),
      monthlyBudgetCents: Number(row.monthly_budget_cents),
      spendWarningPercent: Number(row.spend_warning_percent),
      maxMatrixJobs: Number(row.max_matrix_jobs),
      allowMacosRunners: Number(row.allow_macos_runners) === 1,
      maxRunnerCores: Number(row.max_runner_cores),
      maxSingleRunMinutes: Number(row.max_single_run_minutes),
      maxSingleRunCents: Number(row.max_single_run_cents),
      forcePushThreshold: Number(row.force_push_threshold),
      rapidPushThreshold: Number(row.rapid_push_threshold),
      forcePushWindowMinutes: Number(row.force_push_window_minutes),
      cooldownMinutes: Number(row.cooldown_minutes),
      alertWebhookUrl: row.alert_webhook_url !== null ? String(row.alert_webhook_url) : null,
      alertProvider: String(row.alert_provider) as AlertProvider,
      commentOnCancel: Number(row.comment_on_cancel) === 1,
      updatedAt: String(row.updated_at)
    };
  }

  private mapRunRow(row: Record<string, unknown>): WorkflowRunRecord {
    const est = BigInt(String(row.estimated_cost_micro_cents ?? '0'));
    const act = BigInt(String(row.actual_cost_micro_cents ?? '0'));
    return {
      org: String(row.org),
      repoFullName: String(row.repo_full_name),
      runId: Number(row.run_id),
      runAttempt: Number(row.run_attempt),
      workflowId: row.workflow_id !== null ? Number(row.workflow_id) : null,
      workflowName: String(row.workflow_name),
      headBranch: String(row.head_branch),
      headSha: String(row.head_sha),
      actor: String(row.actor),
      actorCategory: String(row.actor_category) as ActorCategory,
      eventTrigger: String(row.event_trigger),
      status: String(row.status),
      conclusion: row.conclusion !== null ? String(row.conclusion) : null,
      prNumber: row.pr_number !== null ? Number(row.pr_number) : null,
      isPrivateRepo: Number(row.is_private_repo) === 1,
      jobCount: Number(row.job_count),
      billableMinutes: BigInt(String(row.billable_minutes ?? '0')),
      estimatedCostMicroCents: est,
      actualCostMicroCents: act,
      effectiveCostMicroCents: act > 0n ? act : est,
      runnerOsSummary: String(row.runner_os_summary ?? 'linux'),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      startedAt: row.started_at !== null ? String(row.started_at) : null,
      completedAt: row.completed_at !== null ? String(row.completed_at) : null
    };
  }

  private mapJobRow(row: Record<string, unknown>): WorkflowJobRecord {
    return {
      repoFullName: String(row.repo_full_name),
      runId: Number(row.run_id),
      runAttempt: Number(row.run_attempt),
      jobId: Number(row.job_id),
      jobName: String(row.job_name),
      runnerLabel: String(row.runner_label),
      runnerOs: String(row.runner_os) as RunnerOs,
      runnerCores: Number(row.runner_cores),
      runnerTier: String(row.runner_tier) as WorkflowJobRecord['runnerTier'],
      rateMicroCentsPerMin: BigInt(String(row.rate_micro_cents_per_min ?? '0')),
      durationSeconds: Number(row.duration_seconds),
      billableMinutes: BigInt(String(row.billable_minutes ?? '0')),
      costMicroCents: BigInt(String(row.cost_micro_cents ?? '0')),
      status: String(row.status),
      conclusion: row.conclusion !== null ? String(row.conclusion) : null,
      startedAt: row.started_at !== null ? String(row.started_at) : null,
      completedAt: row.completed_at !== null ? String(row.completed_at) : null
    };
  }

  private mapCircuitRow(row: Record<string, unknown>): CircuitStateRecord {
    return {
      org: String(row.org),
      repoFullName: String(row.repo_full_name),
      scopeKey: String(row.scope_key),
      state: String(row.state) as CircuitStateStatus,
      tripReason: row.trip_reason !== null ? String(row.trip_reason) : null,
      ruleCode: row.rule_code !== null ? (String(row.rule_code) as BreakerRuleCode) : null,
      trippedAt: row.tripped_at !== null ? String(row.tripped_at) : null,
      cooldownUntil: row.cooldown_until !== null ? String(row.cooldown_until) : null,
      halfOpenProbeRunId:
        row.half_open_probe_run_id !== null ? Number(row.half_open_probe_run_id) : null,
      overrideUntil: row.override_until !== null ? String(row.override_until) : null,
      overrideReason: row.override_reason !== null ? String(row.override_reason) : null,
      overrideBy: row.override_by !== null ? String(row.override_by) : null,
      tripCount: Number(row.trip_count ?? 0),
      updatedAt: String(row.updated_at)
    };
  }
}
