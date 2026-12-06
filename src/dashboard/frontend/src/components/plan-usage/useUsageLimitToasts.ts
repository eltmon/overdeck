/**
 * PAN-6057 WI-17: a toast when a session becomes held on a usage limit.
 *
 * Mounted once (LeftColumn). It listens to the held-sessions store that the
 * hold poll publishes, so it makes no request. Entries already held at the
 * first response are not news and do not toast; every entry that appears
 * later toasts once (an entry's identity is its session and first-seen time,
 * so a new limit on the same session toasts again).
 */
import { useEffect } from 'react';
import { toast } from 'sonner';
import type { UsageLimitHoldEntry } from '@overdeck/contracts';
import { readHeldSessions, subscribeHeldSessions } from '../../lib/useUsageLimitHoldEntry';
import { navigateToDecisionSubject } from '../../lib/navigateToDecision';

const entryKey = (entry: UsageLimitHoldEntry): string => `${entry.session}:${entry.since}`;

export function useUsageLimitToasts(): void {
  useEffect(() => {
    let seen: Set<string> | null = null;
    const observe = (state: ReturnType<typeof readHeldSessions>) => {
      if (!state.loaded) return;
      const entries = [...state.bySession.values()];
      if (seen === null) {
        seen = new Set(entries.map(entryKey));
        return;
      }
      for (const entry of entries) {
        const key = entryKey(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        toast.warning('Usage limit reached', {
          description: entry.label,
          action: {
            label: 'Open',
            onClick: () => navigateToDecisionSubject({
              id: entry.id,
              source: entry.kind === 'agent' ? 'agent' : 'conversation',
              issueId: entry.issueId ?? undefined,
            }),
          },
        });
      }
    };
    observe(readHeldSessions());
    return subscribeHeldSessions(observe);
  }, []);
}
