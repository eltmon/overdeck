/** What `GET /api/prerequisites` answers, as the setup views read it (PAN-774, PAN-4282). */
import type { StartAccountReport } from '@overdeck/contracts';

export interface PrerequisiteCheck {
  id: string;
  name: string;
  required: boolean;
  purpose: string;
  found: boolean;
  version: string | null;
}

export interface PrerequisitesReport {
  platform: string;
  allRequiredFound: boolean;
  checks: PrerequisiteCheck[];
}

interface AuthCheck {
  ok: boolean;
  detail: string;
}

interface GhLoginCheck {
  installed: boolean;
  ok: boolean;
}

interface BackendCheck {
  name: 'herdr' | 'tmux';
  available: boolean;
  reason: string | null;
}

interface MemoryCheck {
  availableGb: number;
  warnGb: number;
  low: boolean;
}

/** PAN-6073: Linux only; the rows show only while agent isolation will be used (`inUse`). */
interface IsolationCheck {
  inUse: boolean;
  ready: boolean;
  bubblewrap: { found: boolean; command: string | null };
  socat: { ready: boolean; command: string | null };
}

/** PAN-6202: mirrors CodingAgentStatus in src/lib/coding-agent-readiness.ts. */
export interface CodingAgentStatus {
  harness: string;
  label: string;
  shortLabel: string;
  prerequisiteId: string;
  installed: boolean;
  signIn: 'ok' | 'missing' | 'unchecked';
  signInDetail: string | null;
  signInCommands: string[];
  signInHint: string | null;
  ready: boolean;
}

/** PAN-6202: mirrors CodingAgentsReport in src/lib/coding-agent-readiness.ts. */
export interface CodingAgentsReport {
  state: 'ready' | 'needs-sign-in' | 'none-installed';
  defaultModel: string | null;
  defaultHarness: string | null;
  signInHarness: string | null;
  agents: CodingAgentStatus[];
}

export interface GetSetUpReport extends PrerequisitesReport {
  auth?: { claude: AuthCheck; gh: GhLoginCheck };
  backend?: BackendCheck;
  memory?: MemoryCheck | null;
  isolation?: IsolationCheck | null;
  /** PAN-6202: absent or null (older server, failed check) shows no coding-agent rows. */
  codingAgents?: CodingAgentsReport | null;
  /** PAN-8316: absent or null (older server, failed check): nobody knows which account counts. */
  startAccount?: StartAccountReport | null;
}
