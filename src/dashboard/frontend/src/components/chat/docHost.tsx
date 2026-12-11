/**
 * The doc host seam of the Markdown renderer (PAN-6403 D4).
 *
 * A located preview checks link targets, loads images and checks absolute file
 * paths through the dashboard's explorer routes. A host that is not the
 * dashboard (the standalone wiki viewer) provides a DocHost instead. With no
 * provider, useDocHost returns null and every call site keeps its explorer
 * route. Imports only react, so the explorer modules can import it with no
 * import cycle.
 */
import { createContext, useContext, type ReactNode } from 'react';

export type DocLinkKind = 'file' | 'dir' | 'missing' | 'unknown';

export interface DocHost {
  /** What a root-relative path is. */
  linkTarget(rootId: string, path: string): Promise<DocLinkKind>;
  /** The URL that serves a root-relative file for <img> and <source>. */
  assetUrl(rootId: string, path: string): string;
  /** False: an http(s) image or media URL is dropped instead of loaded. */
  externalAssets: boolean;
  /** False: an absolute file path in a link renders as text; there is no server to check it. */
  resolvesFilePaths: boolean;
  /** Calls onChange when earlier linkTarget answers may be stale; returns an unsubscribe. Absent: they never go stale. */
  subscribe?(onChange: () => void): () => void;
  /** A number that changes with each such invalidation, so mounted links check again. */
  revision?(): number;
}

const DocHostContext = createContext<DocHost | null>(null);

export function DocHostProvider({ value, children }: { value: DocHost; children: ReactNode }) {
  return <DocHostContext.Provider value={value}>{children}</DocHostContext.Provider>;
}

/** The host's doc host, or null inside the dashboard (the explorer routes apply). */
export function useDocHost(): DocHost | null {
  return useContext(DocHostContext);
}
