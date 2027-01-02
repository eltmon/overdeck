/**
 * PAN-8193 WI-3: how a managed bot tidies its memory, in "Budget and upkeep" (`upkeep-page.tsx`).
 *
 * The bot only proposes. Each change stands here with the text before and after, why, and where it comes from, and the operator decides on it.
 * What was done stays below with an undo of its own. The one thing that can happen without a question is a checkbox that is off at first.
 */
import { type FormEvent, useState } from 'react';
import type { ManagedBotTidy, ManagedBotTidyChange, ManagedBotTidyMode, ManagedBotTidySettings } from '@overdeck/contracts';

import { useMoneyFormat } from '../../lib/displayCurrency';
import { browserTimeZone } from '../chat/ConversationScheduleDialog';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { Fact } from './automation-form';
import { touchable } from './chats-thread';
import { decideTidyChange, saveTidy, tidyNow, type UpkeepRun } from './managedBotUpkeepApi';
import { UpkeepRuns, UpkeepRunText } from './upkeep-look';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const INPUT = `${formStyles.input} ${touchable} mt-1`;
const TEXT = 'whitespace-pre-wrap break-words';

const MODES: Record<ManagedBotTidyMode, string> = { off: 'Off', daily: 'Every day after 03:00, when there was something new', weekly: 'Every Monday after 03:00, when there was something new' };
const ACTIONS: Record<ManagedBotTidyChange['action'], string> = { add: 'New note', edit: 'Other text', delete: 'Remove' };
const DECISIONS = {
  accept: { label: 'Accept', name: 'Accept', done: 'Saved. You can undo it below.' },
  reject: { label: 'Reject', name: 'Reject', done: 'Nothing was changed.' },
  undo: { label: 'Undo', name: 'Undo', done: 'The change is undone.' },
} as const;

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function TidyForm({ botId, tidy, onRun, onClose }: { botId: string; tidy: ManagedBotTidy; onRun: UpkeepRun; onClose: () => void }) {
  const { formatCost } = useMoneyFormat();
  // The version somebody reads stays the version a save replaces, also when the page loads a newer one meanwhile.
  const [revision, setRevision] = useState(tidy.revision);
  const [form, setForm] = useState<ManagedBotTidySettings>(() => tidy.settings ?? { mode: 'daily', timeZone: browserTimeZone(), removeDuplicates: false });
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (isSaving) return;
    setIsSaving(true);
    setError(null);
    const answer = await onRun(() => saveTidy(botId, { ...form, timeZone: form.timeZone.trim() }, revision), 'Saved.', { isForm: true });
    setIsSaving(false);
    if (answer.ok) return onClose();
    if (answer.failure.code !== 'stale-revision') return setError(answer.failure.error);
    setError('Somebody changed this meanwhile. What is saved now stands above. Save again to replace it with yours.');
    setRevision((answer.failure as { revision?: number }).revision ?? revision);
  }

  return (
    <form aria-label="Tidy the memory" className="mt-3 rounded-lg border border-border p-4" onSubmit={(event) => void save(event)} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm text-foreground">When
          <select className={INPUT} autoFocus value={form.mode} onChange={(event) => setForm({ ...form, mode: event.target.value as ManagedBotTidyMode })}>
            {Object.entries(MODES).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
          </select>
        </label>
        <label className="block text-sm text-foreground">Time zone
          <input className={INPUT} required value={form.timeZone} onChange={(event) => setForm({ ...form, timeZone: event.target.value })} />
        </label>
      </div>
      <label className={`mt-3 flex items-center gap-2 text-sm text-foreground ${touchable}`}>
        <input type="checkbox" checked={form.removeDuplicates} onChange={(event) => setForm({ ...form, removeDuplicates: event.target.checked })} />
        Remove a fact that stands there twice, word for word, without asking me
      </label>
      {form.mode !== 'off' && <p className="mt-2 text-sm text-foreground">This costs money by itself: at most {formatCost(tidy.maxUsd)} for each project and for your private notes, each time. When nothing is new, it costs nothing.</p>}
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
        <button type="submit" className={PRIMARY} aria-disabled={isSaving}>Save</button>
      </div>
    </form>
  );
}

