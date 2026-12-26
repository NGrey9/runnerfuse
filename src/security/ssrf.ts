import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class SsrfBlockedError extends Error {
  public readonly code = 'SSRF_BLOCKED';

  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export interface DnsRecord {
  readonly address: string;
  readonly family: number;
}

export type DnsResolverFn = (hostname: string) => Promise<readonly DnsRecord[]>;

export interface SsrfValidationOptions {
  /** Only set true in controlled local unit/integration tests. Production requires HTTPS only. */
  readonly allowHttpForTests?: boolean;
  /** Optional allowlist of explicit localhost test hosts (ONLY for controlled test fixtures). */
  readonly allowLoopbackHostsForTests?: readonly string[];
  /** Optional custom DNS resolver (for deterministic offline tests). */
  readonly dnsResolver?: DnsResolverFn;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal'
]);

/**
 * Parses an IPv4 string (dotted decimal, hex, octal, or single uint32) into a 32-bit unsigned integer.
 */
export function parseIpv4ToUint32(raw: string): number | null {
  const input = raw.trim();
  if (!input || input.includes(':')) return null;

  const parts = input.split('.');
  if (parts.length < 1 || parts.length > 4) return null;

  const nums: number[] = [];
  for (const part of parts) {
    if (!part) return null;
    let value: number;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      value = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      value = Number.parseInt(part, 8);
    } else if (/^\d+$/.test(part)) {
      value = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isSafeInteger(value) || value < 0) return null;
    nums.push(value);
  }

  if (nums.length === 1) {
    const n0 = nums[0]!;
    return n0 <= 0xffffffff ? n0 >>> 0 : null;
  }
  if (nums.length === 2) {
    const [a, b] = nums as [number, number];
    if (a > 255 || b > 0xffffff) return null;
    return (((a << 24) >>> 0) + b) >>> 0;
  }
  if (nums.length === 3) {
    const [a, b, c] = nums as [number, number, number];
    if (a > 255 || b > 255 || c > 0xffff) return null;
    return (((a << 24) >>> 0) + ((b << 16) >>> 0) + c) >>> 0;
  }
  const [a, b, c, d] = nums as [number, number, number, number];
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return (((a << 24) >>> 0) | (b << 16) | (c << 8) | d) >>> 0;
}

/**
 * Checks whether a 32-bit IPv4 address falls in any private, loopback, link-local,
 * cloud metadata (169.254.169.254), CGNAT, multicast, or reserved range.
 */
export function isBlockedIpv4Uint32(ip: number): boolean {
  const a = (ip >>> 24) & 0xff;
  const b = (ip >>> 16) & 0xff;
  const c = (ip >>> 8) & 0xff;

  if (a === 0) return true; // 0.0.0.0/8 (current network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local + AWS/GCP/Azure metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255

  return false;
}

/**
 * Expands any valid IPv6 literal (including compressed ::, zone IDs, and embedded IPv4
 * such as ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254) into an exact 128-bit BigInt.
 */
