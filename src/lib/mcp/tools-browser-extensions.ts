/**
 * The agent browser-extension tool (PAN-6048, PRD §5.15, D-11): `browser_extensions`, Orca's
 * `extension list|reload` for agents. `list` names the extensions on in the profile of your tab;
 * `reload` restarts one from the folder it is loaded from. Agents never install, turn on or grant
 * access to extensions: those stay with people in Settings and the browser pane.
 */
import { answer, TAB_ID } from './tools-browser.js';
import type { OverdeckTool } from './tool.js';
import { errorResult } from './tool.js';

const browserExtensions: OverdeckTool = {
  name: 'browser_extensions',
  title: 'Browser extensions',
  description:
    "List the extensions on in your tab's profile (action=list), or restart one from its installed folder (action=reload, extensionId). You cannot install, turn on or grant access to extensions; ask a person to do that in Settings → Browser → Extensions. Extension pages (chrome-extension://) are refused for agents.",
  scope: 'tell',
  audience: 'agent',
  openWorld: true,
  inputSchema: {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      action: { type: 'string', enum: ['list', 'reload'] },
      extensionId: { type: 'string', pattern: '^[a-p]{32}$', description: 'The 32-letter extension id, for action=reload.' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const tabId = typeof args['tabId'] === 'string' ? args['tabId'] : undefined;
    if (args['action'] === 'list') {
      return answer(await ctx.api.request('GET', `/api/browser/agent/extensions${tabId ? `?tabId=${encodeURIComponent(tabId)}` : ''}`));
    }
    if (args['action'] === 'reload') {
      const extensionId = args['extensionId'];
      if (typeof extensionId !== 'string' || !/^[a-p]{32}$/.test(extensionId)) return errorResult('action=reload needs extensionId, the 32-letter extension id.');
      return answer(await ctx.api.request('POST', `/api/browser/agent/extensions/${extensionId}/reload`, tabId ? { tabId } : {}));
    }
    return errorResult('action must be list or reload.');
  },
};

export const BROWSER_EXTENSION_TOOLS: readonly OverdeckTool[] = [browserExtensions];
