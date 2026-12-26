import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { FinOpsLedger } from '../core/ledger.js';
import type { SendAlertOptions } from '../github/alerts.js';
import { SafeGitHubCanceller, type GitHubCancellerOptions } from '../github/canceller.js';
import { STRICT_DASHBOARD_CSP } from '../security/html.js';
import { registerApiRoutes } from './routes/api.js';
import { registerUiRoutes } from './routes/ui.js';
import { registerWebhookRoutes } from './routes/webhooks.js';

export interface CreateServerOptions {
  readonly databasePath?: string;
  readonly ledger?: FinOpsLedger;
  readonly githubWebhookSecret: string;
  readonly githubToken?: string;
  readonly apiKey?: string;
  readonly polarWebhookSecret?: string;
  readonly defaultOrg?: string;
  readonly logLevel?: 'info' | 'warn' | 'error' | 'silent';
  readonly canceller?: SafeGitHubCanceller;
  readonly cancellerOptions?: Omit<GitHubCancellerOptions, 'token'>;
  readonly alertOptions?: SendAlertOptions;
}

export interface RunnerFuseServer {
  readonly app: FastifyInstance;
  readonly ledger: FinOpsLedger;
  readonly canceller: SafeGitHubCanceller;
}

interface RawBodyRequest extends FastifyRequest {
  rawBody?: Buffer;
}

export function createRunnerFuseServer(options: CreateServerOptions): RunnerFuseServer {
  const ownsLedger = !options.ledger;
  const ledger = options.ledger ?? new FinOpsLedger(options.databasePath ?? ':memory:');
  const canceller =
    options.canceller ??
    new SafeGitHubCanceller({
      token: options.githubToken ?? '',
      ...options.cancellerOptions
    });

  const app = Fastify({
    logger: options.logLevel === 'silent' ? false : { level: options.logLevel ?? 'warn' },
    bodyLimit: 1_048_576
  });

  // Preserve exact untouched wire bytes in request.rawBody for GitHub & Polar HMAC verification
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (request: RawBodyRequest, body: Buffer, done) => {
      request.rawBody = body;
      if (body.length === 0) {
        done(null, {});
        return;
      }
      try {
        const parsed = JSON.parse(body.toString('utf8')) as unknown;
        done(null, parsed);
      } catch (err) {
        const parseErr = err instanceof Error ? err : new Error('Invalid JSON payload');
        (parseErr as Error & { statusCode?: number }).statusCode = 400;
        done(parseErr);
      }
    }
  );

  // Baseline security headers on all responses
  app.addHook('onSend', async (_request, reply, payload) => {
    if (!reply.getHeader('x-content-type-options')) {
      reply.header('X-Content-Type-Options', 'nosniff');
    }
    if (!reply.getHeader('x-frame-options')) {
      reply.header('X-Frame-Options', 'DENY');
    }
    if (!reply.getHeader('referrer-policy')) {
      reply.header('Referrer-Policy', 'no-referrer');
    }
    if (!reply.getHeader('content-security-policy')) {
      reply.header('Content-Security-Policy', STRICT_DASHBOARD_CSP);
    }
    return payload;
  });

  const defaultOrg = options.defaultOrg ?? 'default-org';

  registerWebhookRoutes(app, {
    ledger,
    canceller,
    githubWebhookSecret: options.githubWebhookSecret,
    polarWebhookSecret: options.polarWebhookSecret ?? '',
    alertOptions: options.alertOptions
  });

  registerApiRoutes(app, {
    ledger,
    apiKey: options.apiKey ?? '',
    defaultOrg,
    alertOptions: options.alertOptions
  });

  registerUiRoutes(app, {
    ledger,
    apiKey: options.apiKey ?? '',
    defaultOrg
  });

  if (ownsLedger) {
    app.addHook('onClose', async () => {
      ledger.close();
    });
  }

  return { app, ledger, canceller };
}
