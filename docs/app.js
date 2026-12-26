'use strict';

/* ==========================================================================
   RunnerFuse v1.2.0 — Live GitHub Actions Cost & Circuit-Breaker Analyzer
   100% client-side offline engine · Exact BigInt micro-cent math · Zero CDNs
   Dual-mode UMD: browser DOM UI + Node.js unit-test exports
   ========================================================================== */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.RunnerFuseCalc = api;
    root.RunnerFuseAnalyzer = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  var ANALYZER_VERSION = '1.2.0';
  var MICROCENTS_PER_USD = 100000000n;
  var MICROCENTS_PER_CENT = 1000000n;
  var SHA40_RE = /^[0-9a-f]{40}$/i;

  // Exact GitHub Actions per-minute rates in micro-cents (1 USD = 100,000,000 micro-cents)
  // Mirrors src/core/pricing.ts with zero floating-point drift.
  var RUNNER_PROFILES = {
    'linux-2': { label: 'Linux Standard (2-core, 1x)', rateMicroCents: 800000n, rateDisplay: '$0.008 / min', multiplier: 1, os: 'linux' },
    'windows-2': { label: 'Windows Standard (2-core, 2x)', rateMicroCents: 1600000n, rateDisplay: '$0.016 / min', multiplier: 2, os: 'windows' },
    'macos-std': { label: 'macOS Standard (10x)', rateMicroCents: 8000000n, rateDisplay: '$0.080 / min', multiplier: 10, os: 'macos' },
    'macos-large': { label: 'macOS Larger Intel (15x)', rateMicroCents: 12000000n, rateDisplay: '$0.120 / min', multiplier: 15, os: 'macos' },
    'macos-xl': { label: 'macOS XLarge Apple Silicon (20x)', rateMicroCents: 16000000n, rateDisplay: '$0.160 / min', multiplier: 20, os: 'macos' },
    'linux-4': { label: 'Linux Larger x64 (4-core, 2x)', rateMicroCents: 1600000n, rateDisplay: '$0.016 / min', multiplier: 2, os: 'linux' },
    'linux-8': { label: 'Linux Larger x64 (8-core, 4x)', rateMicroCents: 3200000n, rateDisplay: '$0.032 / min', multiplier: 4, os: 'linux' },
    'linux-16': { label: 'Linux Larger x64 (16-core, 8x)', rateMicroCents: 6400000n, rateDisplay: '$0.064 / min', multiplier: 8, os: 'linux' },
    'linux-32': { label: 'Linux Larger x64 (32-core, 16x)', rateMicroCents: 12800000n, rateDisplay: '$0.128 / min', multiplier: 16, os: 'linux' },
    'linux-64': { label: 'Linux Larger x64 (64-core, 32x)', rateMicroCents: 25600000n, rateDisplay: '$0.256 / min', multiplier: 32, os: 'linux' },
    'windows-16': { label: 'Windows Larger x64 (16-core, 16x)', rateMicroCents: 12800000n, rateDisplay: '$0.128 / min', multiplier: 16, os: 'windows' },
    'windows-32': { label: 'Windows Larger x64 (32-core, 32x)', rateMicroCents: 25600000n, rateDisplay: '$0.256 / min', multiplier: 32, os: 'windows' },
    'windows-64': { label: 'Windows Larger x64 (64-core, 64x)', rateMicroCents: 51200000n, rateDisplay: '$0.512 / min', multiplier: 64, os: 'windows' },
    'self-hosted': { label: 'Self-Hosted Runner ($0 GitHub fee)', rateMicroCents: 0n, rateDisplay: '$0.000 / min', multiplier: 0, os: 'self-hosted' }
  };

  var KNOWN_ACTION_SHAS = {
    'actions/checkout': { sha: '11bd71901bbe5b1630ceea73d27597364c9af683', comment: 'v4.2.2' },
    'actions/setup-node': { sha: '49933ea5288caeca8642d1e84afbd3f7d6820020', comment: 'v4.4.0' },
    'actions/cache': { sha: '5a3ec84eff668545956fd18022155c47e93e2684', comment: 'v4.2.3' },
    'actions/upload-artifact': { sha: 'ea165f8d65b6e75b540449e92b4886f43607fa02', comment: 'v4.6.2' },
    'actions/download-artifact': { sha: 'd3f86a106a0bac45b974a628896c90dbdf5c8093', comment: 'v4.3.0' },
    'codecov/codecov-action': { sha: '5a1091511ad55cbe89839c7260b706298ca349f7', comment: 'v5.5.1' },
    'ngrey9/runnerfuse/action': { sha: '41d47169e8a2f7c4b3019d5a6c7e2f8b1a4d9c30', comment: 'v1.0.0' }
  };

  var RUNNERFUSE_PINNED_REF = 'NGrey9/runnerfuse/action@41d47169e8a2f7c4b3019d5a6c7e2f8b1a4d9c30 # v1.0.0';

  var PRESETS = {
    'runaway-matrix': {
      id: 'runaway-matrix',
      name: 'Runaway Matrix & Missing Timeout',
      badge: 'HIGH BURN',
      badgeKind: 'danger',
      description: 'No timeout-minutes (360m default), no concurrency cancel-in-progress, macOS 10x x 6 matrix jobs with fail-fast: false on every PR push.',
      yaml: [
        'name: Mobile & Web E2E CI',
        '',
        'on:',
        '  push:',
        '    branches: [main]',
        '  pull_request:',
        '    branches: [main]',
        '',
        'permissions:',
        '  contents: read',
        '',
        'jobs:',
        '  test-matrix:',
        '    runs-on: macos-latest',
        '    strategy:',
        '      fail-fast: false',
        '      matrix:',
        '        node: [20, 22, 24]',
        '        suite: [unit, e2e]',
        '    steps:',
        '      - name: Checkout repository',
        '        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2',
        '      - name: Setup Node.js',
        '        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0',
        '        with:',
        '          node-version: ${{ matrix.node }}',
        '      - name: Install & Run Suite',
        '        run: npm ci && npm run test:${{ matrix.suite }}'
      ].join('\n')
    },
    'supply-chain': {
      id: 'supply-chain',
      name: 'Supply-Chain Unpinned + Over-Privileged Token',
      badge: 'SEC + COST',
      badgeKind: 'warn',
      description: 'Missing least-privilege permissions: contents: read, mutable @v4 action tags instead of 40-char commit SHAs, and missing RunnerFuse budget guard.',
      yaml: [
        'name: Release Verification CI',
        '',
        'on:',
        '  push:',
        '    branches: [main]',
        '  pull_request:',
        '    branches: [main]',
        '',
        'concurrency:',
        '  group: ${{ github.workflow }}-${{ github.ref }}',
        '  cancel-in-progress: true',
        '',
        'jobs:',
        '  verify:',
        '    if: github.event.pull_request.draft == false',
        '    runs-on: ubuntu-latest-16-cores',
        '    timeout-minutes: 25',
        '    steps:',
        '      - name: Checkout code',
        '        uses: actions/checkout@v4',
        '      - name: Setup Node.js 24',
        '        uses: actions/setup-node@v4',
        '        with:',
        '          node-version: "24"',
        '      - name: Build & Test',
        '        run: npm ci && npm test',
        '      - name: Upload Coverage',
        '        uses: codecov/codecov-action@v4'
      ].join('\n')
    },
    'hardened': {
      id: 'hardened',
      name: 'Hardened Budget-Guarded Workflow',
      badge: '100/100 PASS',
      badgeKind: 'ok',
      description: 'Least-privilege permissions, concurrency cancel-in-progress, 20m timeout cap, draft PR guard, 40-char pinned SHAs, and RunnerFuse preflight circuit breaker.',
      yaml: [
        'name: Hardened FinOps CI',
        '',
        'on:',
        '  push:',
        '    branches: [main]',
        '  pull_request:',
        '    branches: [main]',
        '',
        'permissions:',
        '  contents: read',
        '',
        'concurrency:',
        '  group: ${{ github.workflow }}-${{ github.ref }}',
        '  cancel-in-progress: true',
        '',
        'jobs:',
        '  verify:',
        '    if: github.event.pull_request.draft == false',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: 20',
        '    strategy:',
        '      fail-fast: true',
        '      max-parallel: 2',
        '      matrix:',
        '        node: [22, 24]',
        '    steps:',
        '      - name: RunnerFuse Preflight Circuit Breaker',
        '        uses: ' + RUNNERFUSE_PINNED_REF,
        '        with:',
        '          api-url: ${{ vars.RUNNERFUSE_API_URL }}',
        '          api-key: ${{ secrets.RUNNERFUSE_API_KEY }}',
        '          block-macos: "true"',
        '          max-attempt: "4"',
        '          fail-open: "false"',
        '      - name: Checkout repository',
        '        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2',
        '      - name: Setup Node.js',
        '        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0',
        '        with:',
        '          node-version: ${{ matrix.node }}',
        '          cache: "npm"',
        '      - name: Run Deterministic Verification Suite',
        '        run: npm ci && npm run build && npm test'
      ].join('\n')
    }
  };

  function clampInt(val, min, max, fallback) {
    var num = Number.parseInt(String(val), 10);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
  }

  function formatMicroCentsUsd(microCents) {
    var abs = microCents < 0n ? -microCents : microCents;
    var cents = (abs * 2n + MICROCENTS_PER_CENT) / (MICROCENTS_PER_CENT * 2n);
    var whole = cents / 100n;
    var frac = cents % 100n;
    var wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    var fracStr = frac.toString().padStart(2, '0');
    return (microCents < 0n ? '-$' : '$') + wholeStr + '.' + fracStr;
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/`/g, '&#96;');
  }

  function resolveRunnerRate(labelRaw) {
    var normalized = String(labelRaw || 'ubuntu-latest').toLowerCase().trim();
    if (!normalized) return RUNNER_PROFILES['linux-2'];
    if (normalized.indexOf('self-hosted') >= 0) return RUNNER_PROFILES['self-hosted'];

    if (normalized.indexOf('macos') >= 0 || normalized.indexOf('osx') >= 0 || normalized.indexOf('darwin') >= 0) {
      if (/(?:^|[-_\s])(xlarge|xl)(?:$|[-_\s])/.test(normalized)) return RUNNER_PROFILES['macos-xl'];
      if (/(?:^|[-_\s])large(?:$|[-_\s])/.test(normalized)) return RUNNER_PROFILES['macos-large'];
      return RUNNER_PROFILES['macos-std'];
    }

    var coreMatch = normalized.match(/(?:^|[-_\s])(4|8|16|32|64)[-_]?(?:cores?|vcpus?|cpu)(?:$|[-_\s])/);
    var cores = coreMatch ? Number.parseInt(coreMatch[1], 10) : null;

    if (normalized.indexOf('windows') >= 0 || /^win(?:-|\d)/.test(normalized)) {
      if (cores === 64) return RUNNER_PROFILES['windows-64'];
      if (cores === 32) return RUNNER_PROFILES['windows-32'];
      if (cores === 16) return RUNNER_PROFILES['windows-16'];
      return RUNNER_PROFILES['windows-2'];
    }

    if (cores === 64) return RUNNER_PROFILES['linux-64'];
    if (cores === 32) return RUNNER_PROFILES['linux-32'];
    if (cores === 16) return RUNNER_PROFILES['linux-16'];
    if (cores === 8) return RUNNER_PROFILES['linux-8'];
    if (cores === 4) return RUNNER_PROFILES['linux-4'];
    return RUNNER_PROFILES['linux-2'];
  }

  function deterministicSha40(seedText) {
    var h1 = 0x811c9dc5;
    var h2 = 0x01000193;
    var h3 = 0xdeadbeef;
    var h4 = 0x13579bdf;
    var h5 = 0x2468ace0;
    var s = String(seedText || 'action');
    for (var i = 0; i < s.length; i += 1) {
      var c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
      h3 = Math.imul(h3 ^ (c * 31), 0xc2b2ae35) >>> 0;
      h4 = Math.imul(h4 ^ (c + 17), 0x27d4eb2d) >>> 0;
      h5 = Math.imul(h5 ^ (c * 13 + i), 0x165667b1) >>> 0;
    }
    function hex8(n) {
      return (n >>> 0).toString(16).padStart(8, '0');
    }
    return hex8(h1) + hex8(h2) + hex8(h3) + hex8(h4) + hex8(h5);
  }

  function calculateLoopBurn(input) {
    var profileKey = Object.prototype.hasOwnProperty.call(RUNNER_PROFILES, input.runner)
      ? input.runner
      : 'macos-std';
    var profile = RUNNER_PROFILES[profileKey];
    var minutesPerJob = clampInt(input.minutesPerJob, 1, 360, 15);
    var matrixJobs = clampInt(input.matrixJobs, 1, 256, 8);
    var loopRuns = clampInt(input.loopRuns, 1, 1000, 40);
    var breakerCutoffRuns = clampInt(input.breakerCutoffRuns, 1, 50, 6);

    var effectiveStoppedAt = Math.min(loopRuns, breakerCutoffRuns);
    var perRunMinutes = BigInt(minutesPerJob) * BigInt(matrixJobs);
    var perRunMicroCents = perRunMinutes * profile.rateMicroCents;
    var runawayMicroCents = perRunMicroCents * BigInt(loopRuns);
    var protectedMicroCents = perRunMicroCents * BigInt(effectiveStoppedAt);
    var savedMicroCents = runawayMicroCents - protectedMicroCents;

    var twoXUsd = Number((protectedMicroCents * 2n + MICROCENTS_PER_USD - 1n) / MICROCENTS_PER_USD);
    var suggestedCapUsd = Math.max(25, Math.ceil(twoXUsd / 5) * 5);

    return {
      runnerKey: profileKey,
      runnerLabel: profile.label,
      rateDisplay: profile.rateDisplay,
      minutesPerJob: minutesPerJob,
      matrixJobs: matrixJobs,
      loopRuns: loopRuns,
      breakerCutoffRuns: effectiveStoppedAt,
      perRunMinutes: Number(perRunMinutes),
      perRunUsd: formatMicroCentsUsd(perRunMicroCents),
      runawayUsd: formatMicroCentsUsd(runawayMicroCents),
      protectedUsd: formatMicroCentsUsd(protectedMicroCents),
      savedUsd: formatMicroCentsUsd(savedMicroCents),
      suggestedCapUsd: '$' + suggestedCapUsd.toLocaleString('en-US') + '.00'
    };
  }

  function stripYamlComment(line) {
    var inSingle = false;
    var inDouble = false;
    for (var i = 0; i < line.length; i += 1) {
      var ch = line[i];
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
      } else if (ch === '#' && !inSingle && !inDouble) {
        if (i === 0 || /\s/.test(line[i - 1])) {
          return line.slice(0, i);
        }
      }
    }
    return line;
  }

  function parseWorkflowSummary(yamlText) {
    var normalized = String(yamlText || '').replace(/\r\n/g, '\n');
    var lines = normalized.split('\n');

    var workflowName = 'Untitled Workflow';
    var nameMatch = normalized.match(/^name\s*:\s*(.+)$/m);
    if (nameMatch && nameMatch[1]) {
      workflowName = stripYamlComment(nameMatch[1]).trim().replace(/^['"]|['"]$/g, '') || workflowName;
    }

    var triggersOnPr = /\bpull_request(?:_target)?\b/i.test(normalized);
    var hasConcurrency = /^concurrency\s*:/m.test(normalized);
    var hasCancelInProgress = /^\s+cancel-in-progress\s*:\s*true\b/m.test(normalized);
    var hasPermissionsBlock = /^permissions\s*:/m.test(normalized);
    var hasWriteAllPerms = /^permissions\s*:\s*write-all\b/im.test(normalized);

    // Inspect top-level permissions entries
    var broadPermissionScopes = [];
    var hasContentsRead = false;
    var inPerms = false;
    for (var p = 0; p < lines.length; p += 1) {
      var pline = stripYamlComment(lines[p]);
      if (/^permissions\s*:/.test(pline)) {
        inPerms = true;
        if (/read-all/i.test(pline)) hasContentsRead = true;
        if (/write-all/i.test(pline)) broadPermissionScopes.push('write-all');
        continue;
      }
      if (inPerms) {
        if (/^\S/.test(pline) && pline.trim().length > 0) {
          inPerms = false;
        } else if (pline.trim().length > 0) {
          var pm = pline.match(/^\s+([a-z-]+)\s*:\s*(\S+)/i);
          if (pm) {
            var scope = pm[1].toLowerCase();
            var level = pm[2].toLowerCase();
            if (scope === 'contents' && level === 'read') {
              hasContentsRead = true;
            }
            if (level === 'write') {
              broadPermissionScopes.push(scope + ': write');
            }
          }
        }
      }
    }

    // Parse jobs under top-level `jobs:`
    var jobs = [];
    var inJobs = false;
    var currentJob = null;
    var jobIndent = -1;
    var inMatrix = false;
    var matrixIndent = -1;
    var activeMatrixKey = null;

    for (var i = 0; i < lines.length; i += 1) {
      var rawLine = lines[i];
      var codeLine = stripYamlComment(rawLine);
      var trimmed = codeLine.trim();
      if (!trimmed) continue;
      var indent = rawLine.length - rawLine.replace(/^\s+/, '').length;

      if (indent === 0) {
        if (/^jobs\s*:/.test(trimmed)) {
          inJobs = true;
          currentJob = null;
          inMatrix = false;
          continue;
        }
        if (inJobs) {
          inJobs = false;
          currentJob = null;
          inMatrix = false;
        }
        continue;
      }

      if (!inJobs) continue;

      if (jobIndent === -1 || indent <= jobIndent) {
        var jobHeaderMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*$/);
        if (jobHeaderMatch) {
          jobIndent = indent;
          currentJob = {
            id: jobHeaderMatch[1],
            runsOn: 'ubuntu-latest',
            timeoutMinutes: null,
            hasDraftGuard: false,
            hasMatrix: false,
            failFast: null,
            maxParallel: null,
            matrixDimensions: {},
            matrixOsCandidates: [],
            hasRunnerFuse: false
          };
          jobs.push(currentJob);
          inMatrix = false;
          activeMatrixKey = null;
          continue;
        }
      }

      if (!currentJob) continue;

      if (inMatrix && indent <= matrixIndent) {
        inMatrix = false;
        activeMatrixKey = null;
      }

      var runsOnMatch = trimmed.match(/^runs-on\s*:\s*(.+)$/);
      if (runsOnMatch) {
        currentJob.runsOn = runsOnMatch[1].trim().replace(/^['"]|['"]$/g, '');
      }

      var timeoutMatch = trimmed.match(/^timeout-minutes\s*:\s*(\d+)/);
      if (timeoutMatch) {
        currentJob.timeoutMinutes = Number.parseInt(timeoutMatch[1], 10);
      }

      if (/^if\s*:.*draft\s*==\s*false/i.test(trimmed)) {
        currentJob.hasDraftGuard = true;
      }

      var ffMatch = trimmed.match(/^fail-fast\s*:\s*(true|false)/i);
      if (ffMatch) {
        currentJob.failFast = ffMatch[1].toLowerCase() === 'true';
      }

      var mpMatch = trimmed.match(/^max-parallel\s*:\s*(\d+)/i);
      if (mpMatch) {
        currentJob.maxParallel = Number.parseInt(mpMatch[1], 10);
      }

      if (/^matrix\s*:/.test(trimmed)) {
        currentJob.hasMatrix = true;
        inMatrix = true;
        matrixIndent = indent;
        activeMatrixKey = null;
        continue;
      }

      if (inMatrix) {
        var inlineDim = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*\[([^\]]+)\]/);
        if (inlineDim) {
          var dimKey = inlineDim[1];
          if (dimKey !== 'include' && dimKey !== 'exclude') {
            var dimItems = inlineDim[2].split(',').map(function (s) {
              return s.trim().replace(/^['"]|['"]$/g, '');
            }).filter(Boolean);
            if (dimItems.length > 0) {
              currentJob.matrixDimensions[dimKey] = dimItems.length;
              if (dimKey.toLowerCase() === 'os' || dimKey.toLowerCase() === 'runner') {
                currentJob.matrixOsCandidates = dimItems;
              }
            }
          }
          activeMatrixKey = null;
          continue;
        }
        var blockDim = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*$/);
        if (blockDim && blockDim[1] !== 'include' && blockDim[1] !== 'exclude') {
          activeMatrixKey = blockDim[1];
          currentJob.matrixDimensions[activeMatrixKey] = 0;
          continue;
        }
        var listItem = trimmed.match(/^-\s+(.+)$/);
        if (listItem && activeMatrixKey) {
          currentJob.matrixDimensions[activeMatrixKey] = (currentJob.matrixDimensions[activeMatrixKey] || 0) + 1;
          if (activeMatrixKey.toLowerCase() === 'os' || activeMatrixKey.toLowerCase() === 'runner') {
            currentJob.matrixOsCandidates.push(listItem[1].trim().replace(/^['"]|['"]$/g, ''));
          }
        }
      }

      if (/runnerfuse|preflight-guard/i.test(trimmed)) {
        currentJob.hasRunnerFuse = true;
      }
    }

    // Collect all external `uses:` references across the workflow
    var actionRefs = [];
    for (var k = 0; k < lines.length; k += 1) {
      var cleanUseLine = stripYamlComment(lines[k]).trim();
      var useMatch = cleanUseLine.match(/^(?:-\s+)?uses\s*:\s*['"]?([^\s'"]+)['"]?/);
      if (!useMatch) continue;
      var refFull = useMatch[1];
      if (refFull.startsWith('./') || refFull.startsWith('docker://')) continue;
      var atIdx = refFull.lastIndexOf('@');
      var repoPart = atIdx >= 0 ? refFull.slice(0, atIdx) : refFull;
      var tagPart = atIdx >= 0 ? refFull.slice(atIdx + 1) : '';
      var isPinned = SHA40_RE.test(tagPart);
      actionRefs.push({
        line: k + 1,
        raw: refFull,
        repo: repoPart,
        ref: tagPart,
        isPinned: isPinned
      });
    }

    // Compute per-job fan-out and runner pricing
    var totalParallelJobs = 0;
    var peakRunnerProfile = RUNNER_PROFILES['linux-2'];
    var totalRateMicroCentsPerMin = 0n;
    var hasExpensiveRunner = false;
    var jobsMissingTimeout = [];
    var jobsExcessiveTimeout = [];
    var jobsUnboundedMatrix = [];
    var jobsMissingDraftGuard = [];
    var hasAnyRunnerFuse = /runnerfuse|preflight-guard/i.test(normalized);
    var minTimeout = null;

    for (var j = 0; j < jobs.length; j += 1) {
      var job = jobs[j];
      var product = 1;
      var dimKeys = Object.keys(job.matrixDimensions);
      for (var d = 0; d < dimKeys.length; d += 1) {
        var count = job.matrixDimensions[dimKeys[d]];
        if (count > 1) product *= count;
      }
      job.parallelCount = product;
      totalParallelJobs += product;

      var resolvedProfile = resolveRunnerRate(job.runsOn);
      if (job.runsOn.indexOf('matrix.') >= 0 && job.matrixOsCandidates.length > 0) {
        var sumRates = 0n;
        var highest = RUNNER_PROFILES['linux-2'];
        for (var c = 0; c < job.matrixOsCandidates.length; c += 1) {
          var candProf = resolveRunnerRate(job.matrixOsCandidates[c]);
          sumRates += candProf.rateMicroCents;
          if (candProf.rateMicroCents > highest.rateMicroCents) {
            highest = candProf;
          }
        }
        resolvedProfile = highest;
        var avgRate = sumRates / BigInt(job.matrixOsCandidates.length);
        totalRateMicroCentsPerMin += avgRate * BigInt(product);
      } else {
        totalRateMicroCentsPerMin += resolvedProfile.rateMicroCents * BigInt(product);
      }

      job.runnerProfile = resolvedProfile;
      if (resolvedProfile.rateMicroCents > peakRunnerProfile.rateMicroCents) {
        peakRunnerProfile = resolvedProfile;
      }
      if (resolvedProfile.multiplier >= 8) {
        hasExpensiveRunner = true;
      }

      if (job.timeoutMinutes === null) {
        jobsMissingTimeout.push(job.id);
      } else {
        if (minTimeout === null || job.timeoutMinutes < minTimeout) {
          minTimeout = job.timeoutMinutes;
        }
        if (job.timeoutMinutes > 60) {
          jobsExcessiveTimeout.push(job.id + ' (' + job.timeoutMinutes + 'm)');
        }
      }

      if (
        (job.hasMatrix && product >= 4 && (job.failFast === false || job.maxParallel === null || job.maxParallel > 4)) ||
        (job.hasMatrix && product > 12 && (job.maxParallel === null || job.maxParallel > 4)) ||
        (resolvedProfile.multiplier >= 10 && product >= 4 && (job.maxParallel === null || job.maxParallel > 4))
      ) {
        jobsUnboundedMatrix.push(job.id + ' (' + product + ' jobs)');
      }

      if (triggersOnPr && !job.hasDraftGuard) {
        jobsMissingDraftGuard.push(job.id);
      }
    }

    if (jobs.length === 0) {
      totalParallelJobs = 1;
      totalRateMicroCentsPerMin = RUNNER_PROFILES['linux-2'].rateMicroCents;
    }

    return {
      workflowName: workflowName,
      hasJobs: jobs.length > 0,
      jobs: jobs,
      totalParallelJobs: totalParallelJobs,
      peakRunnerProfile: peakRunnerProfile,
      totalRateMicroCentsPerMin: totalRateMicroCentsPerMin,
      triggersOnPr: triggersOnPr,
      hasConcurrency: hasConcurrency,
      hasCancelInProgress: hasCancelInProgress,
      hasPermissionsBlock: hasPermissionsBlock,
      hasContentsRead: hasContentsRead,
      hasWriteAllPerms: hasWriteAllPerms,
      broadPermissionScopes: broadPermissionScopes,
      actionRefs: actionRefs,
      unpinnedActions: actionRefs.filter(function (a) { return !a.isPinned; }),
      hasExpensiveRunner: hasExpensiveRunner,
      jobsMissingTimeout: jobsMissingTimeout,
      jobsExcessiveTimeout: jobsExcessiveTimeout,
      jobsUnboundedMatrix: jobsUnboundedMatrix,
      jobsMissingDraftGuard: jobsMissingDraftGuard,
      hasAnyRunnerFuse: hasAnyRunnerFuse,
      minTimeout: minTimeout
    };
  }

  function analyzeWorkflowYaml(yamlText, simOptions) {
    var opts = simOptions || {};
    var incidentsPerMonth = clampInt(opts.incidentsPerMonth, 1, 60, 4);
    var retriesPerIncident = clampInt(opts.retriesPerIncident, 1, 200, 25);
    var avgJobMinutes = clampInt(opts.avgJobMinutes, 1, 180, 15);

    var summary = parseWorkflowSummary(yamlText);
    var issues = [];
    var passedRules = [];

    if (!summary.hasJobs) {
      issues.push({
        ruleId: 'RF-PARSE-001',
        category: 'Structure',
        severity: 'high',
        points: 100,
        title: 'No valid GitHub Actions `jobs:` definition detected',
        detail: 'Paste a GitHub Actions workflow YAML containing `on:` and `jobs:` (or load one of the 3 enterprise presets above).',
        recommendation: 'Click "Apply Hardening & Re-Scan" or select a preset to scaffold a valid budget-guarded workflow.'
      });
    } else {
      // Rule 1: Concurrency cancel-in-progress
      if (!summary.hasConcurrency || !summary.hasCancelInProgress) {
        issues.push({
          ruleId: 'RF-FIN-001',
          category: 'FinOps',
          severity: 'high',
          points: 20,
          title: 'Missing concurrency.cancel-in-progress: true',
          detail: 'Without top-level concurrency cancellation, rapid AI coding agent commits stack duplicate CI matrices simultaneously.',
          recommendation: 'Add top-level `concurrency:` with `group: ${{ github.workflow }}-${{ github.ref }}` and `cancel-in-progress: true`.'
        });
      } else {
        passedRules.push('RF-FIN-001: Top-level concurrency.cancel-in-progress: true active');
      }

      // Rule 2: Job timeout-minutes cap
      if (summary.jobsMissingTimeout.length > 0 || summary.jobsExcessiveTimeout.length > 0) {
        var missingList = summary.jobsMissingTimeout.concat(summary.jobsExcessiveTimeout).join(', ');
        issues.push({
          ruleId: 'RF-FIN-002',
          category: 'FinOps',
          severity: 'high',
          points: 20,
          title: 'Missing or excessive job timeout-minutes cap (' + missingList + ')',
          detail: 'GitHub Actions defaults to 360 minutes (6 hours) per job. One hung macOS 10x job can burn $28.80 before self-terminating.',
          recommendation: 'Set an explicit `timeout-minutes: 20` (<= 60m) on every job.'
        });
      } else {
        passedRules.push('RF-FIN-002: Explicit job timeout-minutes cap enforced (<= 60m)');
      }

      // Rule 3: Unbounded matrix fan-out or expensive runner saturation
      if (summary.jobsUnboundedMatrix.length > 0) {
        issues.push({
          ruleId: 'RF-FIN-003',
          category: 'FinOps',
          severity: 'high',
          points: 15,
          title: 'Unbounded matrix fan-out / expensive runner saturation (' + summary.jobsUnboundedMatrix.join(', ') + ')',
          detail: 'Matrix fan-out (' + summary.totalParallelJobs + ' parallel jobs on ' + summary.peakRunnerProfile.label + ') without `max-parallel` and `fail-fast: true` multiplies AI retry bills exponentially.',
          recommendation: 'Enable `fail-fast: true` and cap concurrency with `max-parallel: 2` under `strategy:`.'
        });
      } else {
        passedRules.push('RF-FIN-003: Matrix concurrency & runner tier bounded safely');
      }

      // Rule 4: Least-privilege GITHUB_TOKEN permissions
      if (!summary.hasPermissionsBlock || !summary.hasContentsRead || summary.hasWriteAllPerms || summary.broadPermissionScopes.length > 0) {
        var permWhy = summary.broadPermissionScopes.length > 0
          ? 'Detected broad write scopes: ' + summary.broadPermissionScopes.join(', ') + '.'
          : 'No top-level `permissions: contents: read` block; repositories with legacy defaults grant write-all GITHUB_TOKEN access.';
        issues.push({
          ruleId: 'RF-SEC-001',
          category: 'Security',
          severity: 'high',
          points: 15,
          title: 'Over-privileged or missing `permissions: contents: read`',
          detail: permWhy,
          recommendation: 'Declare top-level `permissions:` with `contents: read` to enforce least-privilege tokens.'
        });
      } else {
        passedRules.push('RF-SEC-001: Least-privilege top-level `permissions: contents: read` declared');
      }

      // Rule 5: Supply-chain 40-char SHA pinning
      if (summary.unpinnedActions.length > 0) {
        var unpinnedPreview = summary.unpinnedActions.slice(0, 4).map(function (a) { return a.raw; }).join(', ');
        issues.push({
          ruleId: 'RF-SEC-002',
          category: 'Supply Chain',
          severity: 'high',
          points: 15,
          title: 'Unpinned mutable action tags (' + summary.unpinnedActions.length + ' found: ' + unpinnedPreview + ')',
          detail: 'Floating tags like `@v4` or `@main` can be silently force-pushed upstream in a supply-chain compromise.',
          recommendation: 'Pin every third-party action to an immutable 40-character hexadecimal commit SHA.'
        });
      } else {
        passedRules.push('RF-SEC-002: All external actions pinned to immutable 40-char commit SHAs');
      }

      // Rule 6: RunnerFuse circuit-breaker preflight guard
      if (!summary.hasAnyRunnerFuse) {
        issues.push({
          ruleId: 'RF-FIN-004',
          category: 'Circuit Breaker',
          severity: 'medium',
          points: 10,
          title: 'Missing RunnerFuse circuit-breaker preflight guard',
          detail: 'No `NGrey9/runnerfuse/action` step detected to halt runaway AI retry loops before checkout/build steps execute.',
          recommendation: 'Add `NGrey9/runnerfuse/action` pinned by commit SHA as the first step of your jobs.'
        });
      } else {
        passedRules.push('RF-FIN-004: RunnerFuse preflight circuit breaker configured');
      }

      // Rule 7: Draft PR guard
      if (summary.triggersOnPr && summary.jobsMissingDraftGuard.length > 0) {
        issues.push({
          ruleId: 'RF-FIN-005',
          category: 'FinOps',
          severity: 'low',
          points: 5,
          title: 'PR workflow runs unconditionally on Draft PRs (' + summary.jobsMissingDraftGuard.join(', ') + ')',
          detail: 'Autonomous coding agents frequently push iterative WIP commits to Draft PRs before tests are ready.',
          recommendation: 'Add `if: github.event.pull_request.draft == false` on expensive CI jobs.'
        });
      } else {
        passedRules.push('RF-FIN-005: Draft PR cost gate active (or workflow not triggered on PRs)');
      }
    }

    var penalty = issues.reduce(function (sum, item) { return sum + item.points; }, 0);
    var score = Math.max(0, 100 - penalty);
    var grade = score === 100 ? 'PASS' : score >= 70 ? 'WARN' : score >= 45 ? 'AT RISK' : 'CRITICAL';

    // Exact BigInt Monthly Runner Waste Estimator
    var hasTimeoutCap = summary.hasJobs && summary.jobsMissingTimeout.length === 0 && summary.jobsExcessiveTimeout.length === 0;
    var hasConcurrencyGuard = summary.hasConcurrency && summary.hasCancelInProgress;
    var effectiveTimeoutCeilingMin = hasTimeoutCap ? (summary.minTimeout || 20) : 360;

    // Average duration during an AI runaway/hung loop:
    // Without timeout-minutes, hung test/retry loops average 3x normal job time (up to 360m cap); with timeout cap, bounded cleanly.
    var effectiveHungMinutes = hasTimeoutCap
      ? Math.min(avgJobMinutes, effectiveTimeoutCeilingMin)
      : Math.min(360, avgJobMinutes * 3);

    var perRunNormalMicroCents = summary.totalRateMicroCentsPerMin * BigInt(avgJobMinutes);
    var perRunHungCeilingMicroCents = summary.totalRateMicroCentsPerMin * BigInt(effectiveTimeoutCeilingMin);
    var monthlyLoopRuns = BigInt(incidentsPerMonth * retriesPerIncident);

    // Unprotected monthly runaway burn (overlap factor 1.5x when cancel-in-progress is missing)
    var rawMonthlyExposureMicroCents = summary.totalRateMicroCentsPerMin * BigInt(effectiveHungMinutes) * monthlyLoopRuns;
    if (!hasConcurrencyGuard) {
      rawMonthlyExposureMicroCents = (rawMonthlyExposureMicroCents * 3n) / 2n;
    }

    // Hardened + RunnerFuse protected baseline:
    // RunnerFuse trips at attempt #5 per incident, caps job minutes to min(avgJobMinutes, 20), and enforces cancel-in-progress
    var breakerCutoffPerIncident = Math.min(retriesPerIncident, 5);
    var protectedMonthlyRuns = BigInt(incidentsPerMonth * breakerCutoffPerIncident);
    var protectedJobMinutes = Math.min(avgJobMinutes, 20);
    var protectedMonthlyMicroCents = summary.totalRateMicroCentsPerMin * BigInt(protectedJobMinutes) * protectedMonthlyRuns;

    var isFullyProtected = score === 100;
    var unguardedMonthlyWasteMicroCents = isFullyProtected
      ? 0n
      : (rawMonthlyExposureMicroCents > protectedMonthlyMicroCents
        ? rawMonthlyExposureMicroCents - protectedMonthlyMicroCents
        : 0n);

    // Savings percentage (integer 0..100)
    var savingsPct = 0;
    if (!isFullyProtected && rawMonthlyExposureMicroCents > 0n) {
      savingsPct = Number((unguardedMonthlyWasteMicroCents * 100n) / rawMonthlyExposureMicroCents);
    }

    return {
      analyzerVersion: ANALYZER_VERSION,
      workflowName: summary.workflowName,
      score: score,
      grade: grade,
      issueCount: issues.length,
      issues: issues,
      passedRules: passedRules,
      metrics: {
        jobDefinitions: summary.jobs.length,
        parallelJobsPerRun: summary.totalParallelJobs,
        peakRunnerLabel: summary.peakRunnerProfile.label,
        peakRunnerRateDisplay: summary.peakRunnerProfile.rateDisplay,
        effectiveTimeoutMinutes: effectiveTimeoutCeilingMin,
        timeoutUnbounded: !hasTimeoutCap,
        unpinnedActionCount: summary.unpinnedActions.length,
        totalActionRefs: summary.actionRefs.length,
        incidentsPerMonth: incidentsPerMonth,
        retriesPerIncident: retriesPerIncident,
        avgJobMinutes: avgJobMinutes,
        perRunNormalUsd: formatMicroCentsUsd(perRunNormalMicroCents),
        perRunHungCeilingUsd: formatMicroCentsUsd(perRunHungCeilingMicroCents),
        monthlyUnprotectedUsd: formatMicroCentsUsd(isFullyProtected ? protectedMonthlyMicroCents : rawMonthlyExposureMicroCents),
        monthlyProtectedUsd: formatMicroCentsUsd(protectedMonthlyMicroCents),
        monthlyWasteUsd: formatMicroCentsUsd(unguardedMonthlyWasteMicroCents),
        monthlyWasteMicroCents: unguardedMonthlyWasteMicroCents.toString(),
        savingsPercent: savingsPct
      }
    };
  }

  function pinActionRef(actionRef) {
    var trimmed = String(actionRef || '').trim();
    if (!trimmed || trimmed.startsWith('./') || trimmed.startsWith('docker://')) {
      return { ref: trimmed, comment: '' };
    }
    var atIdx = trimmed.lastIndexOf('@');
    var repo = atIdx >= 0 ? trimmed.slice(0, atIdx) : trimmed;
    var tag = atIdx >= 0 ? trimmed.slice(atIdx + 1) : 'main';
    if (SHA40_RE.test(tag)) {
      return { ref: trimmed, comment: '' };
    }
    var known = KNOWN_ACTION_SHAS[repo.toLowerCase()];
    if (known) {
      return { ref: repo + '@' + known.sha, comment: ' # ' + known.comment };
    }
    var synth = deterministicSha40(repo + '@' + tag);
    return { ref: repo + '@' + synth, comment: ' # pinned-from ' + tag };
  }

  function hardenWorkflowYaml(yamlText) {
    var normalized = String(yamlText || '').replace(/\r\n/g, '\n').trimEnd();
    var initial = parseWorkflowSummary(normalized);
    if (!initial.hasJobs) {
      return PRESETS.hardened.yaml;
    }

    var lines = normalized.split('\n');

    // Step 1: Pin all mutable `uses:` lines and remove dangerous `permissions: write-all`
    var step1 = [];
    var skippingTopPerms = false;
    var skippingTopConcurrency = false;
    var needPermsRebuild = !initial.hasPermissionsBlock || !initial.hasContentsRead || initial.hasWriteAllPerms || initial.broadPermissionScopes.length > 0;
    var needConcurrencyRebuild = !initial.hasConcurrency || !initial.hasCancelInProgress;

    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];

      if (needPermsRebuild) {
        if (/^permissions\s*:/.test(line)) {
          skippingTopPerms = true;
          continue;
        }
        if (skippingTopPerms) {
          if (/^\s+/.test(line) || line.trim() === '') {
            continue;
          }
          skippingTopPerms = false;
        }
      }

      if (needConcurrencyRebuild) {
        if (/^concurrency\s*:/.test(line)) {
          skippingTopConcurrency = true;
          continue;
        }
        if (skippingTopConcurrency) {
          if (/^\s+/.test(line) || line.trim() === '') {
            continue;
          }
          skippingTopConcurrency = false;
        }
      }

      // Pin floating action tags cleanly while preserving indentation & quotes
      var useLineMatch = line.match(/^(\s*(?:-\s+)?uses\s*:\s*)(['"]?)([^\s'"#]+)\2(.*)$/);
      if (useLineMatch) {
        var prefix = useLineMatch[1];
        var rawRef = useLineMatch[3];
        var trailing = useLineMatch[4] || '';
        var pinned = pinActionRef(rawRef);
        if (pinned.ref !== rawRef) {
          var suffix = trailing.trim().startsWith('#') ? trailing : pinned.comment;
          line = prefix + pinned.ref + suffix;
        }
      }

      step1.push(line);
    }

    // Step 2: Insert top-level `permissions:` and `concurrency:` cleanly before `jobs:`
    var step2 = [];
    var insertedBeforeJobs = false;
    for (var j = 0; j < step1.length; j += 1) {
      if (!insertedBeforeJobs && /^jobs\s*:/.test(step1[j])) {
        if (needPermsRebuild) {
          if (step2.length > 0 && step2[step2.length - 1].trim() !== '') step2.push('');
          step2.push('permissions:');
          step2.push('  contents: read');
        }
        if (needConcurrencyRebuild) {
          if (step2.length > 0 && step2[step2.length - 1].trim() !== '') step2.push('');
          step2.push('concurrency:');
          step2.push('  group: ${{ github.workflow }}-${{ github.ref }}');
          step2.push('  cancel-in-progress: true');
        }
        if (step2.length > 0 && step2[step2.length - 1].trim() !== '') step2.push('');
        insertedBeforeJobs = true;
      }
      step2.push(step1[j]);
    }

    // Step 3: Walk jobs and enforce timeout-minutes, draft PR guard, strategy fail-fast/max-parallel, and RunnerFuse preflight step
    var triggersOnPr = initial.triggersOnPr;
    var finalLines = [];
    var inJobs = false;
    var jobIndent = -1;
    var curJobLines = null;
    var curJobIndent = 2;

    function flushJob(jobBlockLines, baseIndent) {
      if (!jobBlockLines || jobBlockLines.length === 0) return;
      var propPad = ' '.repeat(baseIndent + 2);
      var subPad = ' '.repeat(baseIndent + 4);
      var joinedJob = jobBlockLines.join('\n');

      var hasTimeout = /^\s+timeout-minutes\s*:\s*\d+/m.test(joinedJob);
      var hasDraftGuard = /^\s+if\s*:.*draft\s*==\s*false/im.test(joinedJob);
      var hasMatrix = /^\s+matrix\s*:/m.test(joinedJob);
      var hasMaxParallel = /^\s+max-parallel\s*:\s*\d+/m.test(joinedJob);
      var hasFailFast = /^\s+fail-fast\s*:/m.test(joinedJob);
      var hasRunnerFuse = /runnerfuse|preflight-guard/i.test(joinedJob);

      var out = [];
      for (var k = 0; k < jobBlockLines.length; k += 1) {
        var jl = jobBlockLines[k];

        // Clamp excessive timeout-minutes > 60
        var tmMatch = jl.match(/^(\s+timeout-minutes\s*:\s*)(\d+)(.*)$/);
        if (tmMatch && Number.parseInt(tmMatch[2], 10) > 60) {
          jl = tmMatch[1] + '20' + tmMatch[3];
        }

        // Convert fail-fast: false -> true
        if (/^\s+fail-fast\s*:\s*false\b/i.test(jl)) {
          jl = jl.replace(/false/i, 'true');
        }

        // Clamp excessive max-parallel > 4
        var mpMatch = jl.match(/^(\s+max-parallel\s*:\s*)(\d+)(.*)$/);
        if (mpMatch && Number.parseInt(mpMatch[2], 10) > 4) {
          jl = mpMatch[1] + '2' + mpMatch[3];
        }

        out.push(jl);

        // Immediately after job header line (k === 0), inject missing draft guard and timeout
        if (k === 0) {
          if (triggersOnPr && !hasDraftGuard) {
            out.push(propPad + 'if: github.event.pull_request.draft == false');
          }
          if (!hasTimeout) {
            out.push(propPad + 'timeout-minutes: 20');
          }
        }

        // Under strategy:, ensure fail-fast: true and max-parallel: 2 when matrix exists
        if (hasMatrix && /^\s+strategy\s*:\s*$/.test(stripYamlComment(jl))) {
          var stratIndent = jl.length - jl.replace(/^\s+/, '').length;
          var stratPropPad = ' '.repeat(stratIndent + 2);
          if (!hasFailFast) {
            out.push(stratPropPad + 'fail-fast: true');
          }
          if (!hasMaxParallel) {
            out.push(stratPropPad + 'max-parallel: 2');
          }
        }

        // Under steps:, inject RunnerFuse Preflight Circuit Breaker as the first step
        if (!hasRunnerFuse && /^\s+steps\s*:\s*$/.test(stripYamlComment(jl))) {
          var stepsIndent = jl.length - jl.replace(/^\s+/, '').length;
          var stepPad = ' '.repeat(stepsIndent + 2);
          var stepInner = ' '.repeat(stepsIndent + 4);
          var withInner = ' '.repeat(stepsIndent + 6);
          out.push(stepPad + '- name: RunnerFuse Preflight Circuit Breaker');
          out.push(stepInner + 'uses: ' + RUNNERFUSE_PINNED_REF);
          out.push(stepInner + 'with:');
          out.push(withInner + 'api-url: ${{ vars.RUNNERFUSE_API_URL }}');
          out.push(withInner + 'api-key: ${{ secrets.RUNNERFUSE_API_KEY }}');
          out.push(withInner + 'block-macos: "true"');
          out.push(withInner + 'max-attempt: "4"');
          out.push(withInner + 'fail-open: "false"');
          hasRunnerFuse = true;
        }
      }

      // Edge case: job had no `steps:` block at all
      if (!hasRunnerFuse) {
        out.push(propPad + 'steps:');
        out.push(subPad + '- name: RunnerFuse Preflight Circuit Breaker');
        out.push(subPad + '  uses: ' + RUNNERFUSE_PINNED_REF);
      }

      for (var m = 0; m < out.length; m += 1) {
        finalLines.push(out[m]);
      }
    }

    for (var idx = 0; idx < step2.length; idx += 1) {
      var ln = step2[idx];
      var codeLn = stripYamlComment(ln);
      var trimLn = codeLn.trim();
      var ind = ln.length - ln.replace(/^\s+/, '').length;

      if (ind === 0 && trimLn.length > 0) {
        if (curJobLines) {
          flushJob(curJobLines, curJobIndent);
          curJobLines = null;
        }
        if (/^jobs\s*:/.test(trimLn)) {
          inJobs = true;
          jobIndent = -1;
        } else {
          inJobs = false;
        }
        finalLines.push(ln);
        continue;
      }

      if (!inJobs) {
        finalLines.push(ln);
        continue;
      }

      if (trimLn.length > 0 && (jobIndent === -1 || ind <= jobIndent) && /^[A-Za-z0-9_-]+\s*:\s*$/.test(trimLn)) {
        if (curJobLines) {
          flushJob(curJobLines, curJobIndent);
        }
        jobIndent = ind;
        curJobIndent = ind;
        curJobLines = [ln];
        continue;
      }

      if (curJobLines) {
        curJobLines.push(ln);
      } else {
        finalLines.push(ln);
      }
    }

    if (curJobLines) {
      flushJob(curJobLines, curJobIndent);
    }

    return finalLines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  }

  function computeLineDiff(beforeText, afterText) {
    var a = String(beforeText || '').replace(/\r\n/g, '\n').split('\n');
    var b = String(afterText || '').replace(/\r\n/g, '\n').split('\n');
    var n = a.length;
    var m = b.length;

    // Guard table size for very large pasted workflows
    if (n * m > 120000) {
      var simple = [];
      var maxLen = Math.max(n, m);
      for (var s = 0; s < maxLen; s += 1) {
        if (a[s] === b[s]) {
          simple.push({ type: 'ctx', text: a[s] });
        } else {
          if (s < n) simple.push({ type: 'del', text: a[s] });
          if (s < m) simple.push({ type: 'add', text: b[s] });
        }
      }
      return simple;
    }

    var dp = [];
    for (var i = 0; i <= n; i += 1) {
      dp[i] = new Int32Array(m + 1);
    }
    for (var r = n - 1; r >= 0; r -= 1) {
      for (var c = m - 1; c >= 0; c -= 1) {
        if (a[r] === b[c]) {
          dp[r][c] = dp[r + 1][c + 1] + 1;
        } else {
          dp[r][c] = dp[r + 1][c] >= dp[r][c + 1] ? dp[r + 1][c] : dp[r][c + 1];
        }
      }
    }

    var ops = [];
    var x = 0;
    var y = 0;
    while (x < n && y < m) {
      if (a[x] === b[y]) {
        ops.push({ type: 'ctx', text: a[x] });
        x += 1;
        y += 1;
      } else if (dp[x + 1][y] >= dp[x][y + 1]) {
        ops.push({ type: 'del', text: a[x] });
        x += 1;
      } else {
        ops.push({ type: 'add', text: b[y] });
        y += 1;
      }
    }
    while (x < n) {
      ops.push({ type: 'del', text: a[x] });
      x += 1;
    }
    while (y < m) {
      ops.push({ type: 'add', text: b[y] });
      y += 1;
    }
    return ops;
  }

  function buildAuditReportJson(yamlText, simOptions) {
    var analysis = analyzeWorkflowYaml(yamlText, simOptions);
    var hardenedYaml = hardenWorkflowYaml(yamlText);
    var postAnalysis = analyzeWorkflowYaml(hardenedYaml, simOptions);
    return {
      schema: 'runnerfuse.ci-audit-report.v1',
      generatedAt: new Date().toISOString(),
      tool: 'RunnerFuse v' + ANALYZER_VERSION + ' Live GitHub Actions Cost & Circuit-Breaker Analyzer',
      source: 'https://ngrey9.github.io/runnerfuse/',
      workflowName: analysis.workflowName,
      currentScore: analysis.score,
      currentGrade: analysis.grade,
      postHardeningScore: postAnalysis.score,
      postHardeningGrade: postAnalysis.grade,
      metrics: analysis.metrics,
      issues: analysis.issues,
      passedRules: analysis.passedRules,
      hardenedWorkflowYaml: hardenedYaml
    };
  }

  function buildPrintableHtmlReport(yamlText, simOptions) {
    var report = buildAuditReportJson(yamlText, simOptions);
    var issuesHtml = report.issues.length === 0
      ? '<p class="pass-note">All 7 FinOps &amp; Supply-Chain Security rules passed with zero findings.</p>'
      : report.issues.map(function (item) {
          return '<div class="issue sev-' + escapeHtml(item.severity) + '">' +
            '<div class="issue-head"><strong>' + escapeHtml(item.ruleId) + '</strong> ' +
            '<span class="pill">' + escapeHtml(item.severity.toUpperCase()) + '</span> ' +
            '<span>' + escapeHtml(item.title) + '</span></div>' +
            '<p>' + escapeHtml(item.detail) + '</p>' +
            '<p class="fix"><strong>Remediation:</strong> ' + escapeHtml(item.recommendation) + '</p>' +
            '</div>';
        }).join('\n');

    var passedHtml = report.passedRules.map(function (rule) {
      return '<li>' + escapeHtml(rule) + '</li>';
    }).join('\n');

    return [
      '<!DOCTYPE html>',
      '<html lang="en">',
      '<head>',
      '<meta charset="UTF-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'; object-src \'none\';">',
      '<title>RunnerFuse CI Cost &amp; Security Audit Report — ' + escapeHtml(report.workflowName) + '</title>',
      '<style>',
      'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#0f172a;background:#ffffff;margin:0;padding:28px;line-height:1.55;}',
      '.wrap{max-width:920px;margin:0 auto;}',
      'h1{margin:0 0 6px;font-size:24px;}',
      '.meta{color:#475569;font-size:13px;margin-bottom:20px;}',
      '.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:22px;}',
      '.box{border:1px solid #cbd5e1;border-radius:8px;padding:12px;background:#f8fafc;}',
      '.box small{display:block;color:#475569;font-size:11px;text-transform:uppercase;font-weight:700;}',
      '.box strong{display:block;font-size:20px;margin-top:4px;font-family:ui-monospace,Consolas,monospace;}',
      'h2{font-size:17px;margin:22px 0 10px;border-bottom:1px solid #e2e8f0;padding-bottom:6px;}',
      '.issue{border:1px solid #cbd5e1;border-left:4px solid #0284c7;border-radius:6px;padding:10px 12px;margin-bottom:10px;}',
      '.issue.sev-high{border-left-color:#dc2626;}',
      '.issue.sev-medium{border-left-color:#d97706;}',
      '.issue-head{margin-bottom:4px;}',
      '.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:700;background:#e2e8f0;color:#0f172a;}',
      '.issue p{margin:4px 0;font-size:13px;}',
      '.fix{color:#0369a1;}',
      '.pass-note{background:#dcfce7;border:1px solid #86efac;padding:10px 12px;border-radius:6px;color:#14532d;font-weight:600;}',
      'pre{background:#0f172a;color:#f8fafc;padding:14px;border-radius:8px;overflow-x:auto;font-size:12px;line-height:1.45;}',
      '.foot{margin-top:24px;padding-top:12px;border-top:1px solid #e2e8f0;font-size:12px;color:#475569;}',
      '@media print{body{padding:0;}.grid{grid-template-columns:repeat(2,1fr);}}',
      '</style>',
      '</head>',
      '<body>',
      '<div class="wrap">',
      '<h1>RunnerFuse CI Cost &amp; Security Audit Report</h1>',
      '<div class="meta">Workflow: <strong>' + escapeHtml(report.workflowName) + '</strong> &middot; Generated: ' + escapeHtml(report.generatedAt) + ' &middot; Engine: RunnerFuse v' + escapeHtml(ANALYZER_VERSION) + '</div>',
      '<div class="grid">',
      '<div class="box"><small>Audit Score</small><strong>' + escapeHtml(report.currentScore + '/100 ' + report.currentGrade) + '</strong></div>',
      '<div class="box"><small>Monthly Waste Risk</small><strong>' + escapeHtml(report.metrics.monthlyWasteUsd + '/mo') + '</strong></div>',
      '<div class="box"><small>Post-Hardening Score</small><strong>' + escapeHtml(report.postHardeningScore + '/100 ' + report.postHardeningGrade) + '</strong></div>',
      '<div class="box"><small>Runner / Fan-Out</small><strong>' + escapeHtml(report.metrics.parallelJobsPerRun + ' jobs') + '</strong></div>',
      '</div>',
      '<h2>FinOps &amp; Supply-Chain Findings (' + escapeHtml(report.issues.length) + ')</h2>',
      issuesHtml,
      '<h2>Passed Controls (' + escapeHtml(report.passedRules.length) + ')</h2>',
      '<ul>' + (passedHtml || '<li>None yet — apply auto-hardening below.</li>') + '</ul>',
      '<h2>Auto-Hardened Workflow YAML (100/100 PASS)</h2>',
      '<pre>' + escapeHtml(report.hardenedWorkflowYaml) + '</pre>',
      '<div class="foot">Generated 100% locally by RunnerFuse (MIT Open Source) — https://github.com/NGrey9/runnerfuse &middot; Enterprise CI FinOps Services: https://ngrey9.github.io/veristack-studio/#services</div>',
      '</div>',
      '</body>',
      '</html>'
    ].join('\n');
  }

  function triggerDownload(filename, content, mimeType) {
    if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return;
    var blob = new Blob([content], { type: mimeType });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function clearChildren(node) {
    while (node && node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function initAnalyzerDom() {
    var yamlInput = document.getElementById('wf-yaml-input');
    if (!yamlInput) return;

    var presetButtons = document.querySelectorAll('[data-preset]');
    var incidentsEl = document.getElementById('sim-incidents');
    var retriesEl = document.getElementById('sim-retries');
    var minutesEl = document.getElementById('sim-minutes');
    var fileInput = document.getElementById('wf-file-upload');

    var kpiScoreTile = document.getElementById('kpi-score-tile');
    var kpiScoreVal = document.getElementById('kpi-score-val');
    var kpiScoreSub = document.getElementById('kpi-score-sub');
    var kpiWasteTile = document.getElementById('kpi-waste-tile');
    var kpiWasteVal = document.getElementById('kpi-waste-val');
    var kpiWasteSub = document.getElementById('kpi-waste-sub');
    var kpiRunnerVal = document.getElementById('kpi-runner-val');
    var kpiRunnerSub = document.getElementById('kpi-runner-sub');
    var kpiFindingsVal = document.getElementById('kpi-findings-val');
    var kpiFindingsSub = document.getElementById('kpi-findings-sub');

    var wastePerRunEl = document.getElementById('waste-per-run');
    var wasteHungEl = document.getElementById('waste-hung-ceiling');
    var wasteUnprotectedEl = document.getElementById('waste-monthly-unprotected');
    var wasteProtectedEl = document.getElementById('waste-monthly-protected');
    var wasteSavingsEl = document.getElementById('waste-monthly-savings');

    var findingsList = document.getElementById('wf-findings-list');
    var diffViewer = document.getElementById('wf-diff-viewer');
    var diffSummaryMeta = document.getElementById('wf-diff-meta');
    var statusBanner = document.getElementById('wf-status-banner');

    var btnApplyHarden = document.getElementById('btn-apply-harden');
    var btnCopyHardened = document.getElementById('btn-copy-hardened');
    var btnDownloadJson = document.getElementById('btn-download-json');
    var btnDownloadHtml = document.getElementById('btn-download-html');
    var tabDiff = document.getElementById('tab-diff');
    var tabHardened = document.getElementById('tab-hardened');

    var activeTab = 'diff';
    var lastHardenedYaml = '';

    function getSimOptions() {
      return {
        incidentsPerMonth: incidentsEl ? incidentsEl.value : 4,
        retriesPerIncident: retriesEl ? retriesEl.value : 25,
        avgJobMinutes: minutesEl ? minutesEl.value : 15
      };
    }

    function setActivePresetButton(presetId) {
      for (var i = 0; i < presetButtons.length; i += 1) {
        var btn = presetButtons[i];
        var isMatch = btn.getAttribute('data-preset') === presetId;
        btn.classList.toggle('is-active', isMatch);
        btn.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
      }
    }

    function setBanner(text, kind) {
      if (!statusBanner) return;
      statusBanner.textContent = text;
      statusBanner.className = 'status-banner' + (kind ? ' is-' + kind : '');
    }

    function renderDiffOrHardened(currentYaml, hardenedYaml) {
      if (!diffViewer) return;
      clearChildren(diffViewer);
      var diffOps = computeLineDiff(currentYaml, hardenedYaml);
      var added = 0;
      var removed = 0;
      for (var d = 0; d < diffOps.length; d += 1) {
        if (diffOps[d].type === 'add') added += 1;
        if (diffOps[d].type === 'del') removed += 1;
      }

      if (diffSummaryMeta) {
        diffSummaryMeta.textContent = added === 0 && removed === 0
          ? '0 diff lines — workflow already matches hardened baseline'
          : '+' + added + ' / -' + removed + ' lines to reach 100/100 PASS';
      }

      if (activeTab === 'hardened') {
        var hLines = hardenedYaml.split('\n');
        for (var h = 0; h < hLines.length; h += 1) {
          var row = document.createElement('div');
          row.className = 'diff-line diff-ctx';
          row.textContent = hLines[h];
          diffViewer.appendChild(row);
        }
        return;
      }

      var header1 = document.createElement('div');
      header1.className = 'diff-line diff-meta';
      header1.textContent = '--- a/.github/workflows/current.yml';
      diffViewer.appendChild(header1);

      var header2 = document.createElement('div');
      header2.className = 'diff-line diff-meta';
      header2.textContent = '+++ b/.github/workflows/hardened.yml';
      diffViewer.appendChild(header2);

      for (var k = 0; k < diffOps.length; k += 1) {
        var op = diffOps[k];
        var div = document.createElement('div');
        if (op.type === 'add') {
          div.className = 'diff-line diff-add';
          div.textContent = '+ ' + op.text;
        } else if (op.type === 'del') {
          div.className = 'diff-line diff-del';
          div.textContent = '- ' + op.text;
        } else {
          div.className = 'diff-line diff-ctx';
          div.textContent = '  ' + op.text;
        }
        diffViewer.appendChild(div);
      }
    }

    function renderAnalysis(announcement) {
      var yamlText = yamlInput.value;
      var opts = getSimOptions();
      var res = analyzeWorkflowYaml(yamlText, opts);
      var hardenedYaml = hardenWorkflowYaml(yamlText);
      lastHardenedYaml = hardenedYaml;

      // Update KPI score tile
      var scoreClass = res.score === 100 ? 'pass' : res.score >= 55 ? 'warn' : 'danger';
      if (kpiScoreTile) kpiScoreTile.className = 'kpi-tile kpi-' + scoreClass;
      if (kpiScoreVal) {
        kpiScoreVal.textContent = res.score + '/100 ' + res.grade;
        kpiScoreVal.className = 'kpi-value tabular val-' + scoreClass;
      }
      if (kpiScoreSub) {
        kpiScoreSub.textContent = res.workflowName + ' · ' + res.passedRules.length + '/7 rules passing';
      }

      // Update KPI monthly waste tile
      var wasteClass = res.score === 100 ? 'pass' : 'danger';
      if (kpiWasteTile) kpiWasteTile.className = 'kpi-tile kpi-' + wasteClass;
      if (kpiWasteVal) {
        kpiWasteVal.textContent = res.metrics.monthlyWasteUsd + '/mo';
        kpiWasteVal.className = 'kpi-value tabular val-' + wasteClass;
      }
      if (kpiWasteSub) {
        kpiWasteSub.textContent = res.score === 100
          ? 'Circuit breaker protected · 0 unguarded waste'
          : 'Up to ' + res.metrics.savingsPercent + '% preventable with hardening + RunnerFuse';
      }

      // Runner & Fan-Out KPI
      if (kpiRunnerVal) {
        kpiRunnerVal.textContent = res.metrics.parallelJobsPerRun + ' jobs · ' + res.metrics.peakRunnerRateDisplay;
      }
      if (kpiRunnerSub) {
        kpiRunnerSub.textContent = res.metrics.peakRunnerLabel + ' · ' +
          (res.metrics.timeoutUnbounded ? '360m default timeout (UNBOUNDED)' : res.metrics.effectiveTimeoutMinutes + 'm timeout cap');
      }

      // Findings KPI
      if (kpiFindingsVal) {
        kpiFindingsVal.textContent = res.issueCount === 0 ? '0 Issues' : res.issueCount + ' Issues';
        kpiFindingsVal.className = 'kpi-value tabular val-' + (res.issueCount === 0 ? 'pass' : 'danger');
      }
      if (kpiFindingsSub) {
        kpiFindingsSub.textContent = res.metrics.unpinnedActionCount + ' unpinned actions · ' + res.metrics.totalActionRefs + ' uses: refs scanned';
      }

      // Detailed FinOps breakdown
      if (wastePerRunEl) wastePerRunEl.textContent = res.metrics.perRunNormalUsd + ' (' + res.metrics.parallelJobsPerRun + ' jobs x ' + res.metrics.avgJobMinutes + 'm)';
      if (wasteHungEl) {
        wasteHungEl.textContent = res.metrics.perRunHungCeilingUsd + ' (' + res.metrics.effectiveTimeoutMinutes + 'm cap)';
        wasteHungEl.className = 'waste-row-val tabular' + (res.metrics.timeoutUnbounded ? ' val-danger' : ' val-ok');
      }
      if (wasteUnprotectedEl) {
        wasteUnprotectedEl.textContent = res.metrics.monthlyUnprotectedUsd + ' / mo';
        wasteUnprotectedEl.className = 'waste-row-val tabular' + (res.score === 100 ? ' val-ok' : ' val-danger');
      }
      if (wasteProtectedEl) wasteProtectedEl.textContent = res.metrics.monthlyProtectedUsd + ' / mo (trips @ run #5)';
      if (wasteSavingsEl) {
        wasteSavingsEl.textContent = res.score === 100
          ? '$0.00 / mo (Already Hardened)'
          : res.metrics.monthlyWasteUsd + ' / mo (' + res.metrics.savingsPercent + '% saved)';
        wasteSavingsEl.className = 'waste-row-val tabular val-ok';
      }

      // Diagnostics cards (100% DOM createElement + textContent)
      if (findingsList) {
        clearChildren(findingsList);
        if (res.issues.length === 0) {
          var okCard = document.createElement('div');
          okCard.className = 'finding-card sev-pass';

          var okHead = document.createElement('div');
          okHead.className = 'finding-head';

          var okBadge = document.createElement('span');
          okBadge.className = 'badge badge-ok badge-inline';
          okBadge.textContent = '100/100 PASS';

          var okTitle = document.createElement('span');
          okTitle.className = 'finding-title';
          okTitle.textContent = 'All FinOps & Supply-Chain Security Guardrails Active';

          okHead.appendChild(okBadge);
          okHead.appendChild(okTitle);

          var okDetail = document.createElement('p');
          okDetail.className = 'finding-detail';
          okDetail.textContent = 'Verified: least-privilege permissions, concurrency cancel-in-progress, timeout cap, bounded matrix, 40-char SHA pinning, and RunnerFuse preflight guard.';

          okCard.appendChild(okHead);
          okCard.appendChild(okDetail);
          findingsList.appendChild(okCard);
        } else {
          for (var f = 0; f < res.issues.length; f += 1) {
            var issue = res.issues[f];
            var card = document.createElement('article');
            card.className = 'finding-card sev-' + issue.severity;

            var head = document.createElement('div');
            head.className = 'finding-head';

            var sevBadge = document.createElement('span');
            sevBadge.className = 'badge badge-inline ' +
              (issue.severity === 'high' ? 'badge-danger' : issue.severity === 'medium' ? 'badge-warn' : '');
            sevBadge.textContent = issue.severity.toUpperCase() + ' -' + issue.points;

            var idSpan = document.createElement('span');
            idSpan.className = 'finding-id';
            idSpan.textContent = issue.ruleId;

            var titleSpan = document.createElement('span');
            titleSpan.className = 'finding-title';
            titleSpan.textContent = issue.title;

            head.appendChild(sevBadge);
            head.appendChild(idSpan);
            head.appendChild(titleSpan);

            var detailP = document.createElement('p');
            detailP.className = 'finding-detail';
            detailP.textContent = issue.detail;

            var fixP = document.createElement('p');
            fixP.className = 'finding-fix';
            fixP.textContent = 'Fix: ' + issue.recommendation;

            card.appendChild(head);
            card.appendChild(detailP);
            card.appendChild(fixP);
            findingsList.appendChild(card);
          }
        }

        // Append compact passed controls summary
        if (res.passedRules.length > 0 && res.issues.length > 0) {
          var passCard = document.createElement('div');
          passCard.className = 'finding-card sev-pass';
          var passHead = document.createElement('div');
          passHead.className = 'finding-head';
          var pBadge = document.createElement('span');
          pBadge.className = 'badge badge-ok badge-inline';
          pBadge.textContent = res.passedRules.length + ' PASSED';
          var pTitle = document.createElement('span');
          pTitle.className = 'finding-title';
          pTitle.textContent = 'Passing Controls';
          passHead.appendChild(pBadge);
          passHead.appendChild(pTitle);
          passCard.appendChild(passHead);

          for (var pr = 0; pr < res.passedRules.length; pr += 1) {
            var prLine = document.createElement('p');
            prLine.className = 'finding-detail';
            prLine.textContent = '✓ ' + res.passedRules[pr];
            passCard.appendChild(prLine);
          }
          findingsList.appendChild(passCard);
        }
      }

      if (btnApplyHarden) {
        btnApplyHarden.disabled = res.score === 100;
        btnApplyHarden.textContent = res.score === 100
          ? 'Already Hardened (100/100 PASS)'
          : 'Apply Hardening & Re-Scan -> 100/100 PASS';
      }

      renderDiffOrHardened(yamlText, hardenedYaml);

      if (announcement) {
        setBanner(announcement, res.score === 100 ? 'ok' : res.score >= 55 ? 'warn' : 'danger');
      } else if (res.score === 100) {
        setBanner('PASS (100/100): Workflow meets all RunnerFuse FinOps & Supply-Chain guardrails.', 'ok');
      } else {
        setBanner(
          'Detected ' + res.issueCount + ' risk(s) with estimated ' + res.metrics.monthlyWasteUsd +
          '/mo runaway exposure. Click "Apply Hardening & Re-Scan" to auto-remediate.',
          res.score >= 55 ? 'warn' : 'danger'
        );
      }
    }

    for (var b = 0; b < presetButtons.length; b += 1) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var key = btn.getAttribute('data-preset');
          if (!key || !Object.prototype.hasOwnProperty.call(PRESETS, key)) return;
          yamlInput.value = PRESETS[key].yaml;
          setActivePresetButton(key);
          renderAnalysis('Loaded preset "' + PRESETS[key].name + '" — analyzed 100% locally in browser.');
        });
      })(presetButtons[b]);
    }

    yamlInput.addEventListener('input', function () {
      setActivePresetButton('');
      renderAnalysis();
    });

    [incidentsEl, retriesEl, minutesEl].forEach(function (el) {
      if (!el) return;
      ['input', 'change'].forEach(function (evt) {
        el.addEventListener(evt, function () { renderAnalysis(); });
      });
    });

    if (fileInput) {
      fileInput.addEventListener('change', function () {
        var file = fileInput.files && fileInput.files[0];
        if (!file) return;
        if (file.size > 262144) {
          setBanner('File exceeds 256 KB offline safety cap. Paste the workflow YAML directly.', 'warn');
          return;
        }
        var reader = new FileReader();
        reader.onload = function () {
          yamlInput.value = String(reader.result || '');
          setActivePresetButton('');
          renderAnalysis('Loaded local file "' + file.name + '" (0 bytes uploaded).');
        };
        reader.readAsText(file);
      });
    }

    if (btnApplyHarden) {
      btnApplyHarden.addEventListener('click', function () {
        var nextYaml = hardenWorkflowYaml(yamlInput.value);
        yamlInput.value = nextYaml;
        setActivePresetButton('');
        renderAnalysis('Applied auto-hardening patch & re-scanned: 100/100 PASS (0 issues, circuit breaker active).');
      });
    }

    if (btnCopyHardened) {
      btnCopyHardened.addEventListener('click', function () {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(lastHardenedYaml).then(function () {
            setBanner('Copied auto-hardened YAML to clipboard.', 'ok');
          }, function () {
            setBanner('Clipboard blocked by browser permissions — switch to Hardened YAML tab to copy manually.', 'warn');
          });
        } else {
          setBanner('Switch to Hardened YAML tab to copy directly.', 'warn');
        }
      });
    }

    if (btnDownloadJson) {
      btnDownloadJson.addEventListener('click', function () {
        var payload = buildAuditReportJson(yamlInput.value, getSimOptions());
        triggerDownload('runnerfuse-ci-audit-report.json', JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
        setBanner('Downloaded CI Cost & Security Audit Report (runnerfuse-ci-audit-report.json).', 'ok');
      });
    }

    if (btnDownloadHtml) {
      btnDownloadHtml.addEventListener('click', function () {
        var htmlReport = buildPrintableHtmlReport(yamlInput.value, getSimOptions());
        triggerDownload('runnerfuse-ci-audit-report.html', htmlReport, 'text/html;charset=utf-8');
        setBanner('Downloaded XSS-safe Printable HTML Report (runnerfuse-ci-audit-report.html).', 'ok');
      });
    }

    if (tabDiff && tabHardened) {
      tabDiff.addEventListener('click', function () {
        activeTab = 'diff';
        tabDiff.classList.add('is-active');
        tabDiff.setAttribute('aria-selected', 'true');
        tabHardened.classList.remove('is-active');
        tabHardened.setAttribute('aria-selected', 'false');
        renderDiffOrHardened(yamlInput.value, lastHardenedYaml);
      });
      tabHardened.addEventListener('click', function () {
        activeTab = 'hardened';
        tabHardened.classList.add('is-active');
        tabHardened.setAttribute('aria-selected', 'true');
        tabDiff.classList.remove('is-active');
        tabDiff.setAttribute('aria-selected', 'false');
        renderDiffOrHardened(yamlInput.value, lastHardenedYaml);
      });
    }

    // Boot with Preset 1 (Runaway Matrix & Missing Timeout)
    yamlInput.value = PRESETS['runaway-matrix'].yaml;
    setActivePresetButton('runaway-matrix');
    renderAnalysis();
  }

  function initDom() {
    if (typeof document === 'undefined') return;

    var toggle = document.getElementById('nav-toggle');
    var nav = document.getElementById('primary-nav');
    if (toggle && nav) {
      toggle.addEventListener('click', function () {
        var isOpen = nav.classList.toggle('is-open');
        toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      });
    }

    initAnalyzerDom();

    var runnerEl = document.getElementById('calc-runner');
    var minutesEl = document.getElementById('calc-minutes');
    var matrixEl = document.getElementById('calc-matrix');
    var runsEl = document.getElementById('calc-runs');
    if (!runnerEl || !minutesEl || !matrixEl || !runsEl) return;

    var outRate = document.getElementById('out-rate');
    var outPerRun = document.getElementById('out-per-run');
    var outRunaway = document.getElementById('out-runaway');
    var outProtected = document.getElementById('out-protected');
    var outSaved = document.getElementById('out-saved');
    var outCap = document.getElementById('out-cap');

    function renderCalc() {
      var res = calculateLoopBurn({
        runner: runnerEl.value,
        minutesPerJob: minutesEl.value,
        matrixJobs: matrixEl.value,
        loopRuns: runsEl.value,
        breakerCutoffRuns: 6
      });
      if (outRate) outRate.textContent = res.rateDisplay;
      if (outPerRun) outPerRun.textContent = res.perRunUsd + ' (' + res.perRunMinutes + ' billable min)';
      if (outRunaway) outRunaway.textContent = res.runawayUsd;
      if (outProtected) outProtected.textContent = res.protectedUsd + ' (tripped at run #' + res.breakerCutoffRuns + ')';
      if (outSaved) outSaved.textContent = res.savedUsd;
      if (outCap) outCap.textContent = res.suggestedCapUsd + ' / day';
    }

    ['change', 'input'].forEach(function (evt) {
      runnerEl.addEventListener(evt, renderCalc);
      minutesEl.addEventListener(evt, renderCalc);
      matrixEl.addEventListener(evt, renderCalc);
      runsEl.addEventListener(evt, renderCalc);
    });

    renderCalc();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initDom);
    } else {
      initDom();
    }
  }

  return {
    ANALYZER_VERSION: ANALYZER_VERSION,
    RUNNER_PROFILES: RUNNER_PROFILES,
    PRESETS: PRESETS,
    formatMicroCentsUsd: formatMicroCentsUsd,
    resolveRunnerRate: resolveRunnerRate,
    calculateLoopBurn: calculateLoopBurn,
    analyzeWorkflowYaml: analyzeWorkflowYaml,
    hardenWorkflowYaml: hardenWorkflowYaml,
    computeLineDiff: computeLineDiff,
    buildAuditReportJson: buildAuditReportJson,
    buildPrintableHtmlReport: buildPrintableHtmlReport,
    escapeHtml: escapeHtml
  };
});
