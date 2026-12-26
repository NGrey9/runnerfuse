import { describe, expect, it } from 'vitest';
import {
  billableMinutesFromSeconds,
  billableMinutesFromTimestamps,
  calculateJobCost,
  divRoundHalfUp,
  formatCentsUsd,
  formatMicroCentsUsd,
  microCentsToCents,
  resolveRunnerPricing
} from '../src/core/pricing.js';

describe('GitHub Actions Exact BigInt Pricing Calculator', () => {
  it('rounds billable minutes UP strictly as ceil(seconds / 60)', () => {
    expect(billableMinutesFromSeconds(-10)).toBe(0n);
    expect(billableMinutesFromSeconds(0)).toBe(0n);
    expect(billableMinutesFromSeconds(0.1)).toBe(1n);
    expect(billableMinutesFromSeconds(1)).toBe(1n);
    expect(billableMinutesFromSeconds(59)).toBe(1n);
    expect(billableMinutesFromSeconds(60)).toBe(1n);
    expect(billableMinutesFromSeconds(60.01)).toBe(2n);
    expect(billableMinutesFromSeconds(61)).toBe(2n);
    expect(billableMinutesFromSeconds(120)).toBe(2n);
    expect(billableMinutesFromSeconds(121)).toBe(3n);
  });

  it('computes billable minutes from ISO timestamps accurately', () => {
    const res1 = billableMinutesFromTimestamps(
      '2026-12-26T00:00:00.000Z',
      '2026-12-26T00:01:00.000Z'
    );
    expect(res1.billableMinutes).toBe(1n);
    expect(res1.durationSeconds).toBe(60);

    const res2 = billableMinutesFromTimestamps(
      '2026-12-26T00:00:00.000Z',
      '2026-12-26T00:01:00.500Z'
    );
    expect(res2.billableMinutes).toBe(2n);

    const skipped = billableMinutesFromTimestamps(
      '2026-12-26T00:05:00.000Z',
      '2026-12-26T00:05:00.000Z'
    );
    expect(skipped.billableMinutes).toBe(0n);
  });

  it('performs exact BigInt half-up rounding without float drift', () => {
    expect(divRoundHalfUp(4n, 10n)).toBe(0n);
    expect(divRoundHalfUp(5n, 10n)).toBe(1n);
    expect(divRoundHalfUp(15n, 10n)).toBe(2n);
    expect(divRoundHalfUp(-5n, 10n)).toBe(-1n);

    expect(microCentsToCents(499_999n)).toBe(0n);
    expect(microCentsToCents(500_000n)).toBe(1n);
    expect(microCentsToCents(800_000n)).toBe(1n); // $0.008 -> 0.8c -> rounds half-up to 1c
    expect(microCentsToCents(1_500_000n)).toBe(2n);

    // Format exact large $35,000+ incident figures cleanly
    const incidentMicroCents = 3_512_345_600_000n; // $35,123.4560
    expect(formatMicroCentsUsd(incidentMicroCents, 2)).toBe('$35123.46');
    expect(formatMicroCentsUsd(incidentMicroCents, 4)).toBe('$35123.4560');
    expect(formatCentsUsd(3_512_346n)).toBe('$35123.46');
  });

  it('prices standard Linux (1x), Windows (2x), and macOS (10x) runners accurately', () => {
    const linux = calculateJobCost({ labels: ['ubuntu-latest'], durationSeconds: 61 });
    expect(linux.runner.os).toBe('linux');
    expect(linux.billableMinutes).toBe(2n);
    expect(linux.costMicroCents).toBe(1_600_000n); // 2 * $0.008 = $0.016
    expect(linux.costCentsRounded).toBe(2n); // 1.6c -> 2c half-up
    expect(linux.costUsdFormatted).toBe('$0.0160');

    const windows = calculateJobCost({ labels: ['windows-2022'], durationSeconds: 180 });
    expect(windows.runner.os).toBe('windows');
    expect(windows.billableMinutes).toBe(3n);
    expect(windows.costMicroCents).toBe(4_800_000n); // 3 * $0.016 = $0.048
    expect(windows.costCentsRounded).toBe(5n);
    expect(windows.costUsdFormatted).toBe('$0.0480');

    const macos = calculateJobCost({ labels: ['macos-14'], durationSeconds: 600 });
    expect(macos.runner.os).toBe('macos');
    expect(macos.billableMinutes).toBe(10n);
    expect(macos.costMicroCents).toBe(80_000_000n); // 10 * $0.08 = $0.80
    expect(macos.costCentsRounded).toBe(80n);
    expect(macos.costUsdFormatted).toBe('$0.8000');
  });

  it('prices Larger Runners (4-64 cores Linux/Windows x64 & ARM64, macOS Large/XLarge) and self-hosted', () => {
    const linux4 = resolveRunnerPricing(['ubuntu-latest-4-cores']);
    expect(linux4.tier).toBe('larger');
    expect(linux4.cores).toBe(4);
    expect(linux4.rateMicroCentsPerMin).toBe(1_600_000n); // $0.016/min

    const linux16Arm = resolveRunnerPricing(['ubuntu-24.04-arm64-16-cores']);
    expect(linux16Arm.arch).toBe('arm64');
    expect(linux16Arm.cores).toBe(16);
    expect(linux16Arm.rateMicroCentsPerMin).toBe(4_000_000n); // $0.040/min

    const linux64 = calculateJobCost({ labels: ['ubuntu-24.04-64-cores'], durationSeconds: 600 });
    expect(linux64.costMicroCents).toBe(256_000_000n); // 10 * $0.256 = $2.56
    expect(linux64.costUsdFormatted).toBe('$2.5600');

    const win64 = calculateJobCost({ labels: ['windows-2022-64-cores'], durationSeconds: 600 });
    expect(win64.costMicroCents).toBe(512_000_000n); // 10 * $0.512 = $5.12
    expect(win64.costUsdFormatted).toBe('$5.1200');

    const macLarge = resolveRunnerPricing(['macos-14-large']);
    expect(macLarge.rateMicroCentsPerMin).toBe(12_000_000n); // $0.120/min

    const macXl = resolveRunnerPricing(['macos-15-xlarge']);
    expect(macXl.rateMicroCentsPerMin).toBe(16_000_000n); // $0.160/min

    const selfHosted = calculateJobCost({ labels: ['self-hosted', 'linux', 'x64'], durationSeconds: 3600 });
    expect(selfHosted.billable).toBe(false);
    expect(selfHosted.costMicroCents).toBe(0n);
  });

  it('treats public repos as $0 on standard runners while still billing larger runners', () => {
    const publicStandard = calculateJobCost({
      labels: ['ubuntu-latest'],
      durationSeconds: 300,
      isPrivateRepo: false
    });
    expect(publicStandard.billable).toBe(false);
    expect(publicStandard.costMicroCents).toBe(0n);

    const publicLarger = calculateJobCost({
      labels: ['ubuntu-latest-16-cores'],
      durationSeconds: 300,
      isPrivateRepo: false
    });
    expect(publicLarger.billable).toBe(true);
    expect(publicLarger.costMicroCents).toBe(32_000_000n); // 5 * $0.064 = $0.32
  });
});
