/**
 * A browser tab owner's project (PAN-6039 WI-12, D-7), for history: an issue owner's project from
 * the issue; a conversation owner's assigned project, else the project containing its cwd; a
 * floating owner has none. Answers are cached per owner for 60 s, so a burst of page loads asks
 * once. PAN-6047 (D-11): a linked conversation `@<env>/<name>` reads its project from its cached
 * row, else none.
 */
import { parseLinkedConversationName, type BrowserTabOwner } from '@overdeck/contracts';

export const OWNER_PROJECT_CACHE_MS = 60_000;

export interface OwnerProjectDeps {
  readonly forIssue: (issueId: string) => Promise<string | null>;
  readonly forConversation: (name: string) => Promise<string | null>;
  readonly now: () => number;
}

const defaultDeps = (): OwnerProjectDeps => ({
  forIssue: async (issueId) => {
    const { projectForIssue } = await import('../skill-overrides/issue-file.js');
    return (await projectForIssue(issueId))?.projectKey ?? null;
  },
  forConversation: async (name) => {
    const linked = parseLinkedConversationName(name);
    if (linked) {
      const { getLinkedConversation } = await import('../overdeck/linked-conversations.js');
      return getLinkedConversation(linked.target, linked.name)?.row.projectKey ?? null;
    }
    const { getConversationByName } = await import('../overdeck/conversations.js');
    const conversation = getConversationByName(name);
    if (!conversation) return null;
    if (conversation.projectKey) return conversation.projectKey;
    if (!conversation.cwd) return null;
    const { resolveProjectKeyForCwdAsync } = await import('../projects.js');
    return resolveProjectKeyForCwdAsync(conversation.cwd);
  },
  now: Date.now,
});

/** Makes a cached `projectForOwner`. */
export function createOwnerProject(deps: OwnerProjectDeps = defaultDeps()): (owner: BrowserTabOwner) => Promise<string | null> {
  const cache = new Map<string, { readonly at: number; readonly projectKey: Promise<string | null> }>();
  return (owner) => {
    if (owner.kind === 'floating') return Promise.resolve(null);
    const key = owner.kind === 'issue' ? `issue:${owner.issueId.toUpperCase()}` : `conversation:${owner.name}`;
    const cached = cache.get(key);
    if (cached && deps.now() - cached.at < OWNER_PROJECT_CACHE_MS) return cached.projectKey;
    const projectKey = (owner.kind === 'issue' ? deps.forIssue(owner.issueId) : deps.forConversation(owner.name)).catch(() => null);
    cache.set(key, { at: deps.now(), projectKey });
    return projectKey;
  };
}
