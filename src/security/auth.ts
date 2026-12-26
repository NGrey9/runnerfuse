import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

function constantTimeKeyMatch(provided: string, expected: string): boolean {
  const h1 = createHash('sha256').update(provided).digest();
  const h2 = createHash('sha256').update(expected).digest();
  return timingSafeEqual(h1, h2);
}

/**
 * Verifies Authorization: Bearer <key> or X-RunnerFuse-Api-Key: <key> in constant time.
 * Returns true if apiKey is not configured (local unauthenticated mode) or if token matches.
 */
export function authorizeApiRequest(request: FastifyRequest, apiKey: string): boolean {
  if (!apiKey) return true;
  const authHeader = request.headers.authorization;
  const xApiKey = request.headers['x-runnerfuse-api-key'];
  let token = '';
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (typeof xApiKey === 'string') {
    token = xApiKey.trim();
  }
  if (!token) return false;
  return constantTimeKeyMatch(token, apiKey);
}
