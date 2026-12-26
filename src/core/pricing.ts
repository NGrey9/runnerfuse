import type { JobCostCalculation, RunnerOs, RunnerPricingSpec } from './types.js';

/**
 * Exact monetary scaling constants (100% BigInt — zero IEEE-754 float drift).
 * 1 cent = 1,000,000 micro-cents ($0.01 = 1_000_000n)
 * 1 USD  = 100,000,000 micro-cents ($1.00 = 100_000_000n)
 * Example: Linux standard $0.008/min = 0.8 cents/min = 800_000n micro-cents/min.
 */
export const MICROCENTS_PER_CENT = 1_000_000n;
export const MICROCENTS_PER_USD = 100_000_000n;

export const STANDARD_RATES_MICROCENTS: Readonly<Record<'linux' | 'windows' | 'macos', bigint>> = {
  linux: 800_000n,    // $0.008 / min (1x)
  windows: 1_600_000n, // $0.016 / min (2x)
  macos: 8_000_000n   // $0.080 / min (10x)
};

export const LARGER_LINUX_X64_RATES_MICROCENTS: Readonly<Record<number, bigint>> = {
  4: 1_600_000n,   // $0.016 / min
  8: 3_200_000n,   // $0.032 / min
  16: 6_400_000n,  // $0.064 / min
  32: 12_800_000n, // $0.128 / min
  64: 25_600_000n  // $0.256 / min
};

export const LARGER_LINUX_ARM64_RATES_MICROCENTS: Readonly<Record<number, bigint>> = {
  4: 1_000_000n,   // $0.010 / min
  8: 2_000_000n,   // $0.020 / min
  16: 4_000_000n,  // $0.040 / min
  32: 8_000_000n,  // $0.080 / min
  64: 16_000_000n  // $0.160 / min
};

export const LARGER_WINDOWS_X64_RATES_MICROCENTS: Readonly<Record<number, bigint>> = {
  4: 3_200_000n,   // $0.032 / min
  8: 6_400_000n,   // $0.064 / min
  16: 12_800_000n, // $0.128 / min
  32: 25_600_000n, // $0.256 / min
  64: 51_200_000n  // $0.512 / min
};

export const LARGER_WINDOWS_ARM64_RATES_MICROCENTS: Readonly<Record<number, bigint>> = {
  4: 2_200_000n,   // $0.022 / min
  8: 4_400_000n,   // $0.044 / min
  16: 8_800_000n,  // $0.088 / min
  32: 17_600_000n, // $0.176 / min
  64: 35_200_000n  // $0.352 / min
};

export const LARGER_MACOS_RATES_MICROCENTS = {
  large: 12_000_000n,  // $0.120 / min (12-core Intel macOS larger)
  xlarge: 16_000_000n  // $0.160 / min (Apple Silicon M1/M2 Max XL)
} as const;

/**
 * Exact BigInt half-up division: rounds >= 0.5 away from zero.
 */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new RangeError('denominator must be positive');
  }
  if (numerator === 0n) return 0n;
  if (numerator < 0n) {
    return -divRoundHalfUp(-numerator, denominator);
  }
  return (numerator * 2n + denominator) / (2n * denominator);
}

/**
 * Converts exact micro-cents to integer cents using BigInt half-up rounding.
 */
export function microCentsToCents(microCents: bigint): bigint {
  return divRoundHalfUp(microCents, MICROCENTS_PER_CENT);
}

/**
 * Converts integer cents to exact micro-cents.
 */
export function centsToMicroCents(cents: number | bigint): bigint {
  return BigInt(cents) * MICROCENTS_PER_CENT;
}

/**
 * Formats exact micro-cents as a USD string (e.g. "$12.3456" or "12.34") using pure BigInt math.
 */
