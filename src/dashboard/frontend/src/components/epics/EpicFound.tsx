/**
 * What the operator says about the pull requests that Overdeck found by a
 * ticket's key (PAN-7139). `EpicFound`: the dashed lines of one ticket, one
 * answer each. `EpicFoundList`: all of them in one list, answered with one
 * request. `EpicRelated`: the ones that only mention a ticket, and the ones the
 * operator left out. Until it is confirmed, a found pull request counts for
 * nothing. Undo removes the stored answer, and then it is asked again.
 */
import { useState } from 'react';
import type { EpicItem, EpicMention, EpicReadResponse, EpicTicket } from '@overdeck/contracts';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { toast } from 'sonner';

import { cn } from '../../lib/utils';
import { answerEpic, removeEpicItem, type EpicPair } from './epicApi';
import { epicFinds, epicTickets, shortPr, type EpicFind } from './epicModel';
import { BUTTON, EpicPanel, PrLink, QUIET_BUTTON, STRONG_BUTTON, Tag } from './EpicParts';
import { foundStateText, prForge } from './epicText';
import { useEpicActions, type EpicDone } from './useEpic';

const pairOf = (ticket: Pick<EpicTicket, 'key'>, pr: { url: string }): EpicPair => ({ ticket: ticket.key, pr: pr.url });

/** One after another; the first failure stops it and is shown. */
async function removeAll(key: string, items: readonly EpicItem[]): Promise<void> {
  for (const { id } of items) await removeEpicItem(key, id);
}

/** Answers for one ticket and pull request, with Undo. A refusal is a toast. */
function useAnswerOne(epicKey: string) {
  const { run } = useEpicActions();
  const [busy, setBusy] = useState(false);
  const answer = (ticket: EpicTicket, pr: EpicMention, belongs: boolean) => {
    const pair = pairOf(ticket, pr);
    const text = belongs
      ? `${shortPr(pr)} now counts for ${ticket.key}`
      : `${shortPr(pr)} is not for ${ticket.key}. The pull request itself is unchanged.`;
    setBusy(true);
    void run(
      () => answerEpic(epicKey, { confirm: belongs ? [pair] : [], notThisTicket: belongs ? [] : [pair] }),
      (items): EpicDone => ({ text, undo: () => removeAll(epicKey, items) }),
    ).then((error) => {
      setBusy(false);
      if (error) toast.error(error);
    });
  };
  return { busy, answer };
}

function FoundLine({ epicKey, ticket, pr }: { epicKey: string; ticket: EpicTicket; pr: EpicMention }) {
  const { busy, answer } = useAnswerOne(epicKey);
  return (
    <div data-testid={`epic-found-${ticket.key}-${shortPr(pr)}`} className="col-span-full flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-dashed border-border px-2 py-[5px] text-[12px]">
      <div className="flex min-w-0 flex-[1_1_100%] flex-wrap items-center gap-x-2 @[560px]/work:flex-[1_1_0%]">
        <PrLink pr={pr} />
        <span className="text-muted-foreground">{foundStateText(pr.state)}</span>
        <Tag>Found, not confirmed</Tag>
      </div>
      <button type="button" disabled={busy} onClick={() => answer(ticket, pr, true)} aria-label={`Confirm ${shortPr(pr)} for ${ticket.key}`} className={BUTTON}>Confirm</button>
      <button type="button" disabled={busy} onClick={() => answer(ticket, pr, false)} aria-label={`Not this ticket: ${shortPr(pr)} is not for ${ticket.key}`} className={QUIET_BUTTON}>Not this ticket</button>
    </div>
  );
}

export function EpicFound({ epic, ticket }: { epic: EpicReadResponse; ticket: EpicTicket }) {
  return <>{ticket.found.map((pr) => <FoundLine key={pr.url} epicKey={epic.key} ticket={ticket} pr={pr} />)}</>;
}

/** The server takes this many answers in one request. */
const MAX_PAIRS = 500;