export function parseIpv6ToBigInt(raw: string): bigint | null {
  let input = raw.trim();
  if (input.startsWith('[') && input.endsWith(']')) {
    input = input.slice(1, -1);
  }
  // Strip IPv6 zone identifier (e.g., fe80::1%eth0)
  const zoneIdx = input.indexOf('%');
  if (zoneIdx !== -1) {
    input = input.slice(0, zoneIdx);
  }
  if (!input.includes(':')) return null;

  // Handle embedded dotted-quad IPv4 suffix (e.g., ::ffff:127.0.0.1)
  const lastColon = input.lastIndexOf(':');
  const tail = input.slice(lastColon + 1);
  if (tail.includes('.')) {
    const ipv4 = parseIpv4ToUint32(tail);
    if (ipv4 === null) return null;
    const hi = ((ipv4 >>> 16) & 0xffff).toString(16);
    const lo = (ipv4 & 0xffff).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = input.split('::');
  if (doubleColonParts.length > 2) return null;

  let groups: string[];
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = input.split(':');
    if (groups.length !== 8) return null;
  }

  if (groups.length !== 8) return null;

  let acc = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    acc = (acc << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return acc;
}

/**
 * Checks whether a 128-bit IPv6 address is loopback, unspecified, link-local, ULA,
 * multicast, IPv4-mapped private/metadata (::ffff:7f00:1 / ::ffff:127.0.0.1),
 * IPv4-translated, NAT64 (64:ff9b::/96 & 64:ff9b:1::/48), Teredo, or 6to4.
 */
export function isBlockedIpv6BigInt(ip: bigint): boolean {
  if (ip === 0n || ip === 1n) return true; // ::/128 and ::1/128

  const top96 = ip >> 32n;
  const top64 = ip >> 64n;
  const top48 = ip >> 80n;
  const top32 = ip >> 96n;
  const top16 = ip >> 112n;
  const top8 = ip >> 120n;
  const low32 = Number(ip & 0xffffffffn) >>> 0;

  // ::ffff:0:0/96 (IPv4-mapped IPv6, e.g. ::ffff:127.0.0.1, ::ffff:7f00:1, ::ffff:a9fe:a9fe)
  if (top96 === 0xffffn) {
    return isBlockedIpv4Uint32(low32);
  }

  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated, e.g. ::ffff:0:127.0.0.1)
  if (top96 === 0xffff_0000n) {
    return isBlockedIpv4Uint32(low32);
  }

  // ::/96 (deprecated IPv4-compatible IPv6)
  if (top96 === 0n) {
    return true;
  }

  // 64:ff9b::/96 (RFC 6052 Well-Known NAT64 prefix)
  if (top96 === 0x0064_ff9b_0000_0000_0000_0000n) {
    return true;
  }

  // 64:ff9b:1::/48 (RFC 8215 Local-Use NAT64 prefix)
  if (top48 === 0x0064_ff9b_0001n) {
    return true;
  }

  // 100::/64 (RFC 6666 Discard-Only)
  if (top64 === 0x0100_0000_0000_0000n) {
    return true;
  }

  // 2001::/32 (Teredo tunneling — can smuggle private IPv4)
  if (top32 === 0x2001_0000n) {
    return true;
  }

  // 2001:db8::/32 (Documentation)
  if (top32 === 0x2001_0db8n) {
    return true;
  }

  // 2002::/16 (6to4 — embeds IPv4 in bits 16..47, deprecated)
  if (top16 === 0x2002n) {
    return true;
  }

  // fc00::/7 (Unique Local Address ULA: fc00:: - fdff::)
  if ((top8 & 0xfen) === 0xfcn) {
    return true;
  }

  // fe80::/10 (Link-local) and fec0::/10 (Deprecated site-local)
  if ((top16 & 0xffc0n) === 0xfe80n || (top16 & 0xffc0n) === 0xfec0n) {
    return true;
  }

  // ff00::/8 (Multicast)
  if (top8 === 0xffn) {
    return true;
  }

  return false;
}

/**
 * Checks whether an IPv4 or IPv6 literal is blocked by SSRF policy.
 */
export function isBlockedIp(ip: string): boolean {
  const trimmed = ip.trim();
  if (!trimmed) return true;

  if (trimmed.includes(':')) {
    const v6 = parseIpv6ToBigInt(trimmed);
    return v6 === null ? true : isBlockedIpv6BigInt(v6);
  }

  const v4 = parseIpv4ToUint32(trimmed);
  if (v4 !== null) {
    return isBlockedIpv4Uint32(v4);
  }

  return true;
}

const defaultDnsResolver: DnsResolverFn = async (hostname: string) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Validates an outbound webhook URL against SSRF attacks (scheme, credentials, hostname,
 * literal IPv4/IPv6/IPv4-mapped/NAT64, and live DNS resolution).
 */
