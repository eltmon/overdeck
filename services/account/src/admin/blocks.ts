/**
 * Admin screen: blocked accounts, the Block form and Unblock (PRD PAN-5455 WI-9; D-8, FR-12).
 * A blocked GitHub id cannot sign in or sign up in either mode. Revoke blocks; Add, Allow and Unblock lift a block.
 */
import { runPendingCancels } from '../billing/cancel.ts';
import { parseBillingConfig } from '../billing/catalog.ts';
import type { Handler, RequestContext } from '../env.ts';
import { lookupUserByLogin } from '../github.ts';
import { blockAccount, isOwner, listBlockedAccounts, unblockAccount } from '../grants.ts';
import { redirect } from '../http.ts';
import { errorPage, escapeHtml } from '../pages.ts';
import { formatDateTime, GITHUB_LOOKUP_FAILED_MESSAGE, GITHUB_RATE_LIMIT_MESSAGE, USER_NOT_FOUND_MESSAGE, USERNAME_RE } from './screen.ts';
import { requireOwnerSession, type AdminSession } from './session.ts';

export const BLOCK_SEMANTICS_MESSAGE = 'A blocked account cannot sign in or sign up. Revoke blocks an account. Add an account, Allow or Unblock lifts the block.';
export const OWNER_NOT_BLOCKABLE_MESSAGE = 'The owner cannot be blocked.';
export const NOT_BLOCKED_MESSAGE = 'That account is not blocked.';

/** HTML for the Block form and the blocked-accounts table; screen.ts appends it after the pending sections. */
export async function renderBlockSections(rc: RequestContext, session: AdminSession): Promise<string> {
  const csrf = escapeHtml(session.csrfToken);
  const rows = (await listBlockedAccounts(rc))
    .map(
      (b) => `<tr>
<td><a href="https://github.com/${escapeHtml(b.github_login)}">${escapeHtml(b.github_login)}</a></td>
<td>${escapeHtml(b.github_id)}</td>
<td>${escapeHtml(formatDateTime(b.blocked_at))}</td>
<td><form class="inline" method="post" action="/admin/blocks/${escapeHtml(b.github_id)}/unblock"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Unblock</button></form></td>
</tr>`,
    )
    .join('\n');
  return `<h2>Block an account</h2>
<form method="post" action="/admin/blocks">
<input type="hidden" name="csrf" value="${csrf}">
<p><label>GitHub username <input name="username" required maxlength="39" autocomplete="off"></label> <button type="submit">Block</button></p>
</form>
<h2>Blocked accounts</h2>
<p class="muted">${escapeHtml(BLOCK_SEMANTICS_MESSAGE)}</p>
<table>
<thead><tr><th>Login</th><th>GitHub id</th><th>Blocked</th><th></th></tr></thead>
<tbody>
${rows || '<tr><td colspan="4" class="muted">No blocked accounts.</td></tr>'}
</tbody>
</table>`;
}

/** POST /admin/blocks — blocks any GitHub account by username, with or without a grant. */
export const block: Handler = async (req, rc) => {
  const owner = await requireOwnerSession(req, rc);
  if (!owner.ok) return owner.response;
  const username = (owner.form?.get('username') ?? '').trim();
  if (!USERNAME_RE.test(username)) return errorPage(400, 'Enter a valid GitHub username.');
  const lookup = await lookupUserByLogin(rc, username);
  if (!lookup.ok) {
    if (lookup.error === 'not_found') return errorPage(404, USER_NOT_FOUND_MESSAGE, 'Not found');
    return errorPage(502, lookup.error === 'rate_limited' ? GITHUB_RATE_LIMIT_MESSAGE : GITHUB_LOOKUP_FAILED_MESSAGE);
  }
  if (isOwner(rc, lookup.identity.githubId)) return errorPage(400, OWNER_NOT_BLOCKABLE_MESSAGE);
  await blockAccount(rc, lookup.identity.githubId, lookup.identity.login);
  const billing = parseBillingConfig(rc.env);
  if (billing !== null) rc.ctx.waitUntil(runPendingCancels(rc, billing));
  return redirect('/admin', 303);
};

/** POST /admin/blocks/:githubId/unblock — lifts the block and grants nothing. */
export const unblock: Handler = async (req, rc) => {
  const owner = await requireOwnerSession(req, rc);
  if (!owner.ok) return owner.response;
  const githubId = /^\d+$/.test(rc.params.githubId ?? '') ? Number(rc.params.githubId) : null;
  if (githubId === null || !(await unblockAccount(rc, githubId))) return errorPage(404, NOT_BLOCKED_MESSAGE, 'Not found');
  return redirect('/admin', 303);
};