function answerButtonText(confirmed: number, leftOut: number): string {
  if (leftOut === 0) return confirmed === 1 ? 'Confirm 1' : `Confirm all ${confirmed}`;
  return confirmed === 0 ? `Leave out ${leftOut}` : `Confirm ${confirmed}, leave out ${leftOut}`;
}

function FindLine({ find: { ticket, pr }, ticked, disabled, onToggle }: { find: EpicFind; ticked: boolean; disabled: boolean; onToggle: () => void }) {
  const matched = pr.matchedBy.includes('branch') ? `matched branch ${pr.headRef}` : 'matched title';
  const facts = [`For ${ticket.key}`, foundStateText(pr.state), pr.author ? `by ${pr.author}` : null, matched].filter(Boolean).join(' · ');
  return (
    <li className="border-t border-border first:border-t-0">
      <label className="flex cursor-pointer items-start gap-2.5 px-[2px] py-[7px] text-[12px]">
        <input type="checkbox" checked={ticked} disabled={disabled} onChange={onToggle} className="mt-[3px] shrink-0 accent-primary" />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span className="font-mono-ui text-body-foreground">{pr.repository} {prForge(pr.url) === 'GitLab' ? '!' : '#'}{pr.number}</span>
          {' '}<span className="font-medium text-foreground">{pr.title}</span>
          <span className="block text-muted-foreground">{facts}</span>
        </span>
      </label>
    </li>
  );
}

/**
 * The list keeps the pairs that it opened with. One that is found later is
 * offered by a button, so the request never names a pull request that the
 * operator has not seen. One that was answered in another window leaves it.
 */
export function EpicFoundList({ epic, onClose }: { epic: EpicReadResponse; onClose: () => void }) {
  const finds = epicFinds(epic);
  const [ids, setIds] = useState<readonly string[]>(() => finds.slice(0, MAX_PAIRS).map((find) => find.id));
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { run } = useEpicActions();

  const byId = new Map(finds.map((find) => [find.id, find]));
  const listed = ids.flatMap((id) => byId.get(id) ?? []);
  const late = finds.filter((find) => !ids.includes(find.id));
  const addable = late.slice(0, MAX_PAIRS - listed.length);
  const confirmed = listed.filter((find) => !unticked.has(find.id));
  const leftOut = listed.filter((find) => unticked.has(find.id));

  const toggle = (id: string) => {
    const next = new Set(unticked);
    if (!next.delete(id)) next.add(id);
    setUnticked(next);
  };
  const send = () => {
    const pairs = (from: readonly EpicFind[]) => from.map(({ ticket, pr }) => pairOf(ticket, pr));
    const text = [confirmed.length > 0 ? `${confirmed.length} confirmed` : null, leftOut.length > 0 ? `${leftOut.length} left out` : null].filter(Boolean).join(', ');
    setSending(true);
    setError(null);
    void run(
      () => answerEpic(epic.key, { confirm: pairs(confirmed), notThisTicket: pairs(leftOut) }),
      (items): EpicDone => ({ text, undo: () => removeAll(epic.key, items) }),
    ).then((failure) => {
      setSending(false);
      setError(failure);
      if (!failure) onClose();
    });
  };

  return (
    <EpicPanel
      title="Do these pull requests belong here?"
      lead="Their branch or title names a ticket of this epic. They count only after you confirm them. Untick the ones that don't belong, such as a throwaway branch."
      label="Found pull requests" testId="epic-found-list" className="mb-2.5" onClose={onClose}
    >
      <ul className="mt-2 max-h-[60vh] overflow-y-auto">
        {listed.map((find) => <FindLine key={find.id} find={find} ticked={!unticked.has(find.id)} disabled={sending} onToggle={() => toggle(find.id)} />)}
      </ul>
      {late.length > 0 ? (
        <p className="flex flex-wrap items-center gap-2 border-t border-border py-[7px] text-[12px] text-muted-foreground">
          {late.length} more found
          {addable.length > 0
            ? <button type="button" disabled={sending} onClick={() => setIds([...listed, ...addable].map((find) => find.id))} className={BUTTON}>Add to the list</button>
            : ' · answer these first'}
        </p>
      ) : null}
      {error ? <p role="alert" className="mt-2 text-[12px] text-destructive-foreground">{error}</p> : null}
      {listed.length > 0 ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 text-[12px] text-muted-foreground">
            {leftOut.length > 0
              ? `${leftOut.length} left out: marked "Not this ticket". You can bring ${leftOut.length === 1 ? 'it' : 'them'} back under Maybe related.`
              : 'You are asked once for each.'}
          </span>
          <button type="button" disabled={sending} onClick={send} className={cn(STRONG_BUTTON, 'ml-auto')}>{answerButtonText(confirmed.length, leftOut.length)}</button>
        </div>
      ) : null}
    </EpicPanel>
  );
}

