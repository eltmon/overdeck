/**
 * PAN-6944: the layout predicates the head, sync and gate sites branch on.
 *
 * A leaf module (type-only imports) so those sites do not take a value edge on
 * `project-repos.ts`: many suites replace that module with a partial mock, and
 * a value import from it would read an export the mock lacks. `rootLayout` in
 * `project-repos.ts` gives the same answer for a `WorkspaceRepoRoot`.
 */
import type { WorkspaceLayout } from './project-repos.js';

export interface LayoutRoot {
  isPolyrepo?: boolean;
  layout?: WorkspaceLayout;
  degradedPolyrepo?: boolean;
}

/** The layout of a root, inferring hand-built roots (no `layout`) from `isPolyrepo`. */
export function layoutOfRoot(root: LayoutRoot): WorkspaceLayout {
  return root.layout ?? (root.isPolyrepo ? 'wrapper' : 'single');
}

/**
 * True for a root that is one of several repositories of the workspace: a wrapper sub-repo or a
 * registered member. Such a root is labelled by its repo key and joins a composite head. The
 * degraded fallback root of a wrapper (PAN-3254) is the wrapper itself, so it is not keyed.
 */
export function isKeyedRoot(root: LayoutRoot): boolean {
  return layoutOfRoot(root) !== 'single' && !root.degradedPolyrepo;
}
