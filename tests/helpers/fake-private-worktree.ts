/**
 * PAN-6855 test seam: a `src/lib/git/private-worktree.js` for tests that script git's answers and have no
 * repository. The workspace is at `HEAD_SHA`, the private tree is `PRIVATE_TREE`, and origin's branches are
 * at `TARGET_SHA` unless `origin` names another commit. The real module is tested with real git in
 * `src/lib/git/__tests__/private-worktree.test.ts`.
 */
import { vi } from 'vitest';

export const HEAD_SHA = 'a'.repeat(40);
export const TARGET_SHA = 'b'.repeat(40);
export const MERGED_SHA = 'c'.repeat(40);
export const PRIVATE_TREE = '/private/tree';

interface Workspace { dir: string; env?: NodeJS.ProcessEnv }

export function fakePrivateWorktree(origin: Record<string, string | Error> = {}) {
  return {
    readHead: vi.fn(async ({ dir }: Workspace) => (dir === PRIVATE_TREE ? MERGED_SHA : HEAD_SHA)),
    moveWorkspace: vi.fn(async (_workspace: Workspace, _from: string, _to: string) => undefined),
    mergeTreeEnv: (tree: { env: NodeJS.ProcessEnv }) => tree.env,
    mergeInPrivateWorktree: vi.fn(async (): Promise<unknown> => ({ kind: 'merged', head: MERGED_SHA, stdout: '', stderr: '' })),
    withPrivateWorktree: async <T>(workspace: Workspace, head: string, fn: (tree: unknown) => Promise<T>): Promise<T> => fn({
      head,
      dir: PRIVATE_TREE,
      env: { ...workspace.env, GIT_DIR: '/private/git', GIT_WORK_TREE: PRIVATE_TREE },
      fetch: async (branch: string) => {
        const at = origin[branch] ?? TARGET_SHA;
        if (at instanceof Error) throw at;
        return at;
      },
      checkout: async () => undefined,
    }),
  };
}
