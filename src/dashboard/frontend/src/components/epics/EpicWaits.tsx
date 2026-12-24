/**
 * "This pull request waits for that one" (PAN-7139): the waits of one open pull
 * request, and the panel that adds one. A wait is the operator's note. It never
 * hides or disables Merge. It renders inside the pull request's line, and its
 * waits and its panel take a line of their own.
 */
import { useId, useState, type FormEvent } from 'react';
import type { EpicListedPullRequest, EpicPullRequestPreview, EpicReadResponse, EpicWait, EpicWaitUntil } from '@overdeck/contracts';
import { Check, Hourglass, Plus, X } from 'lucide-react';
import { toast } from 'sonner';

import { cn } from '../../lib/utils';
import { addEpicItem, removeEpicItem, setEpicDeployed } from './epicApi';
import { closesLoop, epicEntries, prKey, shortPr } from './epicModel';
import { BUTTON, EpicPanel, FIELD, ICON_BUTTON, PrLink, QUIET_BUTTON, STRONG_BUTTON } from './EpicParts';
import { foundStateText, prForge, waitStatusText } from './epicText';
import { errorText, useEpicActions, type EpicDone } from './useEpic';

/** Adds a removed wait again. A deploy that the operator had confirmed is confirmed again. */
async function restoreWait(epicKey: string, { waitingUrl, pullRequest, until, confirmedAt }: EpicWait): Promise<void> {
  const { item } = await addEpicItem(epicKey, { kind: 'wait', subject: waitingUrl, target: pullRequest.url, until });
  if (confirmedAt && item) await setEpicDeployed(epicKey, item.id);
}

