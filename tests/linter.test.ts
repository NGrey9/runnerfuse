import { describe, expect, it } from 'vitest';
import { lintWorkflowYaml } from '../src/core/linter.js';

describe('Workflow YAML Static Linter & Auto-Hardening Patch Generator', () => {
  it('flags vulnerable workflow missing concurrency, timeout, draft guard, matrix bounds, and preflight action', () => {
    const riskyYaml = `
name: CI
on:
  push:
  pull_request:

jobs:
  test:
    runs-on: macos-14
    strategy:
      fail-fast: false
      matrix:
        node: [18, 20, 22, 24]
        os: [ubuntu-latest, windows-latest, macos-14]
        shard: [1, 2, 3]
    steps:
      - uses: actions/checkout@v4
      - run: npm test
`;
    const result = lintWorkflowYaml(riskyYaml);
    const ruleIds = result.issues.map((i) => i.ruleId);

    expect(ruleIds).toContain('RF-LINT-001');
    expect(ruleIds).toContain('RF-LINT-002');
    expect(ruleIds).toContain('RF-LINT-003');
    expect(ruleIds).toContain('RF-LINT-004');
    expect(ruleIds).toContain('RF-LINT-005');
    expect(result.riskScore).toBe(100);
    expect(result.hardenedPatchSnippet).toContain('cancel-in-progress: true');
  });

  it('scores a hardened RunnerFuse workflow at 0 risk with 0 issues', () => {
    const safeYaml = `
name: Hardened CI
on:
  pull_request:

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    if: github.event.pull_request.draft == false
    steps:
      - uses: runnerfuse/preflight-guard@v1
      - uses: actions/checkout@v4
      - run: npm test
`;
    const result = lintWorkflowYaml(safeYaml);
    expect(result.issues).toHaveLength(0);
    expect(result.riskScore).toBe(0);
  });
});
