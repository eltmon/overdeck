/**
 * The sign-in tools (PAN-7797): `request_sign_in` asks the operator to sign in on a tab of
 * Overdeck's browser, `sign_in_wait` waits for the end. The dashboard shows the operator one button
 * that opens the page, so the texts below never describe a way through the dashboard. Agent-only.
 */
import { answer, TAB_ID } from './tools-browser.js';
import { errorResult, type OverdeckTool, WAIT_CHUNK_MS } from './tool.js';

const requestSignIn: OverdeckTool = {
  name: 'request_sign_in',
  title: 'Request sign-in',
  description:
    "Ask the operator to sign in on a page in Overdeck's browser. First open the site's sign-in page with browser_open, then call this. The operator gets one button that opens that page; do not explain a way to it, and never ask for a password or a code in chat. Give doneUrl when the site ends on another address than it starts on (for example start id.atlassian.com, doneUrl https://acme.atlassian.net). Until the sign-in is over the tab is closed to you. Then call next (sign_in_wait), or end your turn: Overdeck sends you the result.",
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      site: { type: 'string', maxLength: 60, description: 'The name of the site, for example Slack.' },
      reason: { type: 'string', maxLength: 200, description: 'What you need the sign-in for, in one sentence.' },
      doneUrl: { type: 'string', description: 'The address the site shows once signed in, when it is on another site than the sign-in page.' },
    },
    required: ['site', 'reason'],
  },
  async run(args, ctx) {
    return answer(await ctx.api.request('POST', '/api/browser/agent/sign-in', args));
  },
};

const signInWait: OverdeckTool = {
  name: 'sign_in_wait',
  title: 'Wait for sign-in',
  description:
    'Wait up to 50 s for the end of a request_sign_in call. Answers status "pending" with next: call next again, never sleep or poll, or end your turn. "signed-in" and "done" mean you can go on: take a browser_snapshot to check. "declined", "tab-closed" and "expired" mean you are not signed in; message says what to do.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: { requestId: { type: 'string', description: 'The requestId request_sign_in returned.' } },
    required: ['requestId'],
  },
  async run(args, ctx) {
    const requestId = args['requestId'];
    if (typeof requestId !== 'string' || requestId === '') return errorResult('requestId is required.');
    return answer(await ctx.api.request('GET', `/api/browser/agent/sign-in/${encodeURIComponent(requestId)}/wait?timeoutMs=${WAIT_CHUNK_MS}`));
  },
};

export const SIGN_IN_TOOLS: readonly OverdeckTool[] = [requestSignIn, signInWait];
