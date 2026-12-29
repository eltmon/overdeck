/**
 * Server-rendered HTML pages. No JavaScript; inline CSS only (CSP `style-src 'unsafe-inline'`).
 * Every interpolated value goes through escapeHtml() (D-28).
 */
import { html } from './http.ts';

export const SESSION_VAULT_DOCS_URL = 'https://docs.overdeck.ai/configuration/session-vault';

/** D-13 wording, shown to any GitHub account that is neither the owner nor allowlisted. */
export const INVITE_ONLY_TEXT =
  'Overdeck accounts are invite-only right now. Everything local keeps working, and you can use your own git remote for Session Vault.';

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => ESCAPES[ch] ?? ch);
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; }
  .muted { opacity: 0.75; }
  .warn { color: #b45309; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 0.3rem 0.5rem; border-bottom: 1px solid #8884; vertical-align: top; }
  @media (max-width: 30rem) { th, td { padding-left: 0.25rem; padding-right: 0.25rem; } }
  form.inline { display: inline; }
  input, button { font: inherit; }
  a.button { display: inline-block; border: 1px solid #8888; border-radius: 0.4rem; padding: 0.4rem 0.9rem; color: inherit; text-decoration: none; }
`;

/** Full document. `title` is escaped here; `body` is HTML the caller already escaped. */
export function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Overdeck</title>
<style>${STYLE}</style>
</head>
<body>
${body}
</body>
</html>
`;
}

/** Plain message page; `message` is escaped. */
export function messagePage(status: number, title: string, message: string, extra?: HeadersInit): Response {
  return html(layout(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`), status, extra);
}

export function errorPage(status: number, message: string, title = 'Something went wrong'): Response {
  return messagePage(status, title, message);
}

const GITHUB_FAILED_TITLES = {
  limited: 'GitHub is limiting requests right now',
  no_answer: 'GitHub did not answer',
  refused: 'GitHub refused the sign-in',
};
export type GitHubFailedKind = keyof typeof GITHUB_FAILED_TITLES;
const GITHUB_AUTO_CONTINUE_S = 5;

/**
 * A failed call to GitHub during a sign-in (PAN-7872). `retryUrl` continues the same sign-in; `cookie` holds its state.
 * With `autoContinue` the page also goes there by itself, by a meta refresh because it has no script (PAN-7903).
 * `admitted`: the call failed after the account was admitted, so the page does not say that nothing was changed.
 */
export function githubFailedPage(
  kind: GitHubFailedKind,
  retryUrl: string,
  cookie: string,
  autoContinue: boolean,
  admitted: boolean,
): Response {
  const title = GITHUB_FAILED_TITLES[kind];
  const href = escapeHtml(retryUrl);
  const next = kind === 'limited' ? 'Try again in a moment.' : 'Press the button to try again.';
  const refresh = autoContinue
    ? `<meta http-equiv="refresh" content="${GITHUB_AUTO_CONTINUE_S}; url=${href}">` +
      `<p>This page tries again by itself in ${GITHUB_AUTO_CONTINUE_S} seconds.</p>`
    : '';
  const outcome = admitted ? 'The sign-in is not finished yet.' : 'Nothing was changed.';
  const body =
    `<h1>${escapeHtml(title)}</h1><p>${outcome} ${next}</p>${refresh}` +
    `<p><a class="button" href="${href}">Try again</a></p>`;
  return html(layout(title, body), 502, { 'Set-Cookie': cookie });
}

export function inviteOnlyPage(): Response {
  const body =
    `<h1>Invite-only</h1><p>${escapeHtml(INVITE_ONLY_TEXT)}</p>` +
    `<p><a href="${escapeHtml(SESSION_VAULT_DOCS_URL)}">Session Vault with your own remote</a></p>`;
  return html(layout('Invite-only', body), 403);
}

export const BLOCKED_TEXT =
  'This GitHub account cannot use overdeck.ai. Everything local keeps working, and you can use your own git remote for Session Vault.';
export const SIGNUP_PAUSED_TEXT =
  'Too many overdeck.ai accounts were created recently, so new sign-ups are paused. Try again tomorrow. Everything local keeps working.';

/** PAN-5455 D-10: the account service's own page for a refusal that is not account_deleting. */
export function notAdmittedPage(reason: 'invite_only' | 'account_blocked' | 'signup_limited'): Response {
  if (reason === 'account_blocked') return messagePage(403, 'Account blocked', BLOCKED_TEXT);
  if (reason === 'signup_limited') return messagePage(429, 'Sign-up paused', SIGNUP_PAUSED_TEXT);
  return inviteOnlyPage();
}

export function rateLimitedPage(retryAfterS: number, message = 'Too many requests. Wait a few minutes and try again.'): Response {
  return messagePage(429, 'Too many requests', message, { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterS))) });
}
