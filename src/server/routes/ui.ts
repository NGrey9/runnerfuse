import type { FastifyInstance } from 'fastify';
import { isOverrideActive, resolveEffectiveCircuitState } from '../../core/breaker.js';
import type { FinOpsLedger } from '../../core/ledger.js';
import { formatCentsUsd, formatMicroCentsUsd } from '../../core/pricing.js';
import { assertSafeGitHubSegment, GitHubSecurityError } from '../../github/canceller.js';
import { authorizeApiRequest } from '../../security/auth.js';
import { PLAN_ENTITLEMENTS } from '../../security/billing.js';
import { escapeHtml, redactWebhookUrl, STRICT_DASHBOARD_CSP } from '../../security/html.js';

export interface UiRoutesDeps {
  readonly ledger: FinOpsLedger;
  readonly apiKey: string;
  readonly defaultOrg: string;
}

const DASHBOARD_CSS = `:root {
  --bg: #0b1120;
  --panel: #111827;
  --panel-border: #1f2937;
  --text: #f3f4f6;
  --muted: #9ca3af;
  --accent: #38bdf8;
  --ok: #22c55e;
  --warn: #f59e0b;
  --danger: #ef4444;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
}
header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 1.25rem 2rem;
  border-bottom: 1px solid var(--panel-border);
  background: #0f172a;
}
.brand { font-weight: 700; font-size: 1.25rem; letter-spacing: -0.02em; }
.brand span { color: var(--accent); }
.badge {
  display: inline-block;
  padding: 0.2rem 0.6rem;
  border-radius: 999px;
  font-size: 0.78rem;
  font-weight: 600;
  font-family: var(--mono);
  background: #1e293b;
  color: var(--accent);
}
.badge-open { background: rgba(239,68,68,0.18); color: #fca5a5; }
.badge-half { background: rgba(245,158,11,0.18); color: #fcd34d; }
.badge-closed { background: rgba(34,197,94,0.18); color: #86efac; }
.badge-ai { background: rgba(168,85,247,0.2); color: #d8b4fe; }
main { max-width: 1200px; margin: 0 auto; padding: 1.5rem 2rem 3rem; }
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 1rem;
  margin-bottom: 1.5rem;
}
.card {
  background: var(--panel);
  border: 1px solid var(--panel-border);
  border-radius: 0.75rem;
  padding: 1.1rem 1.25rem;
}
.card h2 {
  margin: 0 0 0.75rem;
  font-size: 1rem;
  color: var(--text);
}
.metric-label { font-size: 0.8rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.metric-value { font-size: 1.65rem; font-weight: 700; font-family: var(--mono); margin-top: 0.25rem; }
.metric-sub { font-size: 0.82rem; color: var(--muted); margin-top: 0.2rem; }
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  align-items: center;
  margin-bottom: 1.25rem;
}
input, select, button {
  background: #0f172a;
  color: var(--text);
  border: 1px solid #334155;
  border-radius: 0.45rem;
  padding: 0.45rem 0.75rem;
  font-size: 0.88rem;
}
button {
  cursor: pointer;
  background: #0284c7;
  border-color: #0284c7;
  font-weight: 600;
}
button.secondary { background: #1e293b; border-color: #334155; }
button.danger { background: #dc2626; border-color: #dc2626; }
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.86rem;
}
th, td {
  text-align: left;
  padding: 0.6rem 0.7rem;
  border-bottom: 1px solid var(--panel-border);
  vertical-align: top;
}
th { color: var(--muted); font-weight: 600; font-size: 0.78rem; text-transform: uppercase; }
code { font-family: var(--mono); font-size: 0.82rem; }
.table-wrap { overflow-x: auto; }
.section { margin-bottom: 1.5rem; }
.form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 0.85rem;
  margin-bottom: 0.9rem;
}
label { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.82rem; color: var(--muted); }
#status-banner {
  padding: 0.65rem 1rem;
  border-radius: 0.5rem;
  margin-bottom: 1rem;
  display: none;
  font-size: 0.88rem;
}
#status-banner.show { display: block; }
#status-banner.ok { background: rgba(34,197,94,0.15); border: 1px solid #22c55e; color: #bbf7d0; }
#status-banner.err { background: rgba(239,68,68,0.15); border: 1px solid #ef4444; color: #fecaca; }
`;

