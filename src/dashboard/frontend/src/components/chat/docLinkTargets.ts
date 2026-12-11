/**
 * The existence cache behind a Markdown preview's document-relative links
 * (PAN-5337, WI-3, D5).
 *
 * A preview with many links to the same folder must send one `listDir` per
 * folder, not one per link: the module-level cache below is keyed by
 * `rootId + '\0' + parentDir` and holds the in-flight or settled promise for
 * 10 seconds, so concurrently mounting links for the same folder share it.
 */

import { listDir } from '../explorer/explorer-rpc';
import { useDocHost, type DocLinkKind } from './docHost';
import { docDirOf } from '../../lib/markdownDocLinks';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ExplorerListDirResult } from '@overdeck/contracts';

export type DocLinkTargetState = 'loading' | DocLinkKind;

const CACHE_TTL_MS = 10_000;

interface CacheEntry {
  promise: Promise<ExplorerListDirResult>;
  timestamp: number;
}

const cache = new Map<string, CacheEntry>();

function cacheKey(rootId: string, parentDir: string): string {
  return `${rootId}\0${parentDir}`;
}

function listDirCached(rootId: string, parentDir: string): Promise<ExplorerListDirResult> {
  const key = cacheKey(rootId, parentDir);
  const existing = cache.get(key);
  if (existing && Date.now() - existing.timestamp < CACHE_TTL_MS) return existing.promise;
  const promise = listDir(rootId, parentDir);
  cache.set(key, { promise, timestamp: Date.now() });
  return promise;
}

function stateFromListing(path: string, result: ExplorerListDirResult): DocLinkKind {
  const basename = path.slice(path.lastIndexOf('/') + 1);
  const entry = result.entries.find((candidate) => candidate.path === path || candidate.name === basename);
  if (entry) return entry.kind === 'dir' ? 'dir' : 'file';
  return result.truncated ? 'unknown' : 'missing';
}

/** The dashboard's link-target check: one cached listDir per folder. */
function explorerLinkTarget(rootId: string, path: string): Promise<DocLinkKind> {
  return listDirCached(rootId, docDirOf(path)).then((result) => stateFromListing(path, result));
}

// With no doc host (the dashboard), link answers never go stale this way.
function noSubscribe(): () => void {
  return () => {};
}

function noRevision(): number {
  return 0;
}

/** Clears the cache; tests only. */
export function clearDocLinkTargetCache(): void {
  cache.clear();
}

/** Whether `path` (root-relative, inside `rootId`) is a file, a folder, or missing. */
export function useDocLinkTarget(rootId: string, path: string): DocLinkTargetState {
  const host = useDocHost();
  const linkTarget = host?.linkTarget ?? explorerLinkTarget;
  // PAN-6403: a host that invalidates its answers (the standalone viewer on window
  // focus) bumps its revision, and every mounted link checks its target again.
  const revision = useSyncExternalStore(host?.subscribe ?? noSubscribe, host?.revision ?? noRevision);
  const [state, setState] = useState<DocLinkTargetState>(() => (path === '' ? 'dir' : 'loading'));

  useEffect(() => {
    if (path === '') {
      setState('dir');
      return;
    }
    setState('loading');
    let cancelled = false;
    void linkTarget(rootId, path)
      .then((kind) => {
        if (!cancelled) setState(kind);
      })
      .catch(() => {
        if (!cancelled) setState('missing');
      });
    return () => {
      cancelled = true;
    };
  }, [rootId, path, linkTarget, revision]);

  return state;
}
