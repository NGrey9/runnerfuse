const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;'
};

/**
 * Escapes all HTML-significant characters for safe text/attribute interpolation (zero XSS).
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"'`]/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Redacts credentials and secret webhook paths before rendering URLs in UI/API responses.
 */
export function redactWebhookUrl(url: string | null | undefined): string {
  if (!url) return 'Not configured';
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/***`;
  } catch {
    return 'Configured (redacted)';
  }
}

/**
 * Strict Content-Security-Policy blocking all inline scripts, eval, inline event handlers, and framing.
 */
export const STRICT_DASHBOARD_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'"
].join('; ');
