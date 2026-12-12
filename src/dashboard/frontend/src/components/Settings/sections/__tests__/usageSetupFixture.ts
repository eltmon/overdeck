/** PAN-6055: a GET /api/plan-usage/setup body for the Settings → Usage tests (twelve providers, FR-7 order). */
import type { PlanUsageSetup, PlanUsageSetupProvider } from '@overdeck/contracts';

function row(id: string, name: string, over: Partial<PlanUsageSetupProvider> = {}): PlanUsageSetupProvider {
  return {
    id, name, launchedByOverdeck: true, defaultAccess: 'allowed', access: 'allowed', localRead: true,
    reads: `${name} sign-in`, credential: null, ...over,
  };
}

function key(id: string, label: string, set = false): PlanUsageSetupProvider['credential'] {
  return { id, kind: 'api-key', label, help: `${label} help`, set };
}

export function usageSetup(over: Partial<PlanUsageSetup> = {}): PlanUsageSetup {
  return {
    providers: [
      row('claude', 'Claude'),
      row('codex', 'Codex'),
      row('kimi', 'Kimi Code'),
      row('grok', 'Grok'),
      row('zai', 'z.ai', { localRead: false, credential: key('zai', 'GLM Coding Plan API key') }),
      row('opencode-go', 'OpenCode Go', { credential: key('opencode-go', 'OpenCode Go key') }),
      row('cursor', 'Cursor', { launchedByOverdeck: false, defaultAccess: 'ask', access: 'ask', localRead: false, credential: { id: 'cursor', kind: 'session-token', label: 'Cursor session token', help: 'cookie', set: false } }),
      row('copilot', 'Copilot', { launchedByOverdeck: false, defaultAccess: 'ask', access: 'ask' }),
      row('minimax', 'MiniMax', { localRead: false, credential: key('minimax', 'MiniMax API key') }),
      row('deepseek', 'DeepSeek', { launchedByOverdeck: false, defaultAccess: 'ask', access: 'ask', localRead: false, credential: key('deepseek', 'DeepSeek API key') }),
      row('antigravity', 'Antigravity', { reads: 'Runs agy login --status and agy usage' }),
      row('muse', 'Muse'),
    ],
    sources: [],
    zaiSite: 'z.ai',
    ...over,
  };
}
