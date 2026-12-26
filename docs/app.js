'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RunnerFuseCalc = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Exact GitHub Actions per-minute rates in micro-cents (1 USD = 100,000,000 micro-cents)
  // Mirrors src/core/pricing.ts with zero floating-point drift.
  var MICROCENTS_PER_USD = 100000000n;

  var RUNNER_PROFILES = {
    'linux-2': { label: 'Linux Standard (2-core, 1x)', rateMicroCents: 800000n, rateDisplay: '$0.008 / min' },
    'windows-2': { label: 'Windows Standard (2-core, 2x)', rateMicroCents: 1600000n, rateDisplay: '$0.016 / min' },
    'macos-std': { label: 'macOS Standard (10x)', rateMicroCents: 8000000n, rateDisplay: '$0.080 / min' },
    'linux-16': { label: 'Linux Larger x64 (16-core, 8x)', rateMicroCents: 6400000n, rateDisplay: '$0.064 / min' },
    'windows-32': { label: 'Windows Larger x64 (32-core, 32x)', rateMicroCents: 25600000n, rateDisplay: '$0.256 / min' },
    'macos-xl': { label: 'macOS XLarge Apple Silicon (20x)', rateMicroCents: 16000000n, rateDisplay: '$0.160 / min' }
  };

  function clampInt(val, min, max, fallback) {
    var num = Number.parseInt(String(val), 10);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
  }

  function formatMicroCentsUsd(microCents) {
    var abs = microCents < 0n ? -microCents : microCents;
    // Half-up rounding to 2 decimal places (cents = 1,000,000 micro-cents)
    var cents = (abs * 2n + 1000000n) / 2000000n;
    var whole = cents / 100n;
    var frac = cents % 100n;
    var wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    var fracStr = frac.toString().padStart(2, '0');
    return (microCents < 0n ? '-$' : '$') + wholeStr + '.' + fracStr;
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

    // Suggest a sensible daily cap: max($25, 2x protected burst rounded up to $5)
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

    function render() {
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
      runnerEl.addEventListener(evt, render);
      minutesEl.addEventListener(evt, render);
      matrixEl.addEventListener(evt, render);
      runsEl.addEventListener(evt, render);
    });

    render();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initDom);
    } else {
      initDom();
    }
  }

  return {
    RUNNER_PROFILES: RUNNER_PROFILES,
    formatMicroCentsUsd: formatMicroCentsUsd,
    calculateLoopBurn: calculateLoopBurn
  };
});
