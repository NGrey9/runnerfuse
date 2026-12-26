import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AlertProvider, EditableOrgPolicyInput, EnforcementMode, PlanTier } from '../core/types.js';

export interface PlanEntitlement {
  readonly plan: PlanTier;
  readonly isEnterprise: boolean;
  readonly maxPrivateRepos: number;
  readonly monthlyPriceUsd: number;
  readonly label: string;
}

export const PLAN_ENTITLEMENTS: Readonly<Record<PlanTier, PlanEntitlement>> = {
  free: {
    plan: 'free',
    isEnterprise: false,
    maxPrivateRepos: 1,
    monthlyPriceUsd: 0,
    label: 'Free ($0 · 1 private repo)'
  },
  pro: {
    plan: 'pro',
    isEnterprise: false,
    maxPrivateRepos: 15,
    monthlyPriceUsd: 19,
    label: 'Pro Org ($19/mo · 15 private repos)'
  },
  scale: {
    plan: 'scale',
    isEnterprise: true,
    maxPrivateRepos: 10000,
    monthlyPriceUsd: 49,
    label: 'Scale ($49/mo · Unlimited repos)'
  }
};

/**
 * Protected billing / privilege fields that MUST NEVER be writable via PUT /api/org/policy.
 * Any attempt to supply these triggers HTTP 403 Forbidden + security audit log.
 */
export const FORBIDDEN_POLICY_FIELDS = new Set<string>([
  'plan',
  'tier',
  'isEnterprise',
  'is_enterprise',
  'enterprise',
  'maxPrivateRepos',
  'max_private_repos',
  'billingStatus',
  'billing_status',
  'polarSubscriptionId',
  'polar_subscription_id',
  'polarCustomerId',
  'polar_customer_id',
  'subscription',
  'entitlements',
  'isAdmin',
  'is_admin',
  'role',
  'org'
]);

export const ALLOWED_POLICY_FIELDS = new Set<keyof EditableOrgPolicyInput>([
  'mode',
  'rapidRerunThreshold',
  'rapidRerunWindowMinutes',
  'consecutiveFailureThreshold',
  'aiFailureThreshold',
  'dailyBudgetCents',
  'monthlyBudgetCents',
  'spendWarningPercent',
  'maxMatrixJobs',
  'allowMacosRunners',
  'maxRunnerCores',
  'maxSingleRunMinutes',
  'maxSingleRunCents',
  'forcePushThreshold',
  'rapidPushThreshold',
  'forcePushWindowMinutes',
  'cooldownMinutes',
  'alertWebhookUrl',
  'alertProvider',
  'commentOnCancel'
]);

export type PolicyValidationResult =
  | { readonly ok: true; readonly patch: EditableOrgPolicyInput }
  | { readonly ok: false; readonly statusCode: 400 | 403; readonly error: string; readonly forbiddenKeys?: string[] };

function assertIntegerInRange(
  value: unknown,
  field: string,
  min: number,
  max: number
): number | string {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return `Field "${field}" must be an integer between ${min} and ${max}.`;
  }
  return value;
}

/**
 * Strictly validates and whitelists incoming PUT /api/org/policy payloads.
 * Rejects any attempt to self-upgrade billing tier / enterprise entitlements with 403 Forbidden.
 */
