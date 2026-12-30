/** "Open next", with the page's one primary button, and the progress of the needed tickets (PAN-7139). */
import type { EpicReadResponse } from '@overdeck/contracts';
import { ExternalLink } from 'lucide-react';

import { openConversationRoute } from '../chat/ConversationMachineBanner';
import { IssuePeek } from '../issue-detail/IssuePeek';
import type { EpicConversation } from '../issue-detail/useIssueConversations';
import { cn } from '../../lib/utils';
import { epicNext, epicProgress, epicTickets, type EpicNextItem, type EpicSegment } from './epicModel';
import { EPIC_TRACKER_NAMES } from './epicText';
import { openEpicTicket } from './useEpic';
import { useEpicWordOf } from './useEpicWordOf';

const PRIMARY = 'inline-flex min-h-[40px] shrink-0 items-center justify-center gap-[6px] rounded-md bg-primary px-3.5 text-[13px] font-medium text-primary-foreground hover:brightness-110 @[720px]:min-h-[32px]';

function NextButton({ action }: { action: NonNullable<EpicNextItem['action']> }) {
  if ('href' in action) {
    return <a href={action.href} target="_blank" rel="noopener noreferrer" className={PRIMARY}>{action.label}<ExternalLink aria-hidden className="h-3.5 w-3.5" /></a>;
  }
  if ('ticket' in action) {
    const { ticket } = action;
    return <IssuePeek issueId={ticket.key}><button type="button" onClick={() => openEpicTicket(ticket)} className={PRIMARY}>{action.label}</button></IssuePeek>;
  }
  return <button type="button" onClick={() => openConversationRoute(action.conversation.name)} className={PRIMARY}>{action.label}</button>;
}

const SEGMENT_CLASSES: Record<EpicSegment, string> = { finished: 'bg-success', merged: 'bg-muted-foreground', open: 'bg-border' };

function Progress({ epic }: { epic: EpicReadResponse }) {
  const tracker = EPIC_TRACKER_NAMES[epic.tracker];
  const tickets = epicTickets(epic);
  if (tickets.length === 0) {
    return epic.children === 'unsupported'
      ? <>Overdeck cannot list the tickets of a {tracker} issue. Attach its pull requests and conversations here.</>
      : <>{tracker} has no tickets under {epic.key}.</>;
  }
  const { segments, text } = epicProgress(epic);
  return (
    <>
      <span aria-hidden data-testid="epic-meter" className={cn('mb-[7px] flex', segments.length > 40 ? 'gap-px' : 'gap-1')}>
        {segments.map((segment, index) => <span key={index} className={cn('h-1 min-w-0 flex-1 rounded-sm', SEGMENT_CLASSES[segment])} />)}
      </span>
      {text}
      {tickets.some((ticket) => ticket.optional || ticket.replaced) ? <span className="text-muted-foreground"> Optional and replaced tickets don't count.</span> : null}
    </>
  );
}

export function EpicNext({ epic, conversations }: { epic: EpicReadResponse; conversations: readonly EpicConversation[] }) {
  const next = epicNext(epic, conversations, useEpicWordOf());
  return (
    <section aria-label="Open next" data-testid="epic-next" data-kind={next.kind} className="rounded-md border border-border bg-card">
      <div className="flex flex-col gap-2.5 px-4 py-3.5 @[720px]:flex-row @[720px]:items-center @[720px]:gap-4">
        <div className="min-w-0 flex-1">
          <div className="eyebrow">Open next</div>
          <h2 className="text-[16px] font-medium leading-snug text-foreground [overflow-wrap:anywhere]">{next.title}</h2>
          <p className="text-[13px] text-body-foreground [overflow-wrap:anywhere]">{next.text}</p>
        </div>
        {next.action ? <NextButton action={next.action} /> : null}
      </div>
      <p data-testid="epic-progress" className="border-t border-border px-4 pb-3 pt-[11px] text-[12px] text-body-foreground"><Progress epic={epic} /></p>
    </section>
  );
}
