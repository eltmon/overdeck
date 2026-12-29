/**
 * PAN-7991: whether somebody uses a work folder: a conversation, an agent of the issue, a container of its Docker stack,
 * or any process that works in it (a terminal, a headless agent). What cannot be read counts as in use. The empty tmux
 * server that a test left behind does not count (`cloister/leftover-tmux-servers.ts` ends it).
 */
import { realpath } from 'node:fs/promises';

import { mayRun } from '../cloister/closed-issue-recheck.js';
import { isEmptyOverdeckServer } from '../cloister/leftover-tmux-servers.js';
import { listLiveConversationSessions } from '../overdeck/conversation-liveness.js';
import { listConversationsInFolder } from '../overdeck/conversations.js';
import { processesWithCwdUnder } from '../process-cwd.js';
import { listLiveAgentIds } from '../terminal-backends/inventory.js';
import { getContainersReferencingWorkspacePath } from '../workspace-manager/docker.js';

const NO_STACK = { stack: false, volumes: false };

/** Exit 127: the shell found no `docker`, so there is no container either. */
async function listContainers(folder: string): Promise<string[]> {
  try {
    return await getContainersReferencingWorkspacePath(folder);
  } catch (error) {
    if ((error as { code?: unknown }).code === 127) return [];
    throw error;
  }
}

const DEFAULTS = {
  conversationsIn: (folder: string): Array<{ tmuxSession: string }> => listConversationsInFolder(folder),
  liveConversations: (): Promise<ReadonlySet<string> | null> => listLiveConversationSessions(),
  liveAgents: () => listLiveAgentIds(),
  containers: listContainers,
  processes: (folder: string) => processesWithCwdUnder(folder),
  isEmptyServer: (args: string) => isEmptyOverdeckServer(args),
};
export type FolderUseDeps = typeof DEFAULTS;

/** Who uses the folder, or null when nobody does. */
export async function folderUse(folder: string, issueId: string, deps: Partial<FolderUseDeps> = {}): Promise<string | null> {
  const from = { ...DEFAULTS, ...deps };
  try {
    const conversations = [...new Set([folder, await realpath(folder)])].flatMap((path) => from.conversationsIn(path));
    if (conversations.length > 0) {
      const live = await from.liveConversations();
      if (!live) return 'the live conversations cannot be listed';
      const used = conversations.find(({ tmuxSession }) => live.has(tmuxSession));
      if (used) return `the conversation ${used.tmuxSession} works in it`;
    }

    const agents = await from.liveAgents();
    if (!agents) return 'the live agents cannot be listed';
    const agent = [...agents].find((id) => mayRun(issueId, NO_STACK, [id]));
    if (agent) return `the agent ${agent} is running`;

    const containers = await from.containers(folder);
    if (containers.length > 0) return `${containers.length} container(s) of its Docker stack exist`;

    const processes = await from.processes(folder);
    if (!processes) return 'the processes that work in it cannot be listed';
    for (const { args } of processes) {
      // Without its number: the feed has one entry per reason, and the next pass can find another process of the same kind.
      if (!await from.isEmptyServer(args)) return `the process ${args.split(' ')[0] || 'without a name'} works in it`;
    }
    return null;
  } catch (error) {
    return `it cannot be told whether somebody uses it: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`;
  }
}