const RELATED_ROW = 'flex min-w-0 flex-wrap items-center gap-2 border-t border-border px-3.5 py-2 text-[12px]';
const RELATED_TEXT = 'min-w-0 flex-[1_1_100%] text-muted-foreground [overflow-wrap:anywhere] @[560px]/work:flex-[1_1_0%]';

function MentionLine({ epicKey, ticket, pr }: { epicKey: string; ticket: EpicTicket; pr: EpicMention }) {
  const [asking, setAsking] = useState(false);
  const { busy, answer } = useAnswerOne(epicKey);
  return (
    <li className={RELATED_ROW}>
      <span className={RELATED_TEXT}><PrLink pr={pr} /> {pr.title} · only mentions {ticket.key}</span>
      {asking ? (
        <>
          <span className="text-foreground">Attach to {ticket.key}?</span>
          <button type="button" onClick={() => setAsking(false)} className={BUTTON}>Cancel</button>
          <button type="button" disabled={busy} onClick={() => answer(ticket, pr, true)} className={STRONG_BUTTON}>Attach</button>
        </>
      ) : <button type="button" onClick={() => setAsking(true)} aria-label={`Attach ${shortPr(pr)} to ${ticket.key}`} className={BUTTON}>Attach…</button>}
    </li>
  );
}

function LeftOutLine({ epicKey, ticket, pr }: { epicKey: string; ticket: EpicTicket; pr: EpicTicket['leftOut'][number] }) {
  const { run } = useEpicActions();
  const [busy, setBusy] = useState(false);
  const bringBack = () => {
    setBusy(true);
    void run(() => removeEpicItem(epicKey, pr.itemId), {
      text: `${shortPr(pr)} is no longer left out of ${ticket.key}`,
      undo: () => answerEpic(epicKey, { confirm: [], notThisTicket: [pairOf(ticket, pr)] }),
    }).then((error) => {
      setBusy(false);
      if (error) toast.error(error);
    });
  };
  return (
    <li className={RELATED_ROW}>
      <span className={RELATED_TEXT}><PrLink pr={pr} /> Not {ticket.key}, says you</span>
      <button type="button" disabled={busy} onClick={bringBack} aria-label={`Bring back ${shortPr(pr)} for ${ticket.key}`} className={BUTTON}>Bring back</button>
    </li>
  );
}

export function EpicRelated({ epic }: { epic: EpicReadResponse }) {
  const [open, setOpen] = useState(false);
  const tickets = epicTickets(epic);
  const count = tickets.reduce((sum, ticket) => sum + ticket.mentions.length + ticket.leftOut.length, 0);
  if (count === 0) return null;
  return (
    <section data-testid="epic-related" className="border-t border-border">
      <h3>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="list-group-bar flex w-full items-center gap-2 px-3.5 py-2 text-left text-[12px] font-medium text-foreground">
          {open ? <ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0" />}
          Maybe related <span className="font-normal text-muted-foreground">{count} · Not counted</span>
        </button>
      </h3>
      {open ? (
        <ul>
          {tickets.flatMap((ticket) => ticket.mentions.map((pr) => <MentionLine key={`${ticket.key} ${pr.url}`} epicKey={epic.key} ticket={ticket} pr={pr} />))}
          {tickets.flatMap((ticket) => ticket.leftOut.map((pr) => <LeftOutLine key={pr.itemId} epicKey={epic.key} ticket={ticket} pr={pr} />))}
        </ul>
      ) : null}
    </section>
  );
}