function WaitLine({ epicKey, wait }: { epicKey: string; wait: EpicWait }) {
  const { run } = useEpicActions();
  const [busy, setBusy] = useState(false);
  const { pullRequest, ticket, done, until, status } = wait;
  const name = shortPr(pullRequest);
  const act = (work: () => Promise<unknown>, said: EpicDone) => {
    setBusy(true);
    void run(work, said).then((error) => {
      setBusy(false);
      if (error) toast.error(error);
    });
  };
  const deployed = () => act(() => setEpicDeployed(epicKey, wait.id), {
    text: `${name} is marked as deployed by you`, undo: () => setEpicDeployed(epicKey, wait.id, true),
  });
  const remove = () => act(() => removeEpicItem(epicKey, wait.id), { text: 'Wait removed', undo: () => restoreWait(epicKey, wait) });
  const Icon = done ? Check : Hourglass;
  return (
    <div data-testid={`epic-wait-${wait.id}`} className="mt-1 flex min-w-0 basis-full flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5 text-[12px] @[560px]/work:flex-nowrap">
      <Icon aria-hidden className={cn('mt-[2px] h-3.5 w-3.5 shrink-0 self-start', done ? 'text-success' : 'text-muted-foreground')} />
      <p className="min-w-0 flex-[1_1_calc(100%-64px)] text-body-foreground [overflow-wrap:anywhere] @[560px]/work:flex-1">
        <span className="font-medium text-foreground">{done ? 'Waited' : 'Waits'} for <PrLink pr={pullRequest} /> to be {until}.</span>
        {' '}{waitStatusText(wait)}
        {pullRequest.author || ticket ? (
          <span className="text-muted-foreground"> {[pullRequest.author ? `By ${pullRequest.author}` : 'It is', ticket ? `for ${ticket}` : null].filter(Boolean).join(' ')}.</span>
        ) : null}
      </p>
      {status === 'deploy-not-visible' ? <button type="button" disabled={busy} onClick={deployed} className={BUTTON}>It's deployed</button> : null}
      {status === 'not-deployed' ? <button type="button" disabled={busy} onClick={deployed} className={QUIET_BUTTON}>It's deployed anyway</button> : null}
      <button type="button" disabled={busy} onClick={remove} aria-label={`Remove this wait for ${name}`} title="Remove this wait" className={cn(ICON_BUTTON, 'ml-auto')}>
        <X aria-hidden className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

interface Choice { url: string; name: string; detail: string; loop: boolean }

/** The epic's other open pull requests that this one does not wait for yet. */
function listedChoices(epic: EpicReadResponse, pullRequest: EpicListedPullRequest): Choice[] {
  const entries = epicEntries(epic);
  const seen = new Set([prKey(pullRequest.url), ...pullRequest.waits.map((wait) => prKey(wait.pullRequest.url))]);
  return entries.flatMap((entry) => entry.pullRequests.flatMap((pr): Choice[] => {
    if (pr.state !== 'open' || seen.has(prKey(pr.url))) return [];
    seen.add(prKey(pr.url));
    return [{ url: pr.url, name: shortPr(pr), detail: [entry.type === 'ticket' ? entry.id : null, pr.title].filter(Boolean).join(' · '), loop: closesLoop(pullRequest.url, pr.url, entries) }];
  }));
}

function ChoiceLine({ group, choice: { url, name, detail, loop }, chosen, onChoose }: { group: string; choice: Choice; chosen: boolean; onChoose: (url: string) => void }) {
  return (
    <label className={cn('flex items-start gap-2.5 border-t border-border px-[2px] py-[7px] text-[12px] first:border-t-0', !loop && 'cursor-pointer')}>
      <input type="radio" name={group} checked={chosen} disabled={loop} onChange={() => onChoose(url)} className="mt-[3px] shrink-0 accent-primary" />
      <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">
        <span className="font-mono-ui text-body-foreground">{name}</span> {detail}{loop ? ' · already waits for this one' : ''}
      </span>
    </label>
  );
}

const lookedUpDetail = (pr: EpicPullRequestPreview, known: boolean) =>
  [pr.title, pr.author ? `by ${pr.author}` : null, foundStateText(pr.state, pr.isDraft), known ? 'already in its waits' : null].filter(Boolean).join(' · ');

const UNTIL: ReadonlyArray<[EpicWaitUntil, string]> = [['merged', 'Merged'], ['deployed', 'Deployed']];

function WaitPanel({ epic, pullRequest, onClose }: { epic: EpicReadResponse; pullRequest: EpicListedPullRequest; onClose: () => void }) {
  const group = useId();
  const { run } = useEpicActions();
  const [chosen, setChosen] = useState<string | null>(null);
  const [until, setUntil] = useState<EpicWaitUntil>('merged');
  const [text, setText] = useState('');
  const [lookedUp, setLookedUp] = useState<Choice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ of: 'look-up' | 'add'; text: string } | null>(null);

  const listed = listedChoices(epic, pullRequest);
  const choices = lookedUp ? [lookedUp, ...listed.filter((choice) => prKey(choice.url) !== prKey(lookedUp.url))] : listed;
  const target = choices.find((choice) => choice.url === chosen && !choice.loop) ?? null;

  /** Reads the pull request without storing anything. */
  const lookUp = (event: FormEvent) => {
    event.preventDefault();
    const wanted = text.trim();
    if (!wanted || busy) return;
    setBusy(true);
    setError(null);
    void addEpicItem(epic.key, { kind: 'wait', subject: pullRequest.url, target: wanted, until }, true).then(({ item, pullRequest: read }) => {
      setBusy(false);
      if (!read) return;
      setLookedUp({ url: read.url, name: `${read.repository} ${prForge(read.url) === 'GitLab' ? '!' : '#'}${read.number}`, detail: lookedUpDetail(read, item !== null), loop: false });
      setChosen(read.url);
    }, (failure: unknown) => {
      setBusy(false);
      setError({ of: 'look-up', text: errorText(failure) });
    });
  };
  const add = () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    void run(() => addEpicItem(epic.key, { kind: 'wait', subject: pullRequest.url, target: target.url, until }), ({ item, created }): EpicDone => ({
      text: `${shortPr(pullRequest)} now waits for ${target.name}`,
      ...(created && item ? { undo: () => removeEpicItem(epic.key, item.id) } : {}),
    })).then((failure) => {
      setBusy(false);
      if (failure) setError({ of: 'add', text: failure });
      else onClose();
    });
  };

  return (
    <EpicPanel
      title={`What must happen before ${shortPr(pullRequest)} can merge?`} lead={`This is your note. It doesn't lock the merge on ${prForge(pullRequest.url)}.`}
      label={`Add a wait to ${shortPr(pullRequest)}`} testId="epic-wait-panel" onClose={onClose} className="mt-1 basis-full bg-background"
    >
      <form onSubmit={lookUp} className="mt-2 flex gap-2">
        <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Link, or owner/repo#number" aria-label="Pull request to wait for" className={FIELD} />
        <button type="submit" disabled={busy || !text.trim()} className={BUTTON}>Look up</button>
      </form>
      {error?.of === 'look-up' ? <p role="alert" className="mt-1.5 text-[12px] text-destructive-foreground [overflow-wrap:anywhere]">{error.text}</p> : null}
      <div role="radiogroup" aria-label="Pull requests" className="mt-1.5 max-h-[260px] overflow-y-auto">
        {choices.map((choice) => <ChoiceLine key={choice.url} group={group} choice={choice} chosen={choice.url === chosen} onChoose={setChosen} />)}
        {choices.length === 0 ? <p className="py-1.5 text-[12px] text-muted-foreground">This epic has no other open pull request. Paste a link to any one you can read.</p> : null}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">
        Wait until it is
        <span role="group" aria-label="Wait until it is" className="inline-flex overflow-hidden rounded-md border border-border">
          {UNTIL.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={until === value} onClick={() => setUntil(value)} className={cn('min-h-[28px] border-l border-border px-2.5 first:border-l-0', until === value ? 'bg-muted font-medium text-foreground' : 'hover:text-foreground')}>{label}</button>
          ))}
        </span>
        <button type="button" disabled={busy || !target} onClick={add} className={cn(STRONG_BUTTON, 'ml-auto')}>Add wait</button>
      </div>
      {error?.of === 'add' ? <p role="alert" className="mt-1.5 text-[12px] text-destructive-foreground [overflow-wrap:anywhere]">{error.text}</p> : null}
      {until === 'deployed' ? <p className="mt-2 text-[12px] text-muted-foreground">Overdeck sees a deploy only where release checks are set up for the repository. Everywhere else, you confirm it.</p> : null}
    </EpicPanel>
  );
}

export function EpicWaits({ epic, pullRequest }: { epic: EpicReadResponse; pullRequest: EpicListedPullRequest }) {
  const [open, setOpen] = useState(false);
  if (pullRequest.state !== 'open') return null;
  return (
    <>
      <button type="button" aria-expanded={open} aria-label={`${shortPr(pullRequest)} waits for…`} onClick={() => setOpen(!open)} className={QUIET_BUTTON}>
        <Plus aria-hidden className="h-3 w-3" />Waits for…
      </button>
      {pullRequest.waits.map((wait) => <WaitLine key={wait.id} epicKey={epic.key} wait={wait} />)}
      {open ? <WaitPanel epic={epic} pullRequest={pullRequest} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
