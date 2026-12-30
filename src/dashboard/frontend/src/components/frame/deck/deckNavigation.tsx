/**
 * deckNavigation — the one navigation door into the Command Deck (PAN-5293 F-D2).
 *
 * The left column and the extracted deck handlers open a conversation, an
 * issue cockpit or a project deck through `openInDeck(target)`. App.tsx owns
 * the implementation (it holds the route state) and provides it here, with
 * `selectProject` (App's `handleSelectProject`).
 *
 * Callers open or focus the Stage pane through `panesStore` first, then call
 * `openInDeck`, which only switches the project, shows the deck and writes
 * the final URL. App/useDeckHistory owns history and route restoration.
 */

import { createContext, useContext, useMemo, type ReactNode } from 'react';

export type DeckTarget =
  /** A conversation: the URL becomes `/conv/<routeKey>`. */
  | { projectKey: string; conversationRouteKey: string }
  /** An issue cockpit: the URL becomes `/command-deck/<project>/<issue>?tab=&agent=`. */
  | { projectKey: string; issueId: string; tab?: string; agentId?: string }
  /** A project deck whose pane the caller already chose: `/command-deck/<project>`. */
  | { projectKey: string };

export interface DeckNavigation {
  openInDeck(target: DeckTarget): void;
  /** App's `handleSelectProject`: opens the project's deck on its Home pane. */
  selectProject(projectName: string | null, opts?: { updateUrl?: boolean }): void;
}

export const DeckNavigationContext = createContext<DeckNavigation | null>(null);

export function DeckNavigationProvider({ value, children }: { value: DeckNavigation; children: ReactNode }) {
  return <DeckNavigationContext.Provider value={value}>{children}</DeckNavigationContext.Provider>;
}

export function useDeckNavigation(): DeckNavigation {
  const navigation = useContext(DeckNavigationContext);
  if (!navigation) {
    throw new Error('useDeckNavigation() must be called inside a DeckNavigationProvider');
  }
  return navigation;
}

export type DeckNavigationCall =
  | { method: 'openInDeck'; target: DeckTarget }
  | { method: 'selectProject'; projectName: string | null; opts?: { updateUrl?: boolean } };

/**
 * Test provider: records every call in `calls` (when given) and forwards it
 * to the matching `navigation` override (when given).
 */
export function TestDeckNavigationProvider({
  children,
  calls,
  navigation,
}: {
  children: ReactNode;
  calls?: DeckNavigationCall[];
  navigation?: Partial<DeckNavigation>;
}) {
  const value = useMemo<DeckNavigation>(() => ({
    openInDeck: (target) => {
      calls?.push({ method: 'openInDeck', target });
      navigation?.openInDeck?.(target);
    },
    selectProject: (projectName, opts) => {
      calls?.push({ method: 'selectProject', projectName, opts });
      navigation?.selectProject?.(projectName, opts);
    },
  }), [calls, navigation]);
  return <DeckNavigationProvider value={value}>{children}</DeckNavigationProvider>;
}
