/**
 * PAN-7787 — which Overdeck runs, and where its changelog is.
 * The server's version comes from the answer `BackendHealthPoller` already reads
 * (`GET /api/version`); __OVERDECK_FRONTEND_VERSION__ (vite.config.ts, the root
 * package.json) stands in until the first answer.
 */
import { knownNewerVersion, type UpdateSnapshot } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { fetchBackendHealth } from '../App/api';

declare const __OVERDECK_FRONTEND_VERSION__: string | null | undefined;

export const CHANGELOG_URL = 'https://docs.overdeck.ai/changelog';

/** A release has an entry at `#v0-102-0`; a canary has none and opens the top of the page. */
export function changelogUrl(version: string | null): string {
  return version !== null && /^\d+\.\d+\.\d+$/.test(version)
    ? `${CHANGELOG_URL}#v${version.replaceAll('.', '-')}`
    : CHANGELOG_URL;
}

export function bundleVersion(): string | null {
  return typeof __OVERDECK_FRONTEND_VERSION__ === 'string' && __OVERDECK_FRONTEND_VERSION__.length > 0
    ? __OVERDECK_FRONTEND_VERSION__
    : null;
}

export interface OverdeckVersion {
  version: string | null;
  /** The server runs from a source checkout. */
  isDev: boolean;
  /** A newer version an updater already found; nothing here looks for one. */
  newerVersion: string | null;
}

/** The desktop app's own updater looks by itself, shortly after launch and then every few hours. */
function useDesktopNewerVersion(): string | null {
  const [snapshot, setSnapshot] = useState<UpdateSnapshot | null>(null);
  useEffect(() => {
    const bridge = window.overdeckBridge;
    if (!bridge) return undefined;
    void bridge.getUpdateStatus().then(setSnapshot).catch(() => {});
    return bridge.onUpdateStatus(setSnapshot);
  }, []);
  return snapshot ? knownNewerVersion(snapshot) : null;
}

/**
 * Reads the health poll's last answer and never fetches: a reader that may fetch
 * could start the first request with its own retry rules, and the page would
 * learn late that the server is down.
 */
export function useOverdeckVersion(): OverdeckVersion {
  // The retry rule is the poller's: React Query keeps one option set per query,
  // and an invalidate uses the one set last.
  const { data } = useQuery({ queryKey: ['backend-health'], queryFn: fetchBackendHealth, enabled: false, retry: 1, retryDelay: 1000 });
  const fromDesktopApp = useDesktopNewerVersion();
  return {
    version: data?.version ?? bundleVersion(),
    isDev: data?.isDev ?? false,
    newerVersion: window.overdeckBridge ? fromDesktopApp : data?.newerVersion ?? null,
  };
}
