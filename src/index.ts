import { fileURLToPath } from 'node:url';
import { loadConfigFromEnv } from './config.js';
import { createRunnerFuseServer } from './server/app.js';

export * from './config.js';
export * from './core/breaker.js';
export * from './core/csv.js';
export * from './core/ledger.js';
export * from './core/linter.js';
export * from './core/pricing.js';
export * from './core/types.js';
export * from './github/alerts.js';
export * from './github/canceller.js';
export * from './github/hmac.js';
export * from './security/auth.js';
export * from './security/billing.js';
export * from './security/html.js';
export * from './security/ssrf.js';
export * from './server/app.js';

async function main(): Promise<void> {
  const config = loadConfigFromEnv();
  const { app } = createRunnerFuseServer({
    databasePath: config.databasePath,
    githubWebhookSecret: config.githubWebhookSecret,
    githubToken: config.githubToken,
    apiKey: config.apiKey,
    polarWebhookSecret: config.polarWebhookSecret,
    defaultOrg: config.defaultOrg,
    logLevel: config.logLevel
  });

  const address = await app.listen({ host: config.host, port: config.port });
  console.log(`RunnerFuse listening on ${address} (SQLite WAL: ${config.databasePath})`);
}

const isDirectExecution =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution) {
  main().catch((err) => {
    console.error('RunnerFuse fatal startup error:', err);
    process.exit(1);
  });
}
