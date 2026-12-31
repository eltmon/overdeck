/**
 * PAN-8220: the dialog for a Needs-you item that has no page of its own. `item.open()` opens it by
 * default, so a press on any item leads to where it is answered. Mounted once in main.tsx.
 *
 * It closes when its item leaves the list and when something in it leads to another page. A chat place
 * is the exception to the first: allowing people ends the item while the dialog still has something to
 * say, so it goes on with the decision that it was opened with.
 */
import { useEffect } from 'react';
import { describePendingInput, needsYouAction } from '@overdeck/contracts';
import { type NeedsYouDialogItem, useNeedsYouDialogStore } from '../../lib/needsYouDialogStore';
import { useNeedsYou } from '../../lib/selectors/needsYou';
import { SETTINGS_SECTION_EVENT } from '../../lib/settingsSection';
import { useDashboardStore } from '../../lib/store';
import type { Decision } from '../../lib/useDecisions';
import { FRAMELESS } from '../activityFeed/NeedsYouSection';
import { navigateToIssue } from '../AgentPillPopoverRow';
import { ChatPlaceDialog } from '../ChatPlaceDialog';
import { DecisionCard } from '../DecisionCard';
import { RowButton } from '../home/sheet/RowButton';
import { Modal } from '../shared/Modal';
import { OpenTerminal, QuestionCard } from './QuestionCard';

/** A decision without a card of its own: what it waits for, and where to answer it. */
function PlainDecision({ decision, onLeave }: { decision: Decision; onLeave: () => void }) {
  // Only a real agent has a terminal; a notice has the source `agent` too.
  const isAgent = useDashboardStore((s) => decision.source === 'agent' && s.agentsById[decision.id] !== undefined);
  return (
    <div className="space-y-2 text-[12.5px]" data-testid="needs-you-dialog-fallback">
      {decision.pendingQuestionPrompt ? <p className="break-words text-foreground">{decision.pendingQuestionPrompt}</p> : null}
      <p className="text-body-foreground">{needsYouAction(decision.kinds) ?? describePendingInput(decision.kinds)}.</p>
      {decision.remote ? (
        <p className="text-muted-foreground">Answer it on {decision.machineLabel ?? 'the other machine'}: open Overdeck there.</p>
      ) : isAgent ? (
        <OpenTerminal subject={{ agentId: decision.id, source: decision.source, issueId: decision.issueId }} onLeave={onLeave} />
      ) : null}
    </div>
  );
}

function NeedsYouDialog({ opened, close }: { opened: NeedsYouDialogItem; close: () => void }) {
  const { items, dismissed } = useNeedsYou();
  const item = [...items, ...dismissed].find(({ key }) => key === opened.key);
  const decision = item?.decision ?? (opened.decision?.chatPlace ? opened.decision : undefined);
  const gone = !item && !decision;

  useEffect(() => {
    if (gone) close();
  }, [gone, close]);

  useEffect(() => {
    // Settings that is open already changes its section without a `popstate`.
    window.addEventListener('popstate', close);
    window.addEventListener(SETTINGS_SECTION_EVENT, close);
    return () => {
      window.removeEventListener('popstate', close);
      window.removeEventListener(SETTINGS_SECTION_EVENT, close);
    };
  }, [close]);

  if (gone) return null;
  if (decision?.chatPlace) return <ChatPlaceDialog notice={decision.chatPlace} onClose={close} />;
  const issueId = decision?.budgetHold || decision?.operatorPush ? decision.issueId : undefined;
  return (
    <Modal title={item?.title ?? decision?.label ?? ''} onClose={close}>
      <div className="space-y-3 py-4" data-testid="needs-you-dialog">
        {item?.subject ? <QuestionCard item={item} onLeave={close} /> : decision ? (
          <div className={FRAMELESS}>
            <DecisionCard decision={decision} renderRow={(plain) => <PlainDecision decision={plain} onLeave={close} />} />
          </div>
        ) : null}
        {/* The issue opens in the drawer, which lies below a dialog. */}
        {issueId ? <RowButton onClick={() => { close(); navigateToIssue(issueId); }}>Open issue</RowButton> : null}
      </div>
    </Modal>
  );
}

export function NeedsYouDialogHost() {
  const opened = useNeedsYouDialogStore((s) => s.item);
  const close = useNeedsYouDialogStore((s) => s.close);
  return opened ? <NeedsYouDialog key={opened.key} opened={opened} close={close} /> : null;
}
