/**
 * PAN-6152 FR-15: running conversations a Skills page change could load into.
 *
 * `listRunningSkillConversations` keeps active, non-superseded conversation rows whose harness takes
 * conversation pack changes (Claude Code hot-reloads them, Codex needs a restart) and whose terminal
 * session is alive, narrowed to a project or issue scope. `GET /api/skills/running-conversations`
 * returns it; the Skills page's live-load notice reads it. Every effect is injectable.
 */
import { getHarnessBehavior } from '@overdeck/contracts';
import type { LivenessVerdict } from '../agents/liveness.js';
import { createPromiseConcurrencyLimiter } from '../concurrency.js';
import { isSupersededConversation } from './conversation-clear-chain.js';
import { listActiveConversations, type LegacyConversation } from './conversations.js';

export interface RunningSkillConversation {
  name: string;
  title: string | null;
  harness: string;
  /** `hot`: a refresh apply reloads it in place; `restart`: it loads the change only after a restart. */
  apply: 'hot' | 'restart';
}

export interface RunningSkillConversationDeps {
  listConversations: () => LegacyConversation[];
  isAlive: (session: string) => Promise<LivenessVerdict>;
  resolveScope: (ctx: { cwd: string; issueId?: string }) => Promise<{ projectKey?: string; issueId?: string }>;
}

const defaultDeps: RunningSkillConversationDeps = {
  listConversations: () => listActiveConversations(),
  isAlive: async (session) => {
    const { isAlive } = await import('../agents/liveness.js');
    return isAlive(session);
  },
  resolveScope: async (ctx) => {
    const { resolveLaunchScope } = await import('../skill-overrides/launch-scope.js');
    return resolveLaunchScope(ctx);
  },
};

const PROBE_CONCURRENCY = 8;

export async function listRunningSkillConversations(
  scope: { projectKey?: string; issueId?: string },
  depsOverride?: Partial<RunningSkillConversationDeps>,
): Promise<RunningSkillConversation[]> {
  const deps = { ...defaultDeps, ...depsOverride };
  const wantIssue = scope.issueId?.toUpperCase();
  const candidates = deps.listConversations().flatMap((row) => {
    if (row.status !== 'active' || isSupersededConversation(row)) return [];
    const harness = row.harness ?? 'claude-code';
    const skillApply = getHarnessBehavior(harness).capabilities.conversationSkillApply;
    if (skillApply === null) return [];
    return [{ row, harness, apply: skillApply === 'restart' ? ('restart' as const) : ('hot' as const) }];
  });

  const limit = createPromiseConcurrencyLimiter(PROBE_CONCURRENCY);
  const kept = await Promise.all(
    candidates.map(({ row, harness, apply }) =>
      limit(async (): Promise<RunningSkillConversation | null> => {
        if (scope.projectKey || wantIssue) {
          const needsResolve = (scope.projectKey && !row.projectKey) || (wantIssue && !row.issueId);
          const resolved = needsResolve ? await deps.resolveScope({ cwd: row.cwd, issueId: row.issueId ?? undefined }) : {};
          if (scope.projectKey && (row.projectKey ?? resolved.projectKey) !== scope.projectKey) return null;
          if (wantIssue && (row.issueId ?? resolved.issueId)?.toUpperCase() !== wantIssue) return null;
        }
        if (!(await deps.isAlive(row.tmuxSession)).alive) return null;
        return { name: row.name, title: row.title, harness, apply };
      }),
    ),
  );
  return kept.filter((entry): entry is RunningSkillConversation => entry !== null).sort((a, b) => a.name.localeCompare(b.name));
}