function Change({ change, decisions, onRun }: { change: ManagedBotTidyChange; decisions: readonly (keyof typeof DECISIONS)[]; onRun: UpkeepRun }) {
  const { id, version, action, projectKey, before, after, why, sources, state, isAutomatic, at } = change;
  const [isBusy, setIsBusy] = useState(false);
  const about = plain((before ?? after ?? '').slice(0, 80));
  const decide = async (decision: keyof typeof DECISIONS) => {
    if (isBusy) return;
    setIsBusy(true);
    await onRun(() => decideTidyChange(id, { decision, version }), DECISIONS[decision].done);
    setIsBusy(false);
  };
  return (
    <li data-testid="bot-tidy-change" className="px-4 py-3">
      <p className="break-words text-sm font-medium text-foreground">{ACTIONS[action]} · {projectKey === null ? 'Private to you' : `Fact for ${plain(projectKey)}`}</p>
      <p className="mt-1 break-words text-sm text-foreground">{plain(why)}</p>
      <dl className="mt-2 grid grid-cols-[56px_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg border border-border p-3 text-sm">
        {action !== 'add' && <><dt className="text-muted-foreground">Before</dt><dd className={TEXT}>{before === null ? 'This text cannot be read any more.' : <del>{plain(before)}</del>}</dd></>}
        <dt className="text-muted-foreground">After</dt>
        <dd className={TEXT}>{action === 'delete' ? 'No note' : after === null ? 'This text cannot be read any more.' : <ins className="no-underline">{plain(after)}</ins>}</dd>
      </dl>
      <ul aria-label="Where it comes from" className="mt-2 text-xs text-muted-foreground">
        {sources.map((source, index) => (
          <li key={index} className="break-words">{source.kind === 'note' ? 'Note' : 'Your message'} of <time dateTime={source.at}>{when(source.at)}</time>: {source.text === null ? 'not there any more' : plain(source.text)}</li>
        ))}
      </ul>
      {state !== 'open' && <p className="mt-1 text-xs text-muted-foreground"><time dateTime={at}>{when(at)}</time> · {state === 'undone' ? 'Undone' : isAutomatic ? 'Done without asking, as you allowed' : 'You accepted it'}{state === 'accepted' && !change.mayUndo ? '. The note was changed after that, so there is no undo here.' : ''}</p>}
      {decisions.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {decisions.map((decision) => (
            <button key={decision} type="button" className={decision === 'accept' ? PRIMARY : BUTTON} aria-label={`${DECISIONS[decision].name}: ${ACTIONS[action]}, ${about}`} aria-disabled={isBusy} onClick={() => void decide(decision)}>{DECISIONS[decision].label}</button>
          ))}
        </div>
      )}
    </li>
  );
}

const LIST = 'mt-1 divide-y divide-border rounded-lg border border-border';

export function TidyManagedBotUpkeep({ botId, tidy, onRun }: { botId: string; tidy: ManagedBotTidy; onRun: UpkeepRun }) {
  const [isOpen, setIsOpen] = useState(false);
  const { settings, next, blocked, runs, proposals, done } = tidy;
  const isRunning = runs[0]?.state === 'running';
  return (
    <section aria-labelledby="bot-tidy-heading" className="mt-8">
      <h2 id="bot-tidy-heading" tabIndex={-1} className="text-base font-medium text-foreground">Tidy the memory</h2>
      <p className="mt-1 text-sm text-muted-foreground">The bot looks for facts that stand there twice, are old or are missing. You decide on each change. It never touches its instructions or the private notes of somebody else.</p>
      {blocked && !isRunning && <p data-testid="bot-tidy-blocked" className="mt-2 break-words rounded-lg border border-border px-4 py-3 text-sm text-foreground"><span className="font-medium">It cannot tidy now.</span> {blocked.reason}</p>}
      <dl className="mt-2 grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <Fact name="When">{settings === null || settings.mode === 'off' ? 'Off. It tidies only when you ask.' : `${MODES[settings.mode]} (${settings.timeZone})`}</Fact>
        {next && <Fact name="Next">{when(next)}</Fact>}
        <Fact name="Duplicates">{settings?.removeDuplicates ? 'Removed without asking, when they are the same word for word' : 'It asks you first'}</Fact>
        <Fact name="Last time">{runs[0] ? <UpkeepRunText run={runs[0]} made="change" /> : 'Never'}</Fact>
      </dl>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={BUTTON} aria-expanded={isOpen} aria-label={settings ? 'Change when it tidies' : 'Set up when it tidies'} onClick={() => setIsOpen(!isOpen)}>{settings ? 'Change' : 'Set up'}</button>
        <button type="button" className={BUTTON} aria-label="Tidy now: the memory" aria-disabled={isRunning} onClick={() => { if (!isRunning) void onRun(() => tidyNow(botId), 'The bot tidies its memory. What it proposes appears here.'); }}>{isRunning ? 'It tidies…' : 'Tidy now'}</button>
      </div>
      {isOpen && <TidyForm botId={botId} tidy={tidy} onRun={onRun} onClose={() => setIsOpen(false)} />}
      <UpkeepRuns runs={runs} made="change" />
      <h3 className="mt-4 text-sm font-medium text-foreground">Proposals</h3>
      {proposals.length === 0
        ? <p className="mt-1 text-sm text-muted-foreground">Nothing to decide.</p>
        : <ul aria-label="Proposals" className={LIST}>{proposals.map((change) => <Change key={`${change.id}:${change.version}`} change={change} decisions={['accept', 'reject']} onRun={onRun} />)}</ul>}
      {done.length > 0 && (
        <>
          <h3 className="mt-4 text-sm font-medium text-foreground">Done</h3>
          <ul aria-label="Done" className={LIST}>{done.map((change) => <Change key={`${change.id}:${change.version}`} change={change} decisions={change.mayUndo ? ['undo'] : []} onRun={onRun} />)}</ul>
        </>
      )}
    </section>
  );
}
