import type { AlertProvider, BreakerRuleCode, EnforcementMode } from '../core/types.js';
import {
  safeFetchWithSsrfGuard,
  SsrfBlockedError,
  type SsrfValidationOptions
} from '../security/ssrf.js';

export interface AlertPayload {
  readonly org: string;
  readonly repoFullName: string;
  readonly workflowName: string;
  readonly branch: string;
  readonly actor: string;
  readonly runId?: number | null;
  readonly ruleCode: BreakerRuleCode;
  readonly severity: 'warning' | 'critical';
  readonly mode: EnforcementMode;
  readonly cancelled: boolean;
  readonly summary: string;
  readonly dailySpendUsd: string;
  readonly monthlySpendUsd: string;
}

export interface AlertDeliveryResult {
  readonly sent: boolean;
  readonly blockedBySsrf: boolean;
  readonly statusCode: number | null;
  readonly error?: string;
}

export function formatAlertBody(provider: AlertProvider, alert: AlertPayload): string {
  const modeTag = alert.mode === 'dry_run' ? '[DRY-RUN]' : alert.cancelled ? '[RUN CANCELLED]' : '[ALERT]';
  const headline = `RunnerFuse ${modeTag} ${alert.ruleCode} on ${alert.repoFullName}`;

  if (provider === 'slack') {
    return JSON.stringify({
      text: `${headline} — ${alert.summary}`,
      blocks: [
        {
          type: 'header',
          text: { type: 'plain_text', text: headline.slice(0, 150) }
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: [
              `*Repository:* \`${alert.repoFullName}\``,
              `*Workflow / Branch:* \`${alert.workflowName}\` (\`${alert.branch}\`)`,
              `*Actor:* \`${alert.actor}\``,
              alert.runId ? `*Run ID:* \`#${alert.runId}\`` : null,
              `*Spend (Today / Month):* \`${alert.dailySpendUsd}\` / \`${alert.monthlySpendUsd}\``,
              `*Detail:* ${alert.summary}`
            ]
              .filter(Boolean)
              .join('\n')
          }
        }
      ]
    });
  }

  if (provider === 'discord') {
    return JSON.stringify({
      content: `**${headline}**`,
      embeds: [
        {
          title: headline.slice(0, 250),
          description: alert.summary.slice(0, 1800),
          color: alert.severity === 'critical' ? 0xdc2626 : 0xd97706,
          fields: [
            { name: 'Repository', value: alert.repoFullName, inline: true },
            { name: 'Workflow', value: alert.workflowName, inline: true },
            { name: 'Branch', value: alert.branch, inline: true },
            { name: 'Actor', value: alert.actor, inline: true },
            { name: 'Daily / Monthly Spend', value: `${alert.dailySpendUsd} / ${alert.monthlySpendUsd}`, inline: true }
          ]
        }
      ]
    });
  }

  return JSON.stringify({
    source: 'runnerfuse',
    timestamp: new Date().toISOString(),
    ...alert
  });
}

export interface SendAlertOptions extends SsrfValidationOptions {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Dispatches Slack / Discord / Generic JSON webhook alert strictly guarded by SSRF protection.
 */
export async function sendWebhookAlert(
  webhookUrl: string,
  provider: AlertProvider,
  alert: AlertPayload,
  options: SendAlertOptions = {}
): Promise<AlertDeliveryResult> {
  const body = formatAlertBody(provider, alert);

  try {
    const response = await safeFetchWithSsrfGuard(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'RunnerFuse-AlertEngine/1.0'
      },
      body,
      timeoutMs: options.timeoutMs ?? 5000,
      allowValidatedRedirects: false,
      allowHttpForTests: options.allowHttpForTests,
      allowLoopbackHostsForTests: options.allowLoopbackHostsForTests,
      dnsResolver: options.dnsResolver,
      fetchImpl: options.fetchImpl
    });

    const ok = response.status >= 200 && response.status < 300;
    return {
      sent: ok,
      blockedBySsrf: false,
      statusCode: response.status,
      error: ok ? undefined : `Webhook returned HTTP ${response.status}`
    };
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return {
        sent: false,
        blockedBySsrf: true,
        statusCode: null,
        error: err.message
      };
    }
    return {
      sent: false,
      blockedBySsrf: false,
      statusCode: null,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