const DASHBOARD_JS = `'use strict';
(function () {
  var root = document.getElementById('rf-app');
  if (!root) return;
  var org = root.getAttribute('data-org') || 'default-org';
  var banner = document.getElementById('status-banner');
  var apiKeyInput = document.getElementById('rf-api-key');

  function showStatus(message, isError) {
    if (!banner) return;
    banner.textContent = message;
    banner.className = isError ? 'show err' : 'show ok';
  }

  function buildHeaders(withJson) {
    var headers = {};
    if (withJson) headers['Content-Type'] = 'application/json';
    var key = apiKeyInput ? apiKeyInput.value.trim() : '';
    if (key) headers['Authorization'] = 'Bearer ' + key;
    return headers;
  }

  var authForm = document.getElementById('rf-auth-form');
  if (authForm) {
    authForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var key = apiKeyInput ? apiKeyInput.value.trim() : '';
      if (!key) {
        showStatus('Please enter a valid Admin API key.', true);
        return;
      }
      fetch('/api/dashboard?org=' + encodeURIComponent(org), {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + key }
      })
        .then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
        .then(function (result) {
          if (!result.data.ok) {
            showStatus('Authentication failed (' + result.status + '): ' + (result.data.error || 'Unauthorized'), true);
            return;
          }
          showStatus('Authenticated for org ' + result.data.org + '. Daily spend: ' + result.data.spend.dailyUsd, false);
          var container = document.getElementById('rf-live-summary');
          if (container) {
            while (container.firstChild) container.removeChild(container.firstChild);
            var pre = document.createElement('pre');
            pre.textContent = JSON.stringify(
              {
                org: result.data.org,
                plan: result.data.policy.planLabel,
                mode: result.data.policy.mode,
                spend: result.data.spend,
                circuits: result.data.circuits.length,
                recentRuns: result.data.runs.length
              },
              null,
              2
            );
            container.appendChild(pre);
          }
        })
        .catch(function (err) {
          showStatus('Network error: ' + String(err), true);
        });
    });
  }

  var policyForm = document.getElementById('rf-policy-form');
  if (policyForm) {
    policyForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var payload = {
        mode: document.getElementById('rf-mode').value,
        dailyBudgetCents: Number(document.getElementById('rf-daily-cents').value),
        monthlyBudgetCents: Number(document.getElementById('rf-monthly-cents').value),
        rapidRerunThreshold: Number(document.getElementById('rf-rerun-threshold').value),
        maxMatrixJobs: Number(document.getElementById('rf-max-matrix').value),
        allowMacosRunners: document.getElementById('rf-allow-macos').value === 'true',
        cooldownMinutes: Number(document.getElementById('rf-cooldown').value)
      };

      fetch('/api/org/policy?org=' + encodeURIComponent(org), {
        method: 'PUT',
        headers: buildHeaders(true),
        body: JSON.stringify(payload)
      })
        .then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
        .then(function (result) {
          if (!result.data.ok) {
            showStatus('Policy update failed (' + result.status + '): ' + (result.data.error || 'Unknown error'), true);
            return;
          }
          showStatus('Policy saved for ' + org + '. Mode: ' + result.data.policy.mode, false);
        })
        .catch(function (err) {
          showStatus('Network error: ' + String(err), true);
        });
    });
  }

  var resetButtons = document.querySelectorAll('.rf-btn-reset');
  resetButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var repo = btn.getAttribute('data-repo') || '';
      var scope = btn.getAttribute('data-scope') || 'repo';
      fetch('/api/circuit/reset?org=' + encodeURIComponent(org), {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ repo: repo, scopeKey: scope, reason: 'Dashboard manual reset' })
      })
        .then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
        .then(function (result) {
          if (!result.data.ok) {
            showStatus('Reset failed (' + result.status + '): ' + (result.data.error || 'Unknown error'), true);
            return;
          }
          showStatus('Circuit reset to CLOSED for ' + repo + ' (' + scope + '). Reload to refresh.', false);
        })
        .catch(function (err) { showStatus('Network error: ' + String(err), true); });
    });
  });

  var overrideButtons = document.querySelectorAll('.rf-btn-override');
  overrideButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var repo = btn.getAttribute('data-repo') || '';
      var scope = btn.getAttribute('data-scope') || 'repo';
      fetch('/api/circuit/override?org=' + encodeURIComponent(org), {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ repo: repo, scopeKey: scope, durationMinutes: 60, reason: 'Dashboard 60m override' })
      })
        .then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
        .then(function (result) {
          if (!result.data.ok) {
            showStatus('Override failed (' + result.status + '): ' + (result.data.error || 'Unknown error'), true);
            return;
          }
          showStatus('Granted 60-minute manual override for ' + repo + ' (' + scope + ').', false);
        })
        .catch(function (err) { showStatus('Network error: ' + String(err), true); });
    });
  });

  var exportBtn = document.getElementById('rf-export-csv');
  if (exportBtn) {
    exportBtn.addEventListener('click', function () {
      fetch('/api/export/csv?org=' + encodeURIComponent(org), {
        method: 'GET',
        headers: buildHeaders(false)
      })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.blob();
        })
        .then(function (blob) {
          var url = URL.createObjectURL(blob);
          var link = document.createElement('a');
          link.href = url;
          link.download = 'runnerfuse-' + org + '.csv';
          document.body.appendChild(link);
          link.click();
          link.remove();
          URL.revokeObjectURL(url);
          showStatus('Exported FinOps CSV ledger safely.', false);
        })
        .catch(function (err) {
          showStatus('CSV export failed: ' + String(err), true);
        });
    });
  }
})();
`;

