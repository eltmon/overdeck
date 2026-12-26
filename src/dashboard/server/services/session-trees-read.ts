/**
 * The session trees of several projects in one read (PAN-821), for
 * `GET /api/session-trees` and for the check of `page-status-announced.ts`
 * (PAN-7355). `routes/projects.ts` owns the read of one tree and hands it in, so
 * this module imports nothing from `routes/`: that would be a cycle.
 */
import { Effect } from 'effect';
import type { AgentSnapshot, ProjectSessionTree } from '@overdeck/contracts';
import { listSessionNames } from '../../../lib/tmux.js';

/** What the trees of one read share. */
export interface SessionTreeReadContext {
  tmuxSessionNames?: Set<string>;
  issueTitles?: ReadonlyMap<string, string>;
  agentSnapshotsById?: ReadonlyMap<string, AgentSnapshot>;
}

export interface SessionTreeReads {
  readTree: (projectKey: string, context: () => Promise<SessionTreeReadContext>) => Promise<ProjectSessionTree | null>;
  issueTitles: () => Promise<ReadonlyMap<string, string>>;
}

export async function readAllSessionTrees(
  projectKeys: readonly string[],
  agents: readonly AgentSnapshot[],
  { readTree, issueTitles }: SessionTreeReads,
): Promise<ProjectSessionTree[]> {
  const agentSnapshotsById = new Map(agents.map((agent) => [agent.id, agent]));
  // Read once per call, inside each project's time limit.
  let shared: Promise<SessionTreeReadContext> | undefined;
  const context = () => (shared ??= (async () => {
    const sessionNames = await Effect.runPromise(listSessionNames()).catch(() => [] as string[]);
    return { tmuxSessionNames: new Set(sessionNames.filter((name) => name.trim())), issueTitles: await issueTitles(), agentSnapshotsById };
  })());
  return Promise.all(projectKeys.map(async (projectKey) => await readTree(projectKey, context) ?? { projectKey, features: [] }));
}
