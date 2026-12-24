/** The epic page's conversations: the epic's own and those of its tickets (PAN-7139). */
import type { EpicReadResponse } from '@overdeck/contracts';

import { openConversationRoute } from '../chat/ConversationMachineBanner';
import type { EpicConversation } from '../issue-detail/useIssueConversations';
import { compactModelName } from '../../lib/model-names';
import { HARNESS_BRANDS } from '../shared/branding';
import { StateDot } from './EpicParts';

export function EpicConversations({ epic, conversations }: { epic: EpicReadResponse; conversations: readonly EpicConversation[] }) {
  return (
    <section aria-label="Conversations" data-testid="epic-conversations" className="space-y-2">
      <div className="flex min-h-[30px] items-center gap-2">
        <h2 className="text-[15px] font-medium text-foreground">Conversations</h2>
        <span className="font-mono-ui text-[12px] text-muted-foreground">{conversations.length}</span>
      </div>
      <ul className="overflow-hidden rounded-md border border-border bg-card">
        {conversations.map((row) => (
          <li key={`${row.origin ?? 'local'}:${row.name}`} className="border-t border-border first:border-t-0">
            <button type="button" onClick={() => openConversationRoute(row.name)} className="list-row flex w-full gap-2 px-3 py-2 text-left">
              <span className="mt-[2px]"><StateDot tone={row.asks ? 'warning' : row.isWorking ? 'info' : 'muted'} /></span>
              <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">
                <span className="block text-[13px] font-medium text-foreground [overflow-wrap:anywhere]">{row.title ?? row.name}</span>
                <span className="block">{[row.asks, row.harness ? HARNESS_BRANDS[row.harness].label : null, row.model ? compactModelName(row.model) : null].filter(Boolean).join(' · ')}</span>
                <span className="block">{row.ticket ? `Comes with ${row.ticket}` : `Works on ${epic.key}`}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