export function formatMicroCentsUsd(microCents: bigint, decimals = 4, includeDollarSign = true): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 8) {
    throw new RangeError('decimals must be an integer between 0 and 8');
  }
  const negative = microCents < 0n;
  const abs = negative ? -microCents : microCents;
  const divisor = 10n ** BigInt(8 - decimals);
  const scaled = divRoundHalfUp(abs, divisor);
  const scaleFactor = 10n ** BigInt(decimals);
  const whole = scaled / scaleFactor;
  const frac = scaled % scaleFactor;
  const prefix = `${negative ? '-' : ''}${includeDollarSign ? '$' : ''}`;
  if (decimals === 0) {
    return `${prefix}${whole.toString()}`;
  }
  return `${prefix}${whole.toString()}.${frac.toString().padStart(decimals, '0')}`;
}

export function formatCentsUsd(cents: bigint | number, includeDollarSign = true): string {
  const value = BigInt(cents);
  return formatMicroCentsUsd(value * MICROCENTS_PER_CENT, 2, includeDollarSign);
}

/**
 * GitHub Actions bills every job rounded UP to the nearest whole minute: ceil(seconds / 60).
 * Jobs with 0 or negative duration (skipped / cancelled before start) bill 0 minutes.
 */
export function billableMinutesFromSeconds(durationSeconds: number): bigint {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return 0n;
  }
  // Convert to milliseconds with Math.ceil so fractional seconds like 0.2s or 60.1s round up cleanly.
  const durationMs = BigInt(Math.ceil(durationSeconds * 1000));
  if (durationMs <= 0n) return 0n;
  return (durationMs + 59_999n) / 60_000n;
}

/**
 * Computes billable minutes directly from ISO-8601 started_at and completed_at timestamps.
 */
export function billableMinutesFromTimestamps(
  startedAt: string | null | undefined,
  completedAt: string | null | undefined
): { durationSeconds: number; billableMinutes: bigint } {
  if (!startedAt || !completedAt) {
    return { durationSeconds: 0, billableMinutes: 0n };
  }
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(completedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return { durationSeconds: 0, billableMinutes: 0n };
  }
  const diffMs = BigInt(endMs - startMs);
  const billableMinutes = (diffMs + 59_999n) / 60_000n;
  const durationSeconds = Math.ceil((endMs - startMs) / 1000);
  return { durationSeconds, billableMinutes };
}

const VALID_LARGER_CORES = new Set([4, 8, 16, 32, 64]);

function extractCoreCount(normalized: string): number | null {
  const match =
    normalized.match(/(?:^|[-_\s])(4|8|16|32|64)[-_]?(?:cores?|vcpus?|cpu)(?:$|[-_\s])/i) ??
    normalized.match(/(?:ubuntu|linux|windows|win)[a-z0-9._-]*[-_](4|8|16|32|64)(?:$|[-_](?:x64|arm64|arm))/i);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return VALID_LARGER_CORES.has(parsed) ? parsed : null;
}

/**
 * Resolves exact GitHub Actions runner pricing from one or more workflow job labels.
 */
