/**
 * plan-usage/providers.ts — the provider facts table (PAN-6055, D-4, D-14).
 *
 * One row per billing side whose plan usage Overdeck can show, in the fixed
 * FR-7 order. Each row says whether Overdeck launches agents with it today
 * (`launchedByOverdeck`), the default usage access (`allowed` for providers
 * Overdeck already launches, `ask` for the rest), whether its collector reads
 * another app's local sign-in or runs another app (`localRead`, which is what
 * usage access gates), the Settings "Usage access" description (`reads`;
 * `null` hides the row), and the key or token a collector may need the
 * operator to save (`credential`).
 *
 * `manageUsageUrl` is the vendor page that shows the same allowance;
 * `urlSource` says how it is known: `published` (a vendor or open-source
 * client documents it) or `inferred` (observed in the vendor's web app).
 */

export type UsageProviderId =
  | 'claude'
  | 'codex'
  | 'kimi'
  | 'grok'
  | 'zai'
  | 'opencode-go'
  | 'cursor'
  | 'copilot'
  | 'minimax'
  | 'deepseek'
  | 'antigravity'
  | 'muse';

export interface UsageCredentialInfo {
  /** The usage credential store id (`src/lib/plan-usage/credentials.ts`). */
  id: string;
  kind: 'api-key' | 'session-token';
  label: string;
  help: string;
}

export interface UsageProviderRow {
  id: UsageProviderId;
  name: string;
  manageUsageUrl: string | null;
  urlSource: 'published' | 'inferred' | null;
  launchedByOverdeck: boolean;
  defaultAccess: 'allowed' | 'ask';
  localRead: boolean;
  reads: string | null;
  credential: UsageCredentialInfo | null;
}

export const PLAN_USAGE_PROVIDER_TABLE: readonly UsageProviderRow[] = [
  {
    id: 'claude',
    name: 'Claude',
    manageUsageUrl: 'https://claude.ai/settings/usage',
    urlSource: 'inferred',
    launchedByOverdeck: true,
    defaultAccess: 'allowed',
    localRead: true,
    reads: 'Session history and sign-in',
    credential: null,
  },
  {
    id: 'codex',
    name: 'Codex',
    manageUsageUrl: 'https://chatgpt.com/#settings/Usage',
    urlSource: 'published',
    launchedByOverdeck: true,
    defaultAccess: 'allowed',
    localRead: true,
    reads: 'Session history and sign-in',
    credential: null,
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    manageUsageUrl: null,
    urlSource: null,
    launchedByOverdeck: true,
    defaultAccess: 'allowed',
    localRead: true,
    reads: 'Kimi Code sign-in, or api_keys.kimi',
    credential: null,
  },
  {
    id: 'grok',
    name: 'Grok',
    manageUsageUrl: null,
    urlSource: null,
    launchedByOverdeck: true,
    defaultAccess: 'allowed',
    localRead: true,
    reads: 'Grok sign-in',
    credential: null,
  },
  {
    id: 'zai',
    name: 'z.ai',
    manageUsageUrl: 'https://z.ai/manage-apikey/subscription',
    urlSource: 'inferred',
    launchedByOverdeck: true,
    defaultAccess: 'allowed',
    localRead: false,
    reads: 'Your GLM Coding Plan key, or api_keys.zai',
    credential: {
      id: 'zai',
      kind: 'api-key',
      label: 'GLM Coding Plan API key',
      help: 'From z.ai → API keys. Overdeck also uses api_keys.zai when set.',
    },
  },
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    manageUsageUrl: null,
    urlSource: null,
    launchedByOverdeck: true,
    defaultAccess: 'allowed',
    localRead: true,
    reads: 'OpenCode key',
    credential: {
      id: 'opencode-go',
      kind: 'api-key',
      label: 'OpenCode Go key',
      help: 'Overdeck also reads the key OpenCode saved with /connect.',
    },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    manageUsageUrl: 'https://cursor.com/dashboard?tab=usage',
    urlSource: 'inferred',
    launchedByOverdeck: false,
    defaultAccess: 'ask',
    localRead: false,
    reads: 'The session token you save below',
    credential: {
      id: 'cursor',
      kind: 'session-token',
      label: 'Cursor session token',
      help: 'Signed in at cursor.com, copy the WorkosCursorSessionToken cookie value.',
    },
  },
  {
    id: 'copilot',
    name: 'Copilot',
    manageUsageUrl: 'https://github.com/settings/copilot',
    urlSource: 'inferred',
    launchedByOverdeck: false,
    defaultAccess: 'ask',
    localRead: true,
    reads: 'Runs gh api with your GitHub sign-in',
    credential: null,
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    manageUsageUrl: 'https://platform.minimax.io/user-center/payment/coding-plan',
    urlSource: 'inferred',
    launchedByOverdeck: true,
    defaultAccess: 'allowed',
    localRead: false,
    reads: 'Your MiniMax key, or api_keys.minimax',
    credential: {
      id: 'minimax',
      kind: 'api-key',
      label: 'MiniMax API key',
      help: 'From platform.minimax.io → API keys. Overdeck also uses api_keys.minimax when set.',
    },
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    manageUsageUrl: 'https://platform.deepseek.com/usage',
    urlSource: 'published',
    launchedByOverdeck: false,
    defaultAccess: 'ask',
    localRead: false,
    reads: 'The API key you save below',
    credential: {
      id: 'deepseek',
      kind: 'api-key',
      label: 'DeepSeek API key',
      help: 'From platform.deepseek.com → API keys.',
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    manageUsageUrl: null,
    urlSource: null,
    launchedByOverdeck: true,
    defaultAccess: 'allowed',
    localRead: true,
    reads: 'Runs agy login --status and agy usage',
    credential: null,
  },
  {
    id: 'muse',
    name: 'Muse',
    manageUsageUrl: null,
    urlSource: null,
    launchedByOverdeck: true,
    defaultAccess: 'allowed',
    localRead: true,
    reads: 'Runs muse usage',
    credential: null,
  },
];

const BY_ID = new Map(PLAN_USAGE_PROVIDER_TABLE.map((row) => [row.id, row] as const));

export function isUsageProviderId(id: string): id is UsageProviderId {
  return BY_ID.has(id as UsageProviderId);
}

export function providerInfo(id: UsageProviderId): UsageProviderRow {
  return BY_ID.get(id)!;
}