export function validatePolicyUpdatePayload(body: unknown): PolicyValidationResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, statusCode: 400, error: 'Policy payload must be a JSON object.' };
  }

  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);

  const forbiddenFound = keys.filter(
    (key) => FORBIDDEN_POLICY_FIELDS.has(key) || FORBIDDEN_POLICY_FIELDS.has(key.toLowerCase())
  );
  if (forbiddenFound.length > 0) {
    return {
      ok: false,
      statusCode: 403,
      error: `Forbidden billing/entitlement field(s) in policy update: ${forbiddenFound.join(', ')}. Plan upgrades require verified Polar.sh billing.`,
      forbiddenKeys: forbiddenFound
    };
  }

  const unknownKeys = keys.filter(
    (key) => !ALLOWED_POLICY_FIELDS.has(key as keyof EditableOrgPolicyInput)
  );
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      statusCode: 400,
      error: `Unknown policy field(s): ${unknownKeys.join(', ')}.`
    };
  }

  const patch: EditableOrgPolicyInput = {};

  if (record.mode !== undefined) {
    if (record.mode !== 'dry_run' && record.mode !== 'active_kill') {
      return { ok: false, statusCode: 400, error: 'Field "mode" must be "dry_run" or "active_kill".' };
    }
    patch.mode = record.mode as EnforcementMode;
  }

  if (record.alertProvider !== undefined) {
    if (record.alertProvider !== 'slack' && record.alertProvider !== 'discord' && record.alertProvider !== 'json') {
      return { ok: false, statusCode: 400, error: 'Field "alertProvider" must be "slack", "discord", or "json".' };
    }
    patch.alertProvider = record.alertProvider as AlertProvider;
  }

  if (record.alertWebhookUrl !== undefined) {
    if (record.alertWebhookUrl !== null && typeof record.alertWebhookUrl !== 'string') {
      return { ok: false, statusCode: 400, error: 'Field "alertWebhookUrl" must be a string URL or null.' };
    }
    const trimmed = typeof record.alertWebhookUrl === 'string' ? record.alertWebhookUrl.trim() : null;
    patch.alertWebhookUrl = trimmed && trimmed.length > 0 ? trimmed : null;
  }

  const boolFields: readonly ('allowMacosRunners' | 'commentOnCancel')[] = [
    'allowMacosRunners',
    'commentOnCancel'
  ];
  for (const field of boolFields) {
    if (record[field] !== undefined) {
      if (typeof record[field] !== 'boolean') {
        return { ok: false, statusCode: 400, error: `Field "${field}" must be a boolean.` };
      }
      patch[field] = record[field] as boolean;
    }
  }

  const intSpecs: readonly {
    key:
      | 'rapidRerunThreshold'
      | 'rapidRerunWindowMinutes'
      | 'consecutiveFailureThreshold'
      | 'aiFailureThreshold'
      | 'dailyBudgetCents'
      | 'monthlyBudgetCents'
      | 'spendWarningPercent'
      | 'maxMatrixJobs'
      | 'maxRunnerCores'
      | 'maxSingleRunMinutes'
      | 'maxSingleRunCents'
      | 'forcePushThreshold'
      | 'rapidPushThreshold'
      | 'forcePushWindowMinutes'
      | 'cooldownMinutes';
    min: number;
    max: number;
  }[] = [
    { key: 'rapidRerunThreshold', min: 2, max: 500 },
    { key: 'rapidRerunWindowMinutes', min: 1, max: 1440 },
    { key: 'consecutiveFailureThreshold', min: 2, max: 100 },
    { key: 'aiFailureThreshold', min: 2, max: 100 },
    { key: 'dailyBudgetCents', min: 100, max: 100_000_000 },
    { key: 'monthlyBudgetCents', min: 100, max: 1_000_000_000 },
    { key: 'spendWarningPercent', min: 50, max: 99 },
    { key: 'maxMatrixJobs', min: 1, max: 256 },
    { key: 'maxRunnerCores', min: 2, max: 64 },
    { key: 'maxSingleRunMinutes', min: 5, max: 3600 },
    { key: 'maxSingleRunCents', min: 10, max: 50_000_000 },
    { key: 'forcePushThreshold', min: 2, max: 100 },
    { key: 'rapidPushThreshold', min: 2, max: 200 },
    { key: 'forcePushWindowMinutes', min: 1, max: 180 },
    { key: 'cooldownMinutes', min: 1, max: 1440 }
  ];

  for (const spec of intSpecs) {
    if (record[spec.key] !== undefined) {
      const checked = assertIntegerInRange(record[spec.key], spec.key, spec.min, spec.max);
      if (typeof checked === 'string') {
        return { ok: false, statusCode: 400, error: checked };
      }
      patch[spec.key] = checked;
    }
  }

  return { ok: true, patch };
}

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const STRICT_UNIX_TIMESTAMP_RE = /^\d{1,12}$/;

/**
 * Decodes Polar.sh / Standard Webhooks signing secret:
 * - Standard Webhooks `whsec_<base64>` strictly validates base64 syntax and decodes raw key bytes.
 * - Legacy Polar `polar_whs_` or plain secrets use UTF-8 bytes directly.
 * Returns null if `whsec_` contains invalid base64 or empty bytes.
 */
