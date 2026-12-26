import type { BreakerRuleCode, EnforcementMode } from '../core/types.js';

export const GITHUB_API_ORIGIN = 'https://api.github.com';

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_SHA_RE = /^[0-9a-f]{7,40}$/i;

export class GitHubSecurityError extends Error {
  public readonly code = 'GITHUB_SECURITY_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'GitHubSecurityError';
  }
}

/**
 * Validates a GitHub owner or repository path segment against path traversal,
 * SSRF host confusion, query/fragment injection, and control chars.
 */
export function assertSafeGitHubSegment(segment: string, fieldName: 'owner' | 'repo'): string {
  if (
    typeof segment !== 'string' ||
    segment.length === 0 ||
    segment.length > 100 ||
    segment === '.' ||
    segment === '..' ||
    !SAFE_SEGMENT_RE.test(segment)
  ) {
    throw new GitHubSecurityError(
      `Invalid GitHub ${fieldName} identifier. Allowed pattern: ^[A-Za-z0-9._-]+$ (excluding "." and "..", max 100 chars).`
    );
  }
  return segment;
}

/**
 * Parses and strictly validates a "owner/repo" full repository name.
 */
export function parseSafeRepoFullName(fullName: string): { owner: string; repo: string } {
  if (typeof fullName !== 'string') {
    throw new GitHubSecurityError('Repository full_name must be a string.');
  }
  const parts = fullName.split('/');
  if (parts.length !== 2) {
    throw new GitHubSecurityError('Invalid repository full_name. Expected "owner/repo".');
  }
  const owner = assertSafeGitHubSegment(parts[0]!, 'owner');
  const repo = assertSafeGitHubSegment(parts[1]!, 'repo');
  return { owner, repo };
}

export function assertSafePositiveInt(value: number, fieldName: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new GitHubSecurityError(`Invalid ${fieldName}: must be a positive safe integer.`);
  }
  return value;
}

export function assertSafeCommitSha(sha: string): string {
  if (typeof sha !== 'string' || !SAFE_SHA_RE.test(sha)) {
    throw new GitHubSecurityError('Invalid commit SHA. Expected 7-40 hex characters.');
  }
  return sha;
}

export interface GitHubCancellerOptions {
  readonly token: string;
  /** Hardcoded to https://api.github.com in production. Custom URL rejected unless allowCustomBaseUrlForTests=true. */
  readonly apiBaseUrl?: string;
  readonly allowCustomBaseUrlForTests?: boolean;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface CancelRunRequest {
  readonly owner: string;
  readonly repo: string;
  readonly runId: number;
  readonly mode: EnforcementMode;
  readonly ruleCode: BreakerRuleCode;
  readonly reason: string;
  readonly dailySpendUsd: string;
  readonly workflowName: string;
  readonly branch: string;
  readonly actor: string;
  readonly prNumber?: number | null;
  readonly commitSha?: string | null;
  readonly commentOnCancel?: boolean;
}

export interface CancelRunResult {
  readonly mode: EnforcementMode;
  readonly cancelled: boolean;
  readonly dryRun: boolean;
  readonly httpStatus: number | null;
  readonly commentPosted: boolean;
  readonly commentTarget: 'pr' | 'commit' | null;
  readonly error?: string;
}

/**
 * Safe GitHub Actions Canceller & Commit/PR Commenter.
 * Locks target host strictly to https://api.github.com (preventing SSRF/token leakage),
 * validates owner/repo segments with ^[A-Za-z0-9._-]+$, disables HTTP redirects,
 * and supports Dry-Run vs Active Kill modes.
 */
export class SafeGitHubCanceller {
  private readonly token: string;
  private readonly apiOrigin: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: GitHubCancellerOptions) {
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.fetchFn = options.fetchImpl ?? fetch;

    const requestedBase = options.apiBaseUrl ?? GITHUB_API_ORIGIN;
    let parsed: URL;
    try {
      parsed = new URL(requestedBase);
    } catch {
      throw new GitHubSecurityError('Invalid GitHub API base URL.');
    }

    if (parsed.origin !== GITHUB_API_ORIGIN) {
      if (!options.allowCustomBaseUrlForTests) {
        throw new GitHubSecurityError(
          `GitHub API host is locked to ${GITHUB_API_ORIGIN}. Refusing "${parsed.origin}".`
        );
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new GitHubSecurityError('Custom test base URL must use http or https.');
      }
    }

    this.apiOrigin = parsed.origin;
  }

  public buildCancelUrl(owner: string, repo: string, runId: number): URL {
    const safeOwner = assertSafeGitHubSegment(owner, 'owner');
    const safeRepo = assertSafeGitHubSegment(repo, 'repo');
    const safeRunId = assertSafePositiveInt(runId, 'runId');
    const url = new URL(`/repos/${safeOwner}/${safeRepo}/actions/runs/${safeRunId}/cancel`, this.apiOrigin);
    if (url.origin !== this.apiOrigin) {
      throw new GitHubSecurityError('Constructed URL escaped allowed GitHub API origin.');
    }
    return url;
  }

