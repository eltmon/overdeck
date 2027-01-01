/**
 * The sign-in tools: `request_sign_in` asks the operator to sign in, in their own browser (PAN-7838)
 * or on a tab of Overdeck's (PAN-7797), and `sign_in_wait` waits for the end. The dashboard shows the
 * operator one button that opens the page, so the texts below never describe a way through the
 * dashboard. Agent-only. The route refuses a site whose vendor has one writer (`vendor_owned`, PAN-8213).
 */
import { answer, TAB_ID } from './tools-browser.js';
import { errorResult, type OverdeckTool, WAIT_CHUNK_MS } from './tool.js';

const requestSignIn: OverdeckTool = {
  name: 'request_sign_in',
  title: 'Request sign-in',
  description:
    "Ask the operator to sign in on a site, in their own browser: give the public address of the page as url. They get one button that opens it; never ask for a password or a code in chat. First try a helper in their Chrome (delegate_task with chrome: true); they are often signed in already. For a session you need in Overdeck's browser itself, open the page there with browser_open, set browser to 'overdeck' and say why; the tab is closed to you until the end. Then call next (sign_in_wait), or end your turn: Overdeck sends you the result. vendor_owned means that one other agent alone writes at this site, so you get no sign-in; report what is needed.",
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      site: { type: 'string', maxLength: 60, description: 'The name of the site, for example Slack.' },
      reason: { type: 'string', maxLength: 200, description: 'What you need the sign-in for, in one sentence.' },
      url: { type: 'string', maxLength: 2048, description: 'The public http(s) address of the sign-in page; it opens in the operator\'s own browser. Never a localhost link.' },
      browser: { type: 'string', enum: ['own', 'overdeck'], description: "Where the operator signs in. Default 'own': their own browser, at url. 'overdeck': the page in your tab, with why and without url." },
      why: { type: 'string', maxLength: 200, description: "Only with browser 'overdeck', and required there: why the session must be in Overdeck's browser. The operator reads it." },
      tabId: { ...TAB_ID, description: `Only with browser 'overdeck'. ${TAB_ID.description}` },
      doneUrl: { type: 'string', description: "Only with browser 'overdeck': the address the site shows once signed in, when it is on another site than the sign-in page (for example start id.atlassian.com, doneUrl https://acme.atlassian.net)." },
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
    'Wait up to 50 s for the end of a request_sign_in call. Answers status "pending" with next: call next again, never sleep or poll, or end your turn. "signed-in" and "done" mean you can go on: message says how. "declined", "tab-closed" and "expired" mean you are not signed in; message says what to do.',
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