export function decodePolarWebhookKey(secret: string): Buffer | null {
  if (!secret) return null;
  if (secret.startsWith('whsec_')) {
    const encoded = secret.slice(6);
    if (encoded.length === 0 || encoded.length % 4 !== 0 || !STRICT_BASE64_RE.test(encoded)) {
      return null;
    }
    const decoded = Buffer.from(encoded, 'base64');
    // Verify canonical round-trip (rejects invalid padding / non-canonical trailing bits)
    if (decoded.length === 0 || decoded.toString('base64') !== encoded) {
      return null;
    }
    return decoded;
  }
  return Buffer.from(secret, 'utf8');
}

/**
 * Verifies Polar.sh webhook HMAC signature (supports Standard Webhooks `webhook-id`/`webhook-timestamp`/`webhook-signature`
 * with `v1,<base64>` and strict `whsec_<base64>` base64 key decoding, plus fallback `x-polar-signature-256` `sha256=<hex>`).
 */
export function verifyPolarWebhookSignature(params: {
  rawBody: Buffer;
  secret: string;
  webhookId?: string;
  webhookTimestamp?: string;
  webhookSignature?: string;
  legacySignature?: string;
  nowSeconds?: number;
}): { valid: boolean; reason?: string } {
  if (!params.secret) {
    return { valid: false, reason: 'Polar webhook secret is not configured.' };
  }

  const keyBytes = decodePolarWebhookKey(params.secret);
  if (!keyBytes || keyBytes.length === 0) {
    return { valid: false, reason: 'Invalid Polar webhook signing secret (malformed whsec_ base64).' };
  }

  // Standard Webhooks format used by Polar.sh
  if (params.webhookSignature && params.webhookId && params.webhookTimestamp) {
    const tsRaw = params.webhookTimestamp.trim();
    if (!STRICT_UNIX_TIMESTAMP_RE.test(tsRaw)) {
      return { valid: false, reason: 'Malformed Polar webhook timestamp (must be integer Unix seconds).' };
    }
    const ts = Number.parseInt(tsRaw, 10);
    const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > 300) {
      return { valid: false, reason: 'Polar webhook timestamp outside 5-minute tolerance.' };
    }

    const signedContent = `${params.webhookId}.${tsRaw}.${params.rawBody.toString('utf8')}`;
    const expectedBase64 = createHmac('sha256', keyBytes).update(signedContent).digest('base64');
    const expectedBuf = Buffer.from(expectedBase64, 'utf8');

    const candidates = params.webhookSignature.split(' ').filter((s) => s.startsWith('v1,'));
    for (const candidate of candidates) {
      const provided = candidate.slice(3);
      const providedBuf = Buffer.from(provided, 'utf8');
      if (providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf)) {
        return { valid: true };
      }
    }
    return { valid: false, reason: 'Polar Standard Webhook signature mismatch.' };
  }

  // Direct HMAC-SHA256 hex header fallback
  if (params.legacySignature) {
    if (!/^sha256=[0-9a-f]{64}$/i.test(params.legacySignature)) {
      return { valid: false, reason: 'Malformed Polar HMAC signature format.' };
    }
    const expectedHex = createHmac('sha256', keyBytes).update(params.rawBody).digest('hex');
    const providedBuf = Buffer.from(params.legacySignature.slice(7).toLowerCase(), 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf)) {
      return { valid: true };
    }
    return { valid: false, reason: 'Polar HMAC signature mismatch.' };
  }

  return { valid: false, reason: 'Missing Polar webhook signature headers.' };
}

/**
 * Recognizes a Polar.sh product/plan identifier strictly.
 * Returns null if missing or unrecognized so partial webhook payloads never downgrade an existing plan.
 */
export function resolveRecognizedPlanFromPolarProduct(
  planName: string | undefined | null
): PlanEntitlement | null {
  const normalized = (planName ?? '').trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.includes('scale') || normalized.includes('unlimited') || normalized.includes('enterprise')) {
    return PLAN_ENTITLEMENTS.scale;
  }
  if (normalized.includes('pro') || normalized.includes('startup') || normalized.includes('indie')) {
    return PLAN_ENTITLEMENTS.pro;
  }
  if (normalized === 'free' || normalized.includes('free tier') || normalized.includes('free plan')) {
    return PLAN_ENTITLEMENTS.free;
  }
  return null;
}

/**
 * Maps a Polar.sh product/plan identifier to canonical RunnerFuse entitlement (defaults to free).
 */
