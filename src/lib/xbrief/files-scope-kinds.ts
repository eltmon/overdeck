/**
 * PAN-6955: looks up on disk what each extensionless `files_scope` entry of a
 * plan is, so the pure plan lint can tell `Makefile` from a directory.
 */
import { stat } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import { memberWorktreePath } from '../project-repos.js';
import type { ScopeKindLookup, ScopePathKind } from './quality-lint.js';
import type { XBriefDocument } from './types.js';

function mapKey(repo: string | undefined, scope: string): string {
  return `${repo ?? ''}\0${scope}`;
}

export async function resolveScopeKinds(
  doc: XBriefDocument,
  options: { workspacePath: string; issueId: string; home: string | null },
): Promise<ScopeKindLookup> {
  const map = new Map<string, ScopePathKind>();

  for (const item of doc.plan.items) {
    if (item.status === 'cancelled') continue;
    const filesScope = item.metadata?.files_scope;
    if (!Array.isArray(filesScope)) continue;

    let root: string;
    try {
      root = item.repo === undefined || item.repo === options.home
        ? options.workspacePath
        : memberWorktreePath(options.workspacePath, item.repo, options.issueId);
    } catch {
      continue;
    }

    for (const rawEntry of filesScope) {
      if (typeof rawEntry !== 'string') continue;
      const entry = rawEntry.trim();
      if (!entry || entry.includes('*') || posix.basename(entry).includes('.')) continue;

      const key = mapKey(item.repo, entry);
      if (map.has(key)) continue;

      const path = resolve(root, entry);
      const rel = relative(root, path);
      if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) continue;

      let kind: ScopePathKind | undefined;
      try {
        const stats = await stat(path);
        if (stats.isDirectory()) kind = 'directory';
        else if (stats.isFile()) kind = 'file';
      } catch {
        kind = undefined;
      }

      if (kind) map.set(key, kind);
    }
  }

  return (scope, repo) => map.get(mapKey(repo, scope.trim()));
}
