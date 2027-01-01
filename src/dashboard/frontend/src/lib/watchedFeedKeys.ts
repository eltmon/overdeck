/**
 * Where the answers of the two bundles belong (PAN-7177): the query key that the
 * readers of each feed use. `PageStatusSync` and `NeedsYouSync` write changes
 * there, and `bootAnswers.ts` answers the first reads from there (PAN-7440). A new
 * small status needs a row here, and no request of its own at the page start.
 */
import { BACKEND_RESTART_RECOVERY_QUERY_KEY } from './backendRestartRecovery';
import { AGENT_QUESTIONS_QUERY_KEY } from './agentQuestions';
import { BUDGET_HOLDS_QUERY_KEY } from './budgetHolds';
import { DISK_ALERT_QUERY_KEY } from './diskAlert';
import { HARNESS_AUTO_UPDATE_QUERY_KEY } from './harnessAutoUpdate';
import { HOME_VIEW_QUERY_KEY } from './homeView';
import { NETWORK_STATUS_QUERY_KEY } from './networkStatus';
import { USAGE_LIMIT_HOLD_QUERY_KEY } from './usageLimitHold';
import { CONNECTION_BREAKS_QUERY_KEY } from './useConnectionBreak';
import { WAITING_START_QUERY_KEY } from './waitingStart';
import { DEACON_PAUSE_QUERY_KEY } from '../components/DeaconPauseToggle';
import { DEFT_ISSUES_QUERY_KEY } from '../components/deft/queries';
import { MCP_OAUTH_APPROVALS_QUERY_KEY } from '../components/Settings/anywhere/anywhereApi';
import { BOTS_ACCESS_REQUESTS_QUERY_KEY, BOTS_CONNECTOR_NOTICES_QUERY_KEY } from '../components/Settings/anywhere/botsApi';
import { CHAT_PLACES_QUERY_KEY } from '../components/Settings/anywhere/integrationsApi';
import { TTS_CONTROL_QUERY_KEY } from '../components/tts/ttsControlModel';

/** The small answers of `GET /api/page-status`. The pause of notifications is missing: it has a store of its own. */
export const PAGE_STATUS_KEYS: Record<string, readonly string[]> = {
  diskAlert: DISK_ALERT_QUERY_KEY,
  ttsControl: TTS_CONTROL_QUERY_KEY,
  strandedSessions: ['claude-account-stranded'],
  deaconPause: DEACON_PAUSE_QUERY_KEY,
  linearMcpAuth: ['linear-mcp-auth'],
  codexAuth: ['codex-auth-status'],
  deftIssues: DEFT_ISSUES_QUERY_KEY,
  cliproxy: ['cliproxy-status'],
  syncStatus: ['sync-status'],
  trackerStatus: ['tracker-status'],
  harnessAutoUpdate: HARNESS_AUTO_UPDATE_QUERY_KEY,
  deployStaleness: ['deploy-staleness'],
  network: NETWORK_STATUS_QUERY_KEY,
  homeView: HOME_VIEW_QUERY_KEY,
  waitingStart: WAITING_START_QUERY_KEY,
};

/** PAN-7881: messages of other people that wait for the owner; a list of its own beside "Needs you". */
export const TO_APPROVE_QUERY_KEY = ['to-approve'] as const;

const rowsIn = (field: string) => (body: unknown): unknown => (body as Record<string, unknown> | null)?.[field];
const whole = (body: unknown): unknown => body;

interface NeedsYouFeed {
  queryKey: readonly string[];
  /** What its readers keep of the route's body. */
  pick: (body: unknown) => unknown;
  rows: boolean;
}

/** The feeds of `GET /api/needs-you/feeds`. */
export const NEEDS_YOU_FEEDS: Record<string, NeedsYouFeed> = {
  pendingInput: { queryKey: ['conv-ask-user-question'], pick: whole, rows: true },
  agentRequests: { queryKey: ['agent-requests'], pick: rowsIn('requests'), rows: true },
  questions: { queryKey: AGENT_QUESTIONS_QUERY_KEY, pick: whole, rows: false },
  mcpSignIns: { queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY, pick: rowsIn('approvals'), rows: true },
  connectorRequests: { queryKey: BOTS_ACCESS_REQUESTS_QUERY_KEY, pick: rowsIn('requests'), rows: true },
  connectorNotices: { queryKey: BOTS_CONNECTOR_NOTICES_QUERY_KEY, pick: rowsIn('notices'), rows: true },
  chatPlaces: { queryKey: CHAT_PLACES_QUERY_KEY, pick: rowsIn('places'), rows: true },
  budgetHolds: { queryKey: BUDGET_HOLDS_QUERY_KEY, pick: rowsIn('holds'), rows: true },
  usageLimitHold: { queryKey: USAGE_LIMIT_HOLD_QUERY_KEY, pick: whole, rows: false },
  connectionBreaks: { queryKey: CONNECTION_BREAKS_QUERY_KEY, pick: whole, rows: false },
  backendRestart: { queryKey: BACKEND_RESTART_RECOVERY_QUERY_KEY, pick: whole, rows: false },
  fleet: { queryKey: ['fleet-needs-you'], pick: whole, rows: false },
  toApprove: { queryKey: TO_APPROVE_QUERY_KEY, pick: whole, rows: false },
};

/** What the feed's readers keep, or undefined when the bundle does not have it in its usual shape. */
export function needsYouFeedData({ pick, rows }: NeedsYouFeed, body: unknown): unknown {
  const data = pick(body);
  return (rows ? Array.isArray(data) : typeof data === 'object' && data !== null) ? data : undefined;
}
