import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FinOpsLedger } from '../src/core/ledger.js';

describe('Immutable FinOps SQLite WAL Ledger', () => {
  const tempDirs: string[] = [];

  function createTempDbPath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'runnerfuse-ledger-'));
    tempDirs.push(dir);
    return join(dir, 'finops.sqlite');
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('initializes SQLite in WAL mode and enforces delivery & (repo, run_id, attempt) idempotency', () => {
    const dbPath = createTempDbPath();
    const ledger = new FinOpsLedger(dbPath);
    try {
      expect(ledger.getJournalMode()).toBe('wal');

      // Delivery idempotency
      expect(ledger.claimDelivery('deliv-001', 'workflow_run', 'abc123', 'acme', 'acme/app')).toBe(true);
      expect(ledger.claimDelivery('deliv-001', 'workflow_run', 'abc123', 'acme', 'acme/app')).toBe(false);

      const nowIso = new Date().toISOString();
      const first = ledger.upsertWorkflowRun({
        org: 'acme',
        repoFullName: 'acme/app',
        runId: 9001,
        runAttempt: 1,
        workflowName: 'CI',
        headBranch: 'main',
        headSha: 'abcdef1',
        actor: 'claude-code',
        actorCategory: 'ai_agent',
        eventTrigger: 'push',
        status: 'in_progress',
        isPrivateRepo: true,
        estimatedCostMicroCents: 800_000n,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      expect(first.inserted).toBe(true);

      // Re-delivering the exact same (repo, run_id, run_attempt) updates without duplicating row or doubling cost
      const second = ledger.upsertWorkflowRun({
        org: 'acme',
        repoFullName: 'acme/app',
        runId: 9001,
        runAttempt: 1,
        workflowName: 'CI',
        headBranch: 'main',
        headSha: 'abcdef1',
        actor: 'claude-code',
        actorCategory: 'ai_agent',
        eventTrigger: 'push',
        status: 'completed',
        conclusion: 'failure',
        isPrivateRepo: true,
        estimatedCostMicroCents: 1_600_000n,
        createdAt: nowIso,
        updatedAt: nowIso
      });
      expect(second.inserted).toBe(false);

      // Recording job actuals reconciles run actual cost cleanly without summing estimate + actual
      ledger.upsertWorkflowJob({
        org: 'acme',
        repoFullName: 'acme/app',
        runId: 9001,
        runAttempt: 1,
        jobId: 5001,
        jobName: 'build',
        runnerLabel: 'macos-14',
        runnerOs: 'macos',
        runnerCores: 3,
        runnerTier: 'standard',
        rateMicroCentsPerMin: 8_000_000n,
        durationSeconds: 125,
        billableMinutes: 3n,
        costMicroCents: 24_000_000n, // $0.24
        status: 'completed',
        conclusion: 'failure',
        startedAt: nowIso,
        completedAt: nowIso
      });

      // Duplicate job delivery must remain idempotent
      ledger.upsertWorkflowJob({
        org: 'acme',
        repoFullName: 'acme/app',
        runId: 9001,
        runAttempt: 1,
        jobId: 5001,
        jobName: 'build',
        runnerLabel: 'macos-14',
        runnerOs: 'macos',
        runnerCores: 3,
        runnerTier: 'standard',
        rateMicroCentsPerMin: 8_000_000n,
        durationSeconds: 125,
        billableMinutes: 3n,
        costMicroCents: 24_000_000n,
        status: 'completed',
        conclusion: 'failure',
        startedAt: nowIso,
        completedAt: nowIso
      });

      const spend = ledger.getSpendSummary('acme');
      expect(spend.totalRunsToday).toBe(1);
      expect(spend.dailyMicroCents).toBe(24_000_000n);
      expect(spend.dailyUsd).toBe('$0.2400');
    } finally {
      ledger.close();
    }
  });

  it('handles concurrent WAL writes across two connections with BEGIN IMMEDIATE and maintains SHA-256 audit chain', async () => {
    const dbPath = createTempDbPath();
    const writerA = new FinOpsLedger(dbPath);
    const writerB = new FinOpsLedger(dbPath);

    try {
      const nowIso = new Date().toISOString();
      const tasks: Promise<void>[] = [];

      for (let i = 0; i < 20; i++) {
        const ledger = i % 2 === 0 ? writerA : writerB;
        tasks.push(
          Promise.resolve().then(() => {
            ledger.claimDelivery(`concurrent-deliv-${i}`, 'workflow_run', `hash-${i}`, 'acme', 'acme/core');
            ledger.upsertWorkflowRun({
              org: 'acme',
              repoFullName: 'acme/core',
              runId: 10_000 + i,
              runAttempt: 1,
              workflowName: 'CI',
              headBranch: 'main',
              headSha: `deadbee${i}`,
              actor: 'codex',
              actorCategory: 'ai_agent',
              eventTrigger: 'push',
              status: 'completed',
              conclusion: 'failure',
              isPrivateRepo: true,
              billableMinutes: 2n,
              estimatedCostMicroCents: 1_600_000n,
              createdAt: nowIso,
              updatedAt: nowIso
            });
            ledger.appendAuditLog({
              org: 'acme',
              repoFullName: 'acme/core',
              runId: 10_000 + i,
              eventType: 'CANCEL_DRY_RUN',
              actor: 'runnerfuse',
              details: { seq: i }
            });
          })
        );
      }

      await Promise.all(tasks);

      const spend = writerA.getSpendSummary('acme');
      expect(spend.totalRunsToday).toBe(20);
      expect(spend.dailyMicroCents).toBe(32_000_000n); // 20 * $0.016 = $0.32

      const chain = writerB.verifyAuditChain();
      expect(chain.valid).toBe(true);
      expect(chain.totalEntries).toBe(20);
      expect(chain.brokenAtId).toBeNull();
    } finally {
      writerA.close();
      writerB.close();
    }
  });

  it('persists circuit OPEN -> HALF_OPEN -> MANUAL_OVERRIDE -> MANUAL_RESET transitions', () => {
    const ledger = new FinOpsLedger(':memory:');
    try {
      const tripped = ledger.tripCircuit({
        org: 'acme',
        repoFullName: 'acme/api',
        scopeKey: 'workflow:Deploy',
        ruleCode: 'RAPID_RERUN_LOOP',
        reason: '6 runs in 5m',
        cooldownMinutes: 15,
        actor: 'claude-code',
        runId: 77
      });
      expect(tripped.state).toBe('OPEN');
      expect(tripped.tripCount).toBe(1);

      const overridden = ledger.setManualOverride({
        org: 'acme',
        repoFullName: 'acme/api',
        scopeKey: 'workflow:Deploy',
        durationMinutes: 45,
        reason: 'Hotfix release',
        actor: 'sre-lead'
      });
      expect(overridden.overrideBy).toBe('sre-lead');
      expect(overridden.overrideUntil).not.toBeNull();

      const halfOpen = ledger.transitionCircuitToHalfOpen('acme', 'acme/api', 'workflow:Deploy', 88);
      expect(halfOpen?.state).toBe('HALF_OPEN');
      expect(halfOpen?.halfOpenProbeRunId).toBe(88);

      const reset = ledger.closeCircuit({
        org: 'acme',
        repoFullName: 'acme/api',
        scopeKey: 'workflow:Deploy',
        actor: 'sre-lead',
        reason: 'Loop fixed',
        manual: true
      });
      expect(reset.state).toBe('CLOSED');
      expect(reset.tripReason).toBeNull();

      expect(ledger.verifyAuditChain().valid).toBe(true);
    } finally {
      ledger.close();
    }
  });
});