export function resolvePlanFromPolarProduct(planName: string | undefined | null): PlanEntitlement {
  return resolveRecognizedPlanFromPolarProduct(planName) ?? PLAN_ENTITLEMENTS.free;
}

export const SUPPORTED_POLAR_SUBSCRIPTION_EVENTS = new Set<string>([
  'subscription.created',
  'subscription.updated',
  'subscription.active',
  'subscription.canceled',
  'subscription.revoked',
  'subscription.uncanceled'
]);

export interface PolarSubscriptionResolution {
  readonly shouldApply: boolean;
  readonly entitlement: PlanEntitlement;
  readonly billingStatus: 'active' | 'trialing' | 'past_due' | 'canceled';
  readonly reason: string;
}

/**
 * Strictly maps Polar.sh subscription webhook event + payment status into billing entitlements.
 * - Ignores ALL non-subscription events (e.g. checkout.updated, benefit_grant.created, order.created).
 * - NEVER grants paid tiers on `incomplete` checkouts.
 * - NEVER downgrades an existing paid plan when `productName` is omitted or unrecognized on active/trialing updates.
 * - Downgrades to `free` on `unpaid`, `past_due`, `incomplete_expired`, `canceled`, or `revoked`.
 */
export function resolvePolarSubscriptionUpdate(params: {
  eventType: string;
  rawStatus?: string | null;
  productName?: string | null;
}): PolarSubscriptionResolution {
  const event = params.eventType.trim().toLowerCase();
  const status = (params.rawStatus ?? '').trim().toLowerCase();

  if (!SUPPORTED_POLAR_SUBSCRIPTION_EVENTS.has(event)) {
    return {
      shouldApply: false,
      entitlement: PLAN_ENTITLEMENTS.free,
      billingStatus: 'active',
      reason: `Ignored non-subscription Polar event "${event}".`
    };
  }

  // Explicit revocation / cancellation events always downgrade to free
  if (
    event === 'subscription.canceled' ||
    event === 'subscription.revoked' ||
    status === 'canceled' ||
    status === 'revoked' ||
    status === 'incomplete_expired'
  ) {
    return {
      shouldApply: true,
      entitlement: PLAN_ENTITLEMENTS.free,
      billingStatus: 'canceled',
      reason: `Downgraded to free due to event="${event}" status="${status || 'canceled'}".`
    };
  }

  // Unpaid or past-due subscriptions MUST NOT keep paid tier active
  if (status === 'unpaid' || status === 'past_due') {
    return {
      shouldApply: true,
      entitlement: PLAN_ENTITLEMENTS.free,
      billingStatus: 'past_due',
      reason: `Downgraded to free due to payment delinquency status="${status}".`
    };
  }

  // Abandoned / pending checkouts (`incomplete`) MUST NEVER unlock paid entitlements
  if (status === 'incomplete') {
    return {
      shouldApply: false,
      entitlement: PLAN_ENTITLEMENTS.free,
      billingStatus: 'past_due',
      reason: 'Ignored incomplete checkout; payment has not completed.'
    };
  }

  // Only grant paid plan when status is explicitly `active` or `trialing`
  // (or `subscription.active` event when Polar omits redundant status field)
  const isPaidActive =
    status === 'active' ||
    status === 'trialing' ||
    (status === '' && event === 'subscription.active');

  if (!isPaidActive) {
    return {
      shouldApply: false,
      entitlement: PLAN_ENTITLEMENTS.free,
      billingStatus: 'past_due',
      reason: `Ignored unrecognized or non-active status="${status}" for event="${event}".`
    };
  }

  // Partial update guard: never downgrade an org to free if product/plan metadata is missing or unrecognized
  const recognized = resolveRecognizedPlanFromPolarProduct(params.productName);
  if (!recognized) {
    return {
      shouldApply: false,
      entitlement: PLAN_ENTITLEMENTS.free,
      billingStatus: status === 'trialing' ? 'trialing' : 'active',
      reason: `Ignored ${event} without a recognized product/plan name (preserving existing entitlement).`
    };
  }

  return {
    shouldApply: true,
    entitlement: recognized,
    billingStatus: status === 'trialing' ? 'trialing' : 'active',
    reason: `Activated ${recognized.plan} entitlement (status="${status || 'active'}").`
  };
}
