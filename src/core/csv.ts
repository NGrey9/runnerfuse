import { formatMicroCentsUsd, microCentsToCents } from './pricing.js';
import type { WorkflowRunRecord } from './types.js';

/**
 * Leading characters that spreadsheet engines (Excel, LibreOffice Calc, Google Sheets)
 * can interpret as formulas / DDE commands — including when preceded by ASCII whitespace.
 */
const FORMULA_TRIGGER_RE = /^[\s]*[=+\-@\t\r\n]/;

/**
 * Neutralizes CSV Formula Injection (DDE / spreadsheet formula execution) and applies RFC 4180 quoting.
 */
export function sanitizeCsvCell(value: string | number | bigint | boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }

  let text = String(value);

  // Neutralize leading control chars or spreadsheet formula prefixes (=, +, -, @, tab, CR, LF)
  if (text.length > 0 && (FORMULA_TRIGGER_RE.test(text) || /^[\t\r\n]/.test(text))) {
    text = `'${text}`;
  }

  // Replace raw CR/LF inside cells with escaped spaces to prevent record-splitting injection
  text = text.replace(/\r\n|\r|\n/g, ' ');

  // Quote if contains comma, double-quote, leading/trailing whitespace, or formula neutralization apostrophe
  if (text.includes(',') || text.includes('"') || text.startsWith("'") || /^\s|\s$/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }

  return text;
}

/**
 * Sanitizes a filename fragment for HTTP Content-Disposition headers to prevent
 * header injection (CRLF), path traversal, and parameter smuggling.
 */
export function sanitizeFilenameSegment(raw: string, fallback = 'export'): string {
  const cleaned = raw
    .replace(/[\r\n\t\0]/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Builds a strict RFC 6266 Content-Disposition attachment header.
 */
export function buildSafeContentDisposition(org: string, dateIso: string): string {
  const safeOrg = sanitizeFilenameSegment(org, 'org');
  const safeDate = sanitizeFilenameSegment(dateIso.slice(0, 10), 'ledger');
  const filename = `runnerfuse-${safeOrg}-${safeDate}.csv`;
  return `attachment; filename="${filename}"`;
}

export const FINOPS_CSV_HEADERS = [
  'org',
  'repo',
  'run_id',
  'run_attempt',
  'workflow_name',
  'branch',
  'actor',
  'actor_category',
  'event_trigger',
  'status',
  'conclusion',
  'job_count',
  'runner_os',
  'billable_minutes',
  'cost_micro_cents',
  'cost_cents',
  'cost_usd',
  'created_at',
  'completed_at'
] as const;

/**
 * Generates an RFC 4180 FinOps CSV report with full formula-injection protection.
 */
export function exportFinOpsCsv(runs: readonly WorkflowRunRecord[]): string {
  const lines: string[] = [FINOPS_CSV_HEADERS.join(',')];

  for (const run of runs) {
    const costCents = microCentsToCents(run.effectiveCostMicroCents);
    const costUsd = formatMicroCentsUsd(run.effectiveCostMicroCents, 4, false);
    const row = [
      run.org,
      run.repoFullName,
      run.runId,
      run.runAttempt,
      run.workflowName,
      run.headBranch,
      run.actor,
      run.actorCategory,
      run.eventTrigger,
      run.status,
      run.conclusion ?? '',
      run.jobCount,
      run.runnerOsSummary,
      run.billableMinutes.toString(),
      run.effectiveCostMicroCents.toString(),
      costCents.toString(),
      costUsd,
      run.createdAt,
      run.completedAt ?? ''
    ].map(sanitizeCsvCell);

    lines.push(row.join(','));
  }

  return `${lines.join('\r\n')}\r\n`;
}