export function resolveRunnerPricing(labelsInput: string | readonly string[]): RunnerPricingSpec {
  const labels = Array.isArray(labelsInput) ? labelsInput : [labelsInput];
  const cleaned = labels
    .map((label) => String(label).trim())
    .filter((label) => label.length > 0);

  if (cleaned.length === 0) {
    return {
      label: 'ubuntu-latest',
      os: 'linux',
      arch: 'x64',
      cores: 2,
      tier: 'standard',
      multiplier: 1,
      rateMicroCentsPerMin: STANDARD_RATES_MICROCENTS.linux,
      matchedBy: 'fallback'
    };
  }

  const normalizedList = cleaned.map((label) => label.toLowerCase());
  const joined = normalizedList.join(' ');

  // 1. Self-hosted runners incur $0 GitHub Actions per-minute fees
  if (normalizedList.some((label) => label === 'self-hosted' || label.startsWith('self-hosted-'))) {
    return {
      label: cleaned[0] ?? 'self-hosted',
      os: 'self-hosted',
      arch: joined.includes('arm') ? 'arm64' : 'x64',
      cores: extractCoreCount(joined) ?? 2,
      tier: 'self-hosted',
      multiplier: 0,
      rateMicroCentsPerMin: 0n,
      matchedBy: 'exact'
    };
  }

  const isArm64 = /\barm64\b|-arm(?:64)?(?:$|[-_])/i.test(joined);
  const arch: 'x64' | 'arm64' = isArm64 ? 'arm64' : 'x64';
  const primaryLabel = cleaned[0] ?? 'ubuntu-latest';

  // 2. macOS detection (standard 10x, large 12-core Intel, xlarge Apple Silicon)
  if (normalizedList.some((label) => label.includes('macos') || label.includes('osx') || label.includes('darwin'))) {
    const macLabel = cleaned.find((l) => /macos|osx|darwin/i.test(l)) ?? primaryLabel;
    const lowerMac = macLabel.toLowerCase();

    if (/(?:^|[-_])(xlarge|xl)(?:$|[-_])/.test(lowerMac) || /\bxlarge\b/.test(joined)) {
      return {
        label: macLabel,
        os: 'macos',
        arch: 'arm64',
        cores: 12,
        tier: 'larger',
        multiplier: 20,
        rateMicroCentsPerMin: LARGER_MACOS_RATES_MICROCENTS.xlarge,
        matchedBy: 'pattern'
      };
    }

    if (/(?:^|[-_])large(?:$|[-_])/.test(lowerMac) || /\blarge\b/.test(joined)) {
      return {
        label: macLabel,
        os: 'macos',
        arch: 'x64',
        cores: 12,
        tier: 'larger',
        multiplier: 15,
        rateMicroCentsPerMin: LARGER_MACOS_RATES_MICROCENTS.large,
        matchedBy: 'pattern'
      };
    }

    return {
      label: macLabel,
      os: 'macos',
      arch: /macos-(?:14|15|latest)/.test(lowerMac) ? 'arm64' : 'x64',
      cores: 3,
      tier: 'standard',
      multiplier: 10,
      rateMicroCentsPerMin: STANDARD_RATES_MICROCENTS.macos,
      matchedBy: 'exact'
    };
  }

  // 3. Windows detection (standard 2x vs larger 4-64 cores)
  if (normalizedList.some((label) => label.includes('windows') || /^win(?:-|\d)/.test(label))) {
    const winLabel = cleaned.find((l) => /windows|^win(?:-|\d)/i.test(l)) ?? primaryLabel;
    const cores = extractCoreCount(joined);
    if (cores !== null) {
      const table = arch === 'arm64' ? LARGER_WINDOWS_ARM64_RATES_MICROCENTS : LARGER_WINDOWS_X64_RATES_MICROCENTS;
      const rate = table[cores] ?? STANDARD_RATES_MICROCENTS.windows;
      return {
        label: winLabel,
        os: 'windows',
        arch,
        cores,
        tier: 'larger',
        multiplier: Number(rate / STANDARD_RATES_MICROCENTS.linux),
        rateMicroCentsPerMin: rate,
        matchedBy: 'pattern'
      };
    }
    return {
      label: winLabel,
      os: 'windows',
      arch,
      cores: 2,
      tier: 'standard',
      multiplier: 2,
      rateMicroCentsPerMin: STANDARD_RATES_MICROCENTS.windows,
      matchedBy: 'exact'
    };
  }

  // 4. Linux / Ubuntu detection (standard 1x vs larger 4-64 cores)
  if (normalizedList.some((label) => label.includes('ubuntu') || label.includes('linux'))) {
    const linuxLabel = cleaned.find((l) => /ubuntu|linux/i.test(l)) ?? primaryLabel;
    const cores = extractCoreCount(joined);
    if (cores !== null) {
      const table = arch === 'arm64' ? LARGER_LINUX_ARM64_RATES_MICROCENTS : LARGER_LINUX_X64_RATES_MICROCENTS;
      const rate = table[cores] ?? STANDARD_RATES_MICROCENTS.linux;
      return {
        label: linuxLabel,
        os: 'linux',
        arch,
        cores,
        tier: 'larger',
        multiplier: Number(divRoundHalfUp(rate * 10n, STANDARD_RATES_MICROCENTS.linux)) / 10,
        rateMicroCentsPerMin: rate,
        matchedBy: 'pattern'
      };
    }
    return {
      label: linuxLabel,
      os: 'linux',
      arch,
      cores: 2,
      tier: 'standard',
      multiplier: 1,
      rateMicroCentsPerMin: STANDARD_RATES_MICROCENTS.linux,
      matchedBy: 'exact'
    };
  }

  // 5. Larger runner labeled only with core count (e.g. "16-cores")
  const inferredCores = extractCoreCount(joined);
  if (inferredCores !== null) {
    const table = arch === 'arm64' ? LARGER_LINUX_ARM64_RATES_MICROCENTS : LARGER_LINUX_X64_RATES_MICROCENTS;
    const rate = table[inferredCores] ?? STANDARD_RATES_MICROCENTS.linux;
    return {
      label: primaryLabel,
      os: 'linux',
      arch,
      cores: inferredCores,
      tier: 'larger',
      multiplier: Number(divRoundHalfUp(rate * 10n, STANDARD_RATES_MICROCENTS.linux)) / 10,
      rateMicroCentsPerMin: rate,
      matchedBy: 'pattern'
    };
  }

  // 6. Fallback to standard Linux 2-core ($0.008/min)
  return {
    label: primaryLabel,
    os: 'linux',
    arch: 'x64',
    cores: 2,
    tier: 'standard',
    multiplier: 1,
    rateMicroCentsPerMin: STANDARD_RATES_MICROCENTS.linux,
    matchedBy: 'fallback'
  };
}