  public buildPrCommentUrl(owner: string, repo: string, prNumber: number): URL {
    const safeOwner = assertSafeGitHubSegment(owner, 'owner');
    const safeRepo = assertSafeGitHubSegment(repo, 'repo');
    const safePr = assertSafePositiveInt(prNumber, 'prNumber');
    const url = new URL(`/repos/${safeOwner}/${safeRepo}/issues/${safePr}/comments`, this.apiOrigin);
    if (url.origin !== this.apiOrigin) {
      throw new GitHubSecurityError('Constructed PR comment URL escaped allowed GitHub API origin.');
    }
    return url;
  }

  public buildCommitCommentUrl(owner: string, repo: string, commitSha: string): URL {
    const safeOwner = assertSafeGitHubSegment(owner, 'owner');
    const safeRepo = assertSafeGitHubSegment(repo, 'repo');
    const safeSha = assertSafeCommitSha(commitSha);
    const url = new URL(`/repos/${safeOwner}/${safeRepo}/commits/${safeSha}/comments`, this.apiOrigin);
    if (url.origin !== this.apiOrigin) {
      throw new GitHubSecurityError('Constructed commit comment URL escaped allowed GitHub API origin.');
    }
    return url;
  }

  public formatCancellationComment(req: CancelRunRequest): string {
    return [
      '### RunnerFuse Circuit Breaker Triggered',
      '',
      `- **Rule:** \`${req.ruleCode}\``,
      `- **Workflow / Branch:** \`${req.workflowName}\` on \`${req.branch}\``,
      `- **Actor:** \`${req.actor}\``,
      `- **Cancelled Run ID:** \`#${req.runId}\``,
      `- **Estimated Org Spend Today:** \`${req.dailySpendUsd}\``,
      `- **Reason:** ${req.reason}`,
      '',
      '> Automated protection prevented an AI-agent / CI loop from burning your GitHub Actions budget.',
      '> To resume immediately, use **Reset Circuit** or grant a time-boxed **Manual Override** in the RunnerFuse Dashboard.'
    ].join('\n');
  }

  public async executeCancel(req: CancelRunRequest): Promise<CancelRunResult> {
    // Always validate identifiers even in dry-run mode to catch injection early!
    const cancelUrl = this.buildCancelUrl(req.owner, req.repo, req.runId);

    if (req.mode === 'dry_run') {
      return {
        mode: 'dry_run',
        cancelled: false,
        dryRun: true,
        httpStatus: null,
        commentPosted: false,
        commentTarget: null
      };
    }

    if (!this.token) {
      return {
        mode: 'active_kill',
        cancelled: false,
        dryRun: false,
        httpStatus: null,
        commentPosted: false,
        commentTarget: null,
        error: 'GitHub token is not configured for active_kill cancellation.'
      };
    }

    const commonHeaders: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'RunnerFuse-CircuitBreaker/1.0'
    };

    let httpStatus: number | null = null;
    let cancelled = false;
    let error: string | undefined;

    try {
      const response = await this.fetchFn(cancelUrl.toString(), {
        method: 'POST',
        headers: commonHeaders,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      httpStatus = response.status;
      // GitHub returns 202 Accepted on successful cancel, or 409 Conflict if already completed/cancelling
      cancelled = response.status === 202 || response.status === 200;
      if (!cancelled) {
        const bodyText = (await response.text()).slice(0, 300);
        error = `GitHub cancel API returned HTTP ${response.status}: ${bodyText}`;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    let commentPosted = false;
    let commentTarget: 'pr' | 'commit' | null = null;

    if (req.commentOnCancel !== false && (cancelled || httpStatus === 409)) {
      const commentBody = this.formatCancellationComment(req);
      let commentUrl: URL | null = null;
      if (typeof req.prNumber === 'number' && Number.isSafeInteger(req.prNumber) && req.prNumber > 0) {
        commentUrl = this.buildPrCommentUrl(req.owner, req.repo, req.prNumber);
        commentTarget = 'pr';
      } else if (req.commitSha && SAFE_SHA_RE.test(req.commitSha)) {
        commentUrl = this.buildCommitCommentUrl(req.owner, req.repo, req.commitSha);
        commentTarget = 'commit';
      }

      if (commentUrl) {
        try {
          const commentRes = await this.fetchFn(commentUrl.toString(), {
            method: 'POST',
            headers: {
              ...commonHeaders,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ body: commentBody }),
            redirect: 'error',
            signal: AbortSignal.timeout(this.timeoutMs)
          });
          commentPosted = commentRes.status >= 200 && commentRes.status < 300;
        } catch {
          commentPosted = false;
        }
      }
    }

    return {
      mode: 'active_kill',
      cancelled,
      dryRun: false,
      httpStatus,
      commentPosted,
      commentTarget,
      error
    };
  }
}