export async function validateOutboundUrl(
  rawUrl: string,
  options: SsrfValidationOptions = {}
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Invalid webhook URL syntax.');
  }

  const allowedSchemes = options.allowHttpForTests ? new Set(['https:', 'http:']) : new Set(['https:']);
  if (!allowedSchemes.has(parsed.protocol)) {
    throw new SsrfBlockedError(`Disallowed URL scheme "${parsed.protocol}". Only HTTPS is permitted.`);
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('URLs with embedded userinfo credentials are not permitted.');
  }

  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const unwrappedHost =
    normalizedHost.startsWith('[') && normalizedHost.endsWith(']')
      ? normalizedHost.slice(1, -1)
      : normalizedHost;

  if (!unwrappedHost) {
    throw new SsrfBlockedError('Webhook URL must include a valid hostname.');
  }

  // Explicit opt-in ONLY for controlled automated test fixtures
  if (
    options.allowLoopbackHostsForTests &&
    options.allowLoopbackHostsForTests.includes(unwrappedHost)
  ) {
    return parsed;
  }

  if (
    BLOCKED_HOSTNAMES.has(unwrappedHost) ||
    unwrappedHost.endsWith('.localhost') ||
    unwrappedHost.endsWith('.local') ||
    unwrappedHost.endsWith('.internal')
  ) {
    throw new SsrfBlockedError(`Blocked internal/metadata hostname "${unwrappedHost}".`);
  }

  // Direct IP literal checks (IPv4, IPv6, IPv4-mapped IPv6, NAT64, integer/hex/octal IPv4)
  if (isIP(unwrappedHost) !== 0 || unwrappedHost.includes(':') || parseIpv4ToUint32(unwrappedHost) !== null) {
    if (isBlockedIp(unwrappedHost)) {
      throw new SsrfBlockedError(`Blocked private/reserved IP address "${unwrappedHost}".`);
    }
    return parsed;
  }

  // Resolve DNS and inspect EVERY returned A / AAAA record
  const resolver = options.dnsResolver ?? defaultDnsResolver;
  let records: readonly DnsRecord[];
  try {
    records = await resolver(unwrappedHost);
  } catch {
    throw new SsrfBlockedError(`DNS resolution failed for hostname "${unwrappedHost}".`);
  }

  if (records.length === 0) {
    throw new SsrfBlockedError(`DNS resolution returned no addresses for "${unwrappedHost}".`);
  }

  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new SsrfBlockedError(
        `Hostname "${unwrappedHost}" resolved to blocked IP "${record.address}".`
      );
    }
  }

  return parsed;
}

export interface SafeFetchOptions extends SsrfValidationOptions {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs?: number;
  /** Default false: HTTP 3xx redirects are inspected and blocked to stop redirect-to-private-IP SSRF. */
  readonly allowValidatedRedirects?: boolean;
  readonly maxRedirects?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Performs an HTTP fetch protected by full SSRF validation on the initial URL
 * and strict blocking/re-validation of all HTTP 3xx redirect responses.
 */
export async function safeFetchWithSsrfGuard(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxRedirects = options.maxRedirects ?? 2;

  let currentUrl = (await validateOutboundUrl(rawUrl, options)).toString();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetchFn(currentUrl, {
      method: options.method ?? 'POST',
      headers: options.headers,
      body: options.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      // Drain/cancel body to avoid leaking sockets
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancellation errors
      }

      if (!location) {
        throw new SsrfBlockedError(`HTTP ${response.status} redirect without Location header blocked.`);
      }

      let resolvedRedirect: string;
      try {
        resolvedRedirect = new URL(location, currentUrl).toString();
      } catch {
        throw new SsrfBlockedError('Malformed HTTP redirect Location header blocked.');
      }

      // ALWAYS validate the redirect target against SSRF (blocks 3xx -> private/metadata/loopback IPs!)
      await validateOutboundUrl(resolvedRedirect, {
        allowHttpForTests: options.allowHttpForTests,
        dnsResolver: options.dnsResolver
        // Note: intentionally NEVER propagate allowLoopbackHostsForTests onto redirect targets!
      });

      if (!options.allowValidatedRedirects) {
        throw new SsrfBlockedError(
          `HTTP ${response.status} redirect to "${resolvedRedirect}" is blocked by webhook SSRF policy.`
        );
      }

      if (hop === maxRedirects) {
        throw new SsrfBlockedError('Too many HTTP redirects blocked by SSRF guard.');
      }

      currentUrl = resolvedRedirect;
      continue;
    }

    return response;
  }

  throw new SsrfBlockedError('Exceeded redirect guard limit.');
}
