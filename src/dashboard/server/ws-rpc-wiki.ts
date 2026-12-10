/**
 * Wiki browse RPC handlers (PAN-6388): which wikis an explorer root has, and
 * the scan of one wiki. Both are reads; pages are read with pan.explorerReadFile.
 *
 * `wikiRpcHandlers` is spread into `PanRpcGroup.of({...})` in ws-rpc.ts after
 * the explorer handlers. Failures map to explorer error codes.
 */
import { basename, relative, sep } from 'node:path';
import { Effect } from 'effect';
import { PanRpcGroup, WS_METHODS, type PanRpcError, type WikiRef } from '@overdeck/contracts';
import { findWikiRoots, isWikiRoot, scanWiki } from '../../lib/wiki/scan.js';
import { explorerError, toExplorerRpcError } from './services/explorer/errors.js';
import { resolveInsideRoot } from './services/explorer/paths.js';
import { resolveExplorerRoot, resolveProjectBundle, type ExplorerRoot } from './services/explorer/roots.js';
import { isInsidePath } from './services/file-at-path.js';

/** The pan.wiki* method tags. */
type WikiMethodTag = Extract<(typeof WS_METHODS)[keyof typeof WS_METHODS], `pan.wiki${string}`>;

const run = <A>(fn: () => Promise<A>): Effect.Effect<A, PanRpcError> =>
  Effect.tryPromise({ try: fn, catch: toExplorerRpcError });

const labelOf = (root: ExplorerRoot, basePath: string): string =>
  basePath === '' ? basename(root.absPath) : basename(basePath);

/**
 * The wikis under an explorer root, three folder levels deep. For a project
 * root it also lists the project's OKF bundle (D14): inside the project it is
 * one of the wikis found (its kind becomes okf); outside it is reached through
 * the knowledge root, which resolves it the same way.
 */
export async function listWikis(root: ExplorerRoot): Promise<WikiRef[]> {
  const wikis: WikiRef[] = (await findWikiRoots(root.absPath)).map((w) => ({
    rootId: root.id,
    basePath: w.basePath,
    kind: w.kind,
    label: labelOf(root, w.basePath),
  }));
  if (root.kind !== 'project') return wikis;
  const bundle = await resolveProjectBundle(root.projectKey);
  if (!bundle) return wikis;
  if (isInsidePath(root.absPath, bundle)) {
    const basePath = relative(root.absPath, bundle).split(sep).join('/');
    const existing = wikis.find((w) => w.basePath === basePath);
    if (existing) return wikis.map((w) => (w === existing ? { ...w, kind: 'okf' as const, bundle: true } : w));
    return [...wikis, { rootId: root.id, basePath, kind: 'okf', label: labelOf(root, basePath), bundle: true }];
  }
  return [
    ...wikis,
    { rootId: `knowledge:${root.projectKey}`, basePath: '', kind: 'okf', label: basename(bundle), bundle: true },
  ];
}

export const wikiRpcHandlers = {
  [WS_METHODS.wikiRoots]: (input) =>
    run(async () => ({ wikis: await listWikis(await resolveExplorerRoot(input.rootId)) })),
  [WS_METHODS.wikiIndex]: (input) =>
    run(async () => {
      const root = await resolveExplorerRoot(input.rootId);
      const dir =
        input.basePath === '' ? root.absPath : await resolveInsideRoot(root, input.basePath, { forWrite: false });
      // D15: a folder that is not a wiki is NOT_FOUND, with a root-relative message.
      if (!(await isWikiRoot(dir))) {
        throw explorerError(
          'NOT_FOUND',
          `No wiki at ${JSON.stringify(input.basePath)}: a wiki folder has index.md and log.md`,
        );
      }
      const scan = await scanWiki(dir);
      return root.kind === 'knowledge' ? { ...scan, kind: 'okf' as const } : scan;
    }),
} satisfies Pick<Parameters<typeof PanRpcGroup.of>[0], WikiMethodTag>;