export function registerUiRoutes(app: FastifyInstance, deps: UiRoutesDeps): void {
  const { ledger, apiKey, defaultOrg } = deps;

  app.get('/assets/dashboard.css', async (_request, reply) => {
    return reply
      .code(200)
      .header('Content-Type', 'text/css; charset=utf-8')
      .header('Cache-Control', 'public, max-age=300')
      .send(DASHBOARD_CSS);
  });

  app.get('/assets/dashboard.js', async (_request, reply) => {
    return reply
      .code(200)
      .header('Content-Type', 'application/javascript; charset=utf-8')
      .header('Cache-Control', 'public, max-age=300')
      .send(DASHBOARD_JS);
  });

  app.get('/', async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    let org = defaultOrg;
    if (query.org !== undefined && query.org !== null && String(query.org).trim() !== '') {
      if (typeof query.org !== 'string') {
        return reply.code(400).send({ ok: false, error: 'Invalid org query parameter.' });
      }
      try {
        org = assertSafeGitHubSegment(query.org.trim(), 'owner');
      } catch (err) {
        return reply.code(400).send({
          ok: false,
          error: err instanceof GitHubSecurityError ? err.message : 'Invalid org slug.'
        });
      }
    }

    // Fail-closed authentication gate when apiKey is configured:
    // NEVER read org telemetry or touch SQLite for unauthenticated requests!
    if (!authorizeApiRequest(request, apiKey)) {
      const lockedHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>RunnerFuse — Authentication Required</title>
  <link rel="stylesheet" href="/assets/dashboard.css">
</head>
<body>
  <div id="rf-app" data-org="${escapeHtml(org)}">
    <header>
      <div class="brand">Runner<span>Fuse</span> <span class="badge">Auth Required</span></div>
    </header>
    <main>
      <div id="status-banner" role="status" aria-live="polite"></div>
      <section class="card section">
        <h2>Admin API Key Required</h2>
        <p>Provide a valid <code>Authorization: Bearer &lt;key&gt;</code> or <code>X-RunnerFuse-Api-Key</code> header to view organization telemetry and FinOps ledgers.</p>
        <form id="rf-auth-form">
          <div class="form-grid">
            <label>Admin API Key
              <input id="rf-api-key" type="password" placeholder="rf_live_..." autocomplete="off" required>
            </label>
          </div>
          <button type="submit">Authenticate &amp; Load Dashboard</button>
        </form>
        <div id="rf-live-summary"></div>
      </section>
    </main>
  </div>
  <script src="/assets/dashboard.js" defer></script>
</body>
</html>`;

      return reply
        .code(401)
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Content-Security-Policy', STRICT_DASHBOARD_CSP)
        .header('X-Content-Type-Options', 'nosniff')
        .header('X-Frame-Options', 'DENY')
        .header('Referrer-Policy', 'no-referrer')
        .header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()')
        .header('Cache-Control', 'no-store')
        .send(lockedHtml);
    }

    const now = new Date();
    const nowMs = now.getTime();

    // Read-only policy lookup: HTTP GET must NEVER write new rows into org_policies
    const policy = ledger.getOrgPolicyOrDefault(org);
    const spend = ledger.getSpendSummary(org, now);
    const circuits = ledger.listCircuitStates(org);
    const runs = ledger.listRecentRuns(org, 30);
    const auditLogs = ledger.listAuditLogs(org, 20);
    const openCircuitsCount = circuits.filter(
      (c) => resolveEffectiveCircuitState(c, nowMs) === 'OPEN'
    ).length;

    const circuitRowsHtml =
      circuits.length === 0
        ? '<tr><td colspan="6">No tripped circuits recorded. All workflows operating cleanly.</td></tr>'
        : circuits
            .map((c) => {
              const eff = resolveEffectiveCircuitState(c, nowMs);
              const badgeClass =
                eff === 'OPEN' ? 'badge-open' : eff === 'HALF_OPEN' ? 'badge-half' : 'badge-closed';
              const overrideBadge = isOverrideActive(c, nowMs)
                ? ` <span class="badge">OVERRIDE until ${escapeHtml(c.overrideUntil)}</span>`
                : '';
              return `<tr>
                <td><code>${escapeHtml(c.repoFullName)}</code></td>
                <td><code>${escapeHtml(c.scopeKey)}</code></td>
                <td><span class="badge ${badgeClass}">${escapeHtml(eff)}</span>${overrideBadge}</td>
                <td><code>${escapeHtml(c.ruleCode ?? 'NONE')}</code></td>
                <td>${escapeHtml(c.tripReason ?? 'Healthy')}</td>
                <td>
                  <button type="button" class="secondary rf-btn-reset" data-repo="${escapeHtml(c.repoFullName)}" data-scope="${escapeHtml(c.scopeKey)}">Reset</button>
                  <button type="button" class="secondary rf-btn-override" data-repo="${escapeHtml(c.repoFullName)}" data-scope="${escapeHtml(c.scopeKey)}">Override 60m</button>
                </td>
              </tr>`;
            })
            .join('\n');

    const runRowsHtml =
      runs.length === 0
        ? '<tr><td colspan="8">No GitHub Actions runs ingested yet. Send a signed webhook to <code>/webhooks/github</code>.</td></tr>'
        : runs
            .map((r) => {
              const aiBadge =
                r.actorCategory === 'ai_agent' || r.actorCategory === 'automation_bot'
                  ? ` <span class="badge badge-ai">${escapeHtml(r.actorCategory)}</span>`
                  : '';
              return `<tr>
                <td><code>#${escapeHtml(r.runId)}</code> (a${escapeHtml(r.runAttempt)})</td>
                <td><code>${escapeHtml(r.repoFullName)}</code></td>
                <td>${escapeHtml(r.workflowName)}</td>
                <td><code>${escapeHtml(r.headBranch)}</code></td>
                <td>${escapeHtml(r.actor)}${aiBadge}</td>
                <td>${escapeHtml(r.status)}${r.conclusion ? ` / ${escapeHtml(r.conclusion)}` : ''}</td>
                <td>${escapeHtml(r.billableMinutes.toString())}m (${escapeHtml(r.runnerOsSummary)})</td>
                <td><code>${escapeHtml(formatMicroCentsUsd(r.effectiveCostMicroCents, 4))}</code></td>
              </tr>`;
            })
            .join('\n');

    const auditRowsHtml =
      auditLogs.length === 0
        ? '<tr><td colspan="5">No audit entries yet.</td></tr>'
        : auditLogs
            .map(
              (a) => `<tr>
                <td><code>${escapeHtml(a.timestamp)}</code></td>
                <td><code>${escapeHtml(a.eventType)}</code></td>
                <td><code>${escapeHtml(a.repoFullName ?? '-')}</code></td>
                <td><code>${escapeHtml(a.ruleCode ?? '-')}</code></td>
                <td><code>${escapeHtml(a.entryHash.slice(0, 16))}...</code></td>
              </tr>`
            )
            .join('\n');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>RunnerFuse — AI-Agent CI Circuit Breaker &amp; FinOps Ledger</title>
  <link rel="stylesheet" href="/assets/dashboard.css">
</head>
<body>
  <div id="rf-app" data-org="${escapeHtml(org)}">
    <header>
      <div class="brand">Runner<span>Fuse</span> <span class="badge">CI Circuit Breaker</span></div>
      <div>
        <span class="badge">Org: ${escapeHtml(org)}</span>
        <span class="badge">${escapeHtml(PLAN_ENTITLEMENTS[policy.plan].label)}</span>
        <span class="badge">Mode: ${escapeHtml(policy.mode)}</span>
      </div>
    </header>
    <main>
      <div id="status-banner" role="status" aria-live="polite"></div>

      <div class="toolbar">
        <label>
          Admin API Key (for live controls)
          <input id="rf-api-key" type="password" placeholder="Optional if auth disabled" autocomplete="off">
        </label>
        <button id="rf-export-csv" type="button" class="secondary">Export FinOps CSV</button>
      </div>

      <section class="grid">
        <div class="card">
          <div class="metric-label">Daily Spend (UTC)</div>
          <div class="metric-value">${escapeHtml(spend.dailyUsd)}</div>
          <div class="metric-sub">Cap: ${escapeHtml(formatCentsUsd(policy.dailyBudgetCents))} (${escapeHtml(spend.totalRunsToday)} runs today)</div>
        </div>
        <div class="card">
          <div class="metric-label">Monthly Spend (UTC)</div>
          <div class="metric-value">${escapeHtml(spend.monthlyUsd)}</div>
          <div class="metric-sub">Cap: ${escapeHtml(formatCentsUsd(policy.monthlyBudgetCents))} (${escapeHtml(spend.totalRunsMonth)} runs)</div>
        </div>
        <div class="card">
          <div class="metric-label">AI Agent / Bot Spend (Month)</div>
          <div class="metric-value">${escapeHtml(spend.aiAgentSpendUsdMonth)}</div>
          <div class="metric-sub">${escapeHtml(spend.aiAgentRunsMonth)} AI/bot runs tracked</div>
        </div>
        <div class="card">
          <div class="metric-label">Open Circuit Breakers</div>
          <div class="metric-value">${escapeHtml(openCircuitsCount)}</div>
          <div class="metric-sub">Alert webhook: ${escapeHtml(redactWebhookUrl(policy.alertWebhookUrl))}</div>
        </div>
      </section>

      <section class="card section">
        <h2>Circuit Breaker Policy Guardrails</h2>
        <form id="rf-policy-form">
          <div class="form-grid">
            <label>Enforcement Mode
              <select id="rf-mode">
                <option value="active_kill"${policy.mode === 'active_kill' ? ' selected' : ''}>Active Kill (Auto-Cancel)</option>
                <option value="dry_run"${policy.mode === 'dry_run' ? ' selected' : ''}>Dry-Run (Alert Only)</option>
              </select>
            </label>
            <label>Daily Budget Cap (cents)
              <input id="rf-daily-cents" type="number" min="100" value="${escapeHtml(policy.dailyBudgetCents)}">
            </label>
            <label>Monthly Budget Cap (cents)
              <input id="rf-monthly-cents" type="number" min="100" value="${escapeHtml(policy.monthlyBudgetCents)}">
            </label>
            <label>Rapid Re-Run Threshold
              <input id="rf-rerun-threshold" type="number" min="2" value="${escapeHtml(policy.rapidRerunThreshold)}">
            </label>
            <label>Max Matrix Jobs
              <input id="rf-max-matrix" type="number" min="1" value="${escapeHtml(policy.maxMatrixJobs)}">
            </label>
            <label>Allow macOS Runners
              <select id="rf-allow-macos">
                <option value="true"${policy.allowMacosRunners ? ' selected' : ''}>Allowed</option>
                <option value="false"${!policy.allowMacosRunners ? ' selected' : ''}>Blocked (10x guard)</option>
              </select>
            </label>
            <label>Cooldown (minutes)
              <input id="rf-cooldown" type="number" min="1" value="${escapeHtml(policy.cooldownMinutes)}">
            </label>
          </div>
          <button type="submit">Save Policy Guardrails</button>
        </form>
      </section>

      <section class="card section">
        <h2>Circuit Breaker States</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Repository</th>
                <th>Scope</th>
                <th>State</th>
                <th>Rule</th>
                <th>Reason</th>
                <th>Operator Actions</th>
              </tr>
            </thead>
            <tbody>${circuitRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <section class="card section">
        <h2>Recent Workflow Runs &amp; FinOps Cost Ledger</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Repository</th>
                <th>Workflow</th>
                <th>Branch</th>
                <th>Actor</th>
                <th>Status</th>
                <th>Billable Min</th>
                <th>Cost (USD)</th>
              </tr>
            </thead>
            <tbody>${runRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <section class="card section">
        <h2>Immutable Audit Log (SHA-256 Hash Chain)</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Event</th>
                <th>Repository</th>
                <th>Rule</th>
                <th>Chain Hash</th>
              </tr>
            </thead>
            <tbody>${auditRowsHtml}</tbody>
          </table>
        </div>
      </section>
    </main>
  </div>
  <script src="/assets/dashboard.js" defer></script>
</body>
</html>`;

    return reply
      .code(200)
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Content-Security-Policy', STRICT_DASHBOARD_CSP)
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Frame-Options', 'DENY')
      .header('Referrer-Policy', 'no-referrer')
      .header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()')
      .send(html);
  });
}
