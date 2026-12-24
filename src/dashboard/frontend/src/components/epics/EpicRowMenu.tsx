/**
 * What the operator can say about one row of an epic (PAN-7139): a ticket is
 * optional, or replaced by another one; a confirmed pull request is not this
 * ticket's after all; a loose pull request is detached. No choice changes the
 * tracker, and each can be taken back. It places its button and its panel in
 * the row's grid.
 */
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { EpicReadResponse, EpicTicket } from '@overdeck/contracts';
import { MoreHorizontal } from 'lucide-react';
import { toast } from 'sonner';

import { cn } from '../../lib/utils';
import { MenuItemButton, MenuOverlay, MenuSurface } from '../shared/ContextMenu';
import { addEpicItem, answerEpic, removeEpicItem } from './epicApi';
import { epicTickets, shortPr, type EpicWorkEntry } from './epicModel';
import { EpicPanel, ICON_BUTTON } from './EpicParts';
import { EPIC_TRACKER_NAMES } from './epicText';
import { useEpicActions, type EpicDone } from './useEpic';

interface Choice { label: string; work: () => Promise<unknown>; done: EpicDone }

function ticketChoices(epicKey: string, { key, optional, pullRequests }: EpicTicket): Choice[] {
  const mark = () => addEpicItem(epicKey, { kind: 'optional', subject: key });
  return [
    optional
      ? { label: 'Mark as needed', work: () => removeEpicItem(epicKey, optional.id), done: { text: `${key} is needed again`, undo: mark } }
      : { label: 'Mark as optional', work: mark, done: { text: `${key} is optional. It no longer counts as needed work.` } },
    ...pullRequests.filter((pr) => pr.itemId !== undefined).map((pr): Choice => {
      const pair = { ticket: key, pr: pr.url };
      return {
        label: `${shortPr(pr)} is not this ticket`,
        work: () => answerEpic(epicKey, { confirm: [], notThisTicket: [pair] }),
        done: {
          text: `${shortPr(pr)} is not for ${key}. The pull request itself is unchanged.`,
          undo: () => answerEpic(epicKey, { confirm: [pair], notThisTicket: [] }),
        },
      };
    }),
  ];
}

function ReplacePanel({ epic, ticket, onClose }: { epic: EpicReadResponse; ticket: EpicTicket; onClose: () => void }) {
  const { run } = useEpicActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const others = epicTickets(epic).filter((other) => other.key !== ticket.key && !other.replaced);
  const choose = (by: string) => {
    setBusy(true);
    setError(null);
    void run(() => addEpicItem(epic.key, { kind: 'replaced', subject: ticket.key, target: by }), ({ item }): EpicDone => ({
      text: `${ticket.key} is marked as replaced by ${by}`, ...(item ? { undo: () => removeEpicItem(epic.key, item.id) } : {}),
    })).then((failure) => {
      setBusy(false);
      if (failure) setError(failure);
      else onClose();
    });
  };
  return (
    <EpicPanel
      title={`Which ticket replaces ${ticket.key}?`} lead={`${ticket.key} then stops counting as needed work. Its status in ${EPIC_TRACKER_NAMES[epic.tracker]} stays as it is.`}
      label={`Replace ${ticket.key}`} testId="epic-replace-panel" className="col-span-full mt-1 bg-background" onClose={onClose}
    >
      {error ? <p role="alert" className="mt-1.5 text-[12px] text-destructive-foreground [overflow-wrap:anywhere]">{error}</p> : null}
      <ul className="mt-1.5 max-h-[260px] overflow-y-auto">
        {others.map((other) => (
          <li key={other.key} className="border-t border-border first:border-t-0">
            <button type="button" disabled={busy} onClick={() => choose(other.key)} className="list-row flex w-full items-baseline gap-2 px-[2px] py-[7px] text-left text-[12px]">
              <span className="shrink-0 font-mono-ui text-muted-foreground">{other.key}</span>
              <span className="min-w-0 text-foreground [overflow-wrap:anywhere]">{other.title}</span>
            </button>
          </li>
        ))}
        {others.length === 0 ? <li className="py-1.5 text-[12px] text-muted-foreground">This epic has no other ticket.</li> : null}
      </ul>
    </EpicPanel>
  );
}

export function EpicRowMenu({ epic, entry }: { epic: EpicReadResponse; entry: EpicWorkEntry }) {
  const { run } = useEpicActions();
  const [open, setOpen] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  const act = ({ work, done }: Choice) => {
    close();
    setBusy(true);
    void run(work, done).then((error) => {
      setBusy(false);
      if (error) toast.error(error);
    });
  };

  const ticket = entry.type === 'ticket' ? entry.ticket : null;
  const replaced = ticket?.replaced ?? null;
  const choices: Choice[] = entry.type === 'ticket' ? ticketChoices(epic.key, entry.ticket) : [{
    label: 'Detach',
    work: () => removeEpicItem(epic.key, entry.attached.id),
    done: {
      text: 'Detached. The pull request itself is unchanged.',
      undo: () => addEpicItem(epic.key, { kind: 'pull-request', subject: entry.attached.pullRequest.url }),
    },
  }];
  if (ticket && replaced) {
    choices.splice(1, 0, {
      label: 'Not replaced after all',
      work: () => removeEpicItem(epic.key, replaced.id),
      done: { text: `${ticket.key} is no longer replaced`, undo: () => addEpicItem(epic.key, { kind: 'replaced', subject: ticket.key, target: replaced.by }) },
    });
  }

  return (
    <>
      <button
        ref={trigger} type="button" disabled={busy} aria-label={`More for ${entry.id}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}
        className={cn(ICON_BUTTON, 'col-start-3 row-start-1 justify-self-end @[560px]/work:col-start-4')}
      >
        <MoreHorizontal aria-hidden className="h-3.5 w-3.5" />
      </button>
      {open ? createPortal(
        <>
          <MenuOverlay onClick={close} />
          <MenuSurface aria-label={`More for ${entry.id}`} anchorRef={trigger} anchorSide="bottom-end" returnFocusRef={trigger} onClose={close} className="fixed z-[1000]">
            {choices.map((choice) => <MenuItemButton key={choice.label} onClick={() => act(choice)}>{choice.label}</MenuItemButton>)}
            {ticket && !replaced ? <MenuItemButton onClick={() => { close(); setReplacing(true); }}>Replaced by another ticket…</MenuItemButton> : null}
          </MenuSurface>
        </>,
        document.body,
      ) : null}
      {ticket && replacing ? <ReplacePanel epic={epic} ticket={ticket} onClose={() => setReplacing(false)} /> : null}
    </>
  );
}
