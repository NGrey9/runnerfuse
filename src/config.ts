import { resolve } from 'node:path';

export interface RunnerFuseConfig {
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
  readonly githubWebhookSecret: string;
  readonly githubToken: string;
  readonly apiKey: string;
  readonly polarWebhookSecret: string;
  readonly defaultOrg: string;
  readonly logLevel: 'info' | 'warn' | 'error' | 'silent';
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RunnerFuseConfig {
  const port = Number.parseInt(env.PORT ?? '3080', 10);
  const logLevelRaw = (env.LOG_LEVEL ?? 'info').toLowerCase();
  const logLevel =
    logLevelRaw === 'warn' || logLevelRaw === 'error' || logLevelRaw === 'silent'
      ? logLevelRaw
      : 'info';

  return {
    host: env.HOST ?? '127.0.0.1',
    port: Number.isFinite(port) && port >= 0 && port <= 65535 ? port : 3080,
    databasePath: env.DATABASE_PATH ? resolve(env.DATABASE_PATH) : resolve('./data/runnerfuse.sqlite'),
    githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET ?? '',
    githubToken: env.GITHUB_APP_TOKEN ?? env.GITHUB_TOKEN ?? '',
    apiKey: env.RUNNERFUSE_API_KEY ?? '',
    polarWebhookSecret: env.POLAR_WEBHOOK_SECRET ?? '',
    defaultOrg: env.DEFAULT_ORG ?? 'default-org',
    logLevel
  };
}
