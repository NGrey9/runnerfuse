export interface WorkflowLintIssue {
  readonly ruleId:
    | 'RF-LINT-001'
    | 'RF-LINT-002'
    | 'RF-LINT-003'
    | 'RF-LINT-004'
    | 'RF-LINT-005';
  readonly severity: 'high' | 'medium' | 'low';
  readonly title: string;
  readonly detail: string;
  readonly recommendation: string;
}

export interface WorkflowLintResult {
  readonly riskScore: number;
  readonly issues: readonly WorkflowLintIssue[];
  readonly hardenedPatchSnippet: string;
}

/**
 * Zero-dependency GitHub Actions workflow YAML static analyzer.
 * Detects missing concurrency cancel-in-progress, missing timeout-minutes,
 * unbounded matrices, unguarded expensive macOS/larger runners on PRs, and missing preflight guard.
 */
export function lintWorkflowYaml(yamlContent: string): WorkflowLintResult {
  const issues: WorkflowLintIssue[] = [];
  const normalized = yamlContent.replace(/\r\n/g, '\n');

  const hasConcurrency = /^concurrency\s*:/m.test(normalized);
  const hasCancelInProgress = /cancel-in-progress\s*:\s*true/i.test(normalized);
  if (!hasConcurrency || !hasCancelInProgress) {
    issues.push({
      ruleId: 'RF-LINT-001',
      severity: 'high',
      title: 'Missing concurrency cancel-in-progress guard',
      detail:
        'Without concurrency.cancel-in-progress: true, rapid AI coding agent pushes stack duplicate CI runs simultaneously.',
      recommendation:
        'Add top-level concurrency block with group: ${{ github.workflow }}-${{ github.ref }} and cancel-in-progress: true.'
    });
  }

  const hasJobs = /^jobs\s*:/m.test(normalized);
  const hasTimeout = /\btimeout-minutes\s*:\s*\d+/i.test(normalized);
  if (hasJobs && !hasTimeout) {
    issues.push({
      ruleId: 'RF-LINT-002',
      severity: 'high',
      title: 'Missing job timeout-minutes cap',
      detail:
        'GitHub Actions defaults to 360 minutes (6 hours) per job. A hung AI test loop can burn up to $28.80 per macOS job.',
      recommendation: 'Set timeout-minutes: 20 (or appropriate cap) on every job.'
    });
  }

  // Estimate matrix fan-out size from inline arrays like `node: [18, 20, 22, 24]`
  if (/\bmatrix\s*:/i.test(normalized)) {
    const inlineArrays = [...normalized.matchAll(/:\s*\[([^\]]+)\]/g)];
    let product = 1;
    for (const match of inlineArrays) {
      const items = (match[1] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (items.length > 1) {
        product *= items.length;
      }
    }
    const hasFailFastFalse = /fail-fast\s*:\s*false/i.test(normalized);
    if (product > 12 || hasFailFastFalse) {
      issues.push({
        ruleId: 'RF-LINT-003',
        severity: product > 20 ? 'high' : 'medium',
        title: `High matrix fan-out risk (estimated ${product} parallel jobs)`,
        detail:
          'Large matrices combined with AI-agent retries multiply runner minutes exponentially (10 retries x 24 jobs = 240 runs).',
        recommendation: 'Set max-parallel, enable fail-fast: true, or gate full matrix to main branch / merge queue.'
      });
    }
  }

  const hasExpensiveRunner = /runs-on\s*:.*(?:macos|16-cores|32-cores|64-cores|xlarge|large)/i.test(normalized);
  const triggersOnPr = /\bpull_request(?:_target)?\b/i.test(normalized);
  const guardsDraftPr = /github\.event\.pull_request\.draft\s*==\s*false/i.test(normalized);
  if (hasExpensiveRunner && triggersOnPr && !guardsDraftPr) {
    issues.push({
      ruleId: 'RF-LINT-004',
      severity: 'high',
      title: 'Expensive macOS/Larger runner runs unconditionally on draft PRs',
      detail:
        'macOS (10x = $0.08/min) and Larger runners triggered on every draft PR push allow runaway agent loops to burn thousands.',
      recommendation: "Add `if: github.event.pull_request.draft == false` or restrict expensive runners to labeled/ready PRs."
    });
  }

  const hasPreflightAction = /runnerfuse|preflight-guard/i.test(normalized);
  if (hasJobs && !hasPreflightAction) {
    issues.push({
      ruleId: 'RF-LINT-005',
      severity: 'low',
      title: 'RunnerFuse preflight-guard step not configured',
      detail: 'Adding the 0-dependency RunnerFuse preflight step halts runs locally before heavy checkout/build steps execute.',
      recommendation: 'Add `uses: NGrey9/runnerfuse/action@v1` as the first step of expensive jobs.'
    });
  }

  const weights: Record<WorkflowLintIssue['severity'], number> = {
    high: 30,
    medium: 15,
    low: 10
  };
  const riskScore = Math.min(
    100,
    issues.reduce((sum, issue) => sum + weights[issue.severity], 0)
  );

  const patchLines = [
    '# RunnerFuse Auto-Hardening Patch',
    'concurrency:',
    '  group: ${{ github.workflow }}-${{ github.ref }}',
    '  cancel-in-progress: true',
    '',
    '# Add to each job in `jobs:`',
    '#   timeout-minutes: 20',
    '#   if: github.event.pull_request.draft == false',
    '#   steps:',
    '#     - name: RunnerFuse Preflight Circuit Breaker',
    '#       uses: NGrey9/runnerfuse/action@v1',
    '#       with:',
    '#         api-url: ${{ vars.RUNNERFUSE_API_URL }}',
    '#         api-key: ${{ secrets.RUNNERFUSE_API_KEY }}'
  ];

  return {
    riskScore,
    issues,
    hardenedPatchSnippet: patchLines.join('\n')
  };
}