export interface JobCostOptions {
  readonly labels: string | readonly string[];
  readonly durationSeconds?: number;
  readonly startedAt?: string | null;
  readonly completedAt?: string | null;
  /** Default true (private repos are billed on all GitHub-hosted runners). Public repos are free on standard runners, billed on larger runners. */
  readonly isPrivateRepo?: boolean;
  /** If true, calculates shadow cost even for public standard runners (useful for capacity modeling). */
  readonly estimatePublicShadowCost?: boolean;
}

/**
 * Calculates exact job cost in micro-cents and half-up rounded integer cents.
 */
export function calculateJobCost(options: JobCostOptions): JobCostCalculation {
  const runner = resolveRunnerPricing(options.labels);
  const isPrivateRepo = options.isPrivateRepo ?? true;

  let durationSeconds = 0;
  let billableMinutes = 0n;

  if (typeof options.durationSeconds === 'number') {
    durationSeconds = Math.max(0, Math.ceil(options.durationSeconds));
    billableMinutes = billableMinutesFromSeconds(options.durationSeconds);
  } else {
    const parsed = billableMinutesFromTimestamps(options.startedAt, options.completedAt);
    durationSeconds = parsed.durationSeconds;
    billableMinutes = parsed.billableMinutes;
  }

  const billable =
    runner.tier === 'self-hosted'
      ? false
      : isPrivateRepo || runner.tier === 'larger' || Boolean(options.estimatePublicShadowCost);

  const costMicroCents = billable ? billableMinutes * runner.rateMicroCentsPerMin : 0n;
  const costCentsRounded = microCentsToCents(costMicroCents);

  return {
    runner,
    durationSeconds,
    billableMinutes,
    costMicroCents,
    costCentsRounded,
    costUsdFormatted: formatMicroCentsUsd(costMicroCents, 4),
    billable
  };
}

/**
 * Summarizes OS distribution labels for display/export.
 */
export function summarizeRunnerOs(osList: readonly RunnerOs[]): string {
  if (osList.length === 0) return 'linux';
  const unique = [...new Set(osList)].sort();
  return unique.join(',');
}
