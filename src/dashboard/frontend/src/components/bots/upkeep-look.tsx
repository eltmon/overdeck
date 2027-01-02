/**
 * PAN-8193 WI-2: when a managed bot looks around and what it suggests, in "Budget and upkeep" (`upkeep-page.tsx`).
 *
 * It costs something by itself only after somebody pressed "Switch on", below the next times and the highest cost. A scan that was skipped says why.
 */
import { type FormEvent, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  MANAGED_BOT_LOOK_PRESETS,
  type ManagedBotLookAround,
  type ManagedBotLookDays,
  type ManagedBotLookSettings,
  type ManagedBotLookSource,
  type ManagedBotNextStep,
  type ManagedBotUpkeepRun,
} from '@overdeck/contracts';

import { useMoneyFormat } from '../../lib/displayCurrency';
import { browserTimeZone } from '../chat/ConversationScheduleDialog';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { Boxes, Fact } from './automation-form';
import { safeLinkHref } from './botTaskModel';
import { touchable } from './chats-thread';
import { goToBots } from './managedBotChatsApi';
import { decideStep, lookNow, previewLook, saveLook, upkeepKey, type UpkeepRun } from './managedBotUpkeepApi';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const INPUT = `${formStyles.input} ${touchable} mt-1`;
const LINK = 'text-primary underline-offset-2 hover:underline';

const SOURCES: readonly (readonly [ManagedBotLookSource, string])[] = [
  ['requests', 'Requests that wait for an answer'], ['reviews', 'Pull requests that wait for a review'], ['checks', 'Checks that fail'], ['stale', 'Work nobody touched for a week'],
];
const KINDS: Record<ManagedBotLookSource, string> = { requests: 'Waits for an answer', reviews: 'Review', checks: 'Failed checks', stale: 'Not touched for a week' };
const DAYS: Record<ManagedBotLookDays, string> = { weekdays: 'Monday to Friday', 'every-day': 'Every day' };
const OWN = 'own';

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const countOf = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;

/** What one time of upkeep came to, and what it cost. `made`: what it makes, in the singular. */
export function UpkeepRunText({ run, made }: { run: ManagedBotUpkeepRun; made: string }) {
  const { formatCost } = useMoneyFormat();
  const cost = run.estimateUsd === null && run.actualUsd === null ? null : run.actualUsd === null ? 'Cost not known' : formatCost(run.actualUsd);
  const result = run.state === 'running' ? 'It runs now.' : run.state === 'skipped' ? 'Skipped.' : run.state === 'failed' ? 'Failed.' : run.code === 'nothing-new' ? null : `${countOf(run.made, `new ${made}`)}.`;
  return <><time dateTime={run.startedAt}>{when(run.startedAt)}</time>: {[result, run.reason, cost && `${cost}.`].filter(Boolean).join(' ')}</>;
}

export function UpkeepRuns({ runs, made }: { runs: readonly ManagedBotUpkeepRun[]; made: string }) {
  if (runs.length < 2) return null;
  return (
    <details className="mt-3">
      <summary className={`cursor-pointer text-sm text-foreground ${touchable} flex items-center`}>Earlier times</summary>
      <ul className="mt-1 divide-y divide-border rounded-lg border border-border">
        {runs.slice(1).map((run) => <li key={run.id} className="break-words px-4 py-2 text-sm text-foreground"><UpkeepRunText run={run} made={made} /></li>)}
      </ul>
    </details>
  );
}

function LookForm({ botId, look, onRun, onClose }: { botId: string; look: ManagedBotLookAround; onRun: UpkeepRun; onClose: () => void }) {
  const { formatCost } = useMoneyFormat();
  const { settings } = look;
  // The version somebody reads stays the version a save replaces, also when the page loads a newer one meanwhile.
  const [revision, setRevision] = useState(look.revision);
  const [form, setForm] = useState(() => {
    const preset = settings === null ? MANAGED_BOT_LOOK_PRESETS[0]! : MANAGED_BOT_LOOK_PRESETS.find(({ days, times }) => days === settings.days && times.join() === settings.times.join());
    return {
      preset: preset?.id ?? OWN, days: settings?.days ?? 'weekdays' as ManagedBotLookDays, times: (settings ?? preset)!.times.join(', '), timeZone: settings?.timeZone ?? browserTimeZone(),
      from: settings === null ? '21:00' : settings.quiet?.from ?? '', until: settings === null ? '07:00' : settings.quiet?.until ?? '', sources: settings?.sources ?? SOURCES.map(([source]) => source),
    };
  });
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const set = (change: Partial<typeof form>) => setForm({ ...form, ...change });
  const preset = MANAGED_BOT_LOOK_PRESETS.find(({ id }) => id === form.preset);
  const next: ManagedBotLookSettings = {
    enabled: true, days: preset?.days ?? form.days, times: preset?.times ?? form.times.split(/[\s,]+/).filter(Boolean), timeZone: form.timeZone.trim(),
    quiet: form.from === '' && form.until === '' ? null : { from: form.from, until: form.until }, sources: form.sources,
  };
  const preview = useQuery({
    queryKey: upkeepKey(botId, 'look-preview', JSON.stringify(next)), placeholderData: keepPreviousData, retry: false, networkMode: 'always',
    queryFn: async () => {
      const answer = await previewLook(botId, next);
      if (!answer.ok) throw new Error(answer.failure.error);
      return answer.value;
    },
  });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (isSaving) return;
    setIsSaving(true);
    setError(null);
    const answer = await onRun(() => saveLook(botId, next, revision), 'Saved. The bot looks around at these times.', { isForm: true });
    setIsSaving(false);
    if (answer.ok) return onClose();
    if (answer.failure.code !== 'stale-revision') return setError(answer.failure.error);
    setError('Somebody changed this meanwhile. What is saved now stands above. Save again to replace it with yours.');
    setRevision((answer.failure as { revision?: number }).revision ?? revision);
  }

  return (
    <form aria-label="Look around" className="mt-3 rounded-lg border border-border p-4" onSubmit={(event) => void save(event)} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm text-foreground">When
          <select className={INPUT} autoFocus value={form.preset} onChange={(event) => set({ preset: event.target.value })}>
            {MANAGED_BOT_LOOK_PRESETS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            <option value={OWN}>Own times</option>
          </select>
        </label>
        <label className="block text-sm text-foreground">Time zone
          <input className={INPUT} required value={form.timeZone} onChange={(event) => set({ timeZone: event.target.value })} />
        </label>
        {!preset && (
          <>
            <label className="block text-sm text-foreground">Times, such as 08:00, 13:30
              <input className={INPUT} required value={form.times} onChange={(event) => set({ times: event.target.value })} />
            </label>
            <label className="block text-sm text-foreground">Days
              <select className={INPUT} value={form.days} onChange={(event) => set({ days: event.target.value as ManagedBotLookDays })}>
                {Object.entries(DAYS).map(([days, label]) => <option key={days} value={days}>{label}</option>)}
              </select>
            </label>
          </>
        )}
        <label className="block text-sm text-foreground">Quiet from
          <input type="time" className={INPUT} value={form.from} onChange={(event) => set({ from: event.target.value })} />
        </label>
        <label className="block text-sm text-foreground">Quiet until
          <input type="time" className={INPUT} value={form.until} onChange={(event) => set({ until: event.target.value })} />
        </label>
      </div>
      <div className="mt-3"><Boxes legend="What it looks at" options={SOURCES} chosen={form.sources} onChange={(sources) => set({ sources })} /></div>
      <section aria-label="What it would do" aria-live="polite" data-testid="bot-look-preview" className="mt-3 rounded-lg border border-border p-3 text-sm text-foreground">
        {preview.isPending && <p>Working out the next times…</p>}
        {preview.error && <p>{preview.error.message}</p>}
        {preview.data && !preview.error && (
          <>
            <p>The next times:</p>
            <ol>{preview.data.next.map(({ at, local }) => <li key={at}><time dateTime={at}>{local}</time></li>)}</ol>
            <p className="mt-2">This costs money by itself: {countOf(preview.data.scansPerWeek, 'time')} a week, each at most {formatCost(preview.data.maxUsd)}. When nothing is new, it costs nothing.</p>
          </>
        )}
      </section>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
        <button type="submit" className={PRIMARY} aria-disabled={isSaving}>{settings?.enabled ? 'Save' : 'Switch on'}</button>
      </div>
    </form>
  );
}

export function SourceLink({ step }: { step: Pick<ManagedBotNextStep, 'url' | 'title'> }) {
  const { url, title } = step;
  const issueId = /^\/issues\/([A-Z][A-Z0-9]*-\d+)$/.exec(url)?.[1];
  if (issueId) return <IssueAnchor issueId={issueId} className={LINK} />;
  const view = (['items', 'approvals'] as const).find((name) => url === `/bots?view=${name}`);
  if (view) return <a href={url} className={LINK} onClick={(event) => { event.preventDefault(); goToBots({ view }); }}>{view === 'items' ? 'Open the items' : 'Open what waits for you'}</a>;
  const href = safeLinkHref(url);
  return href === null ? null : <a href={href} target="_blank" rel="noopener noreferrer" className={LINK} aria-label={`Look at it: ${plain(title)}`}>Look at it</a>;
}

/** Eight in the morning on the next day, on the clock of this browser. */
function tomorrow(): string {
  const at = new Date();
  at.setDate(at.getDate() + 1);
  at.setHours(8, 0, 0, 0);
  return at.toISOString();
}

function Step({ step, mayChange, onRun }: { step: ManagedBotNextStep; mayChange: boolean; onRun: UpkeepRun }) {
  const { id, version, source, projectKey, evidence, why } = step;
  const title = plain(step.title);
  const [isBusy, setIsBusy] = useState(false);
  const run = async (decision: Parameters<typeof decideStep>[1], done: string) => {
    if (isBusy) return;
    setIsBusy(true);
    await onRun(() => decideStep(id, decision), done);
    setIsBusy(false);
  };
  return (
    <li data-testid="bot-next-step" className="px-4 py-3">
      <p className="break-words text-sm font-medium text-foreground">{title}</p>
      {why && <p className="mt-1 break-words text-sm text-foreground">{plain(why)}</p>}
      <p className="mt-1 break-words text-xs text-muted-foreground">{[KINDS[source], projectKey && plain(projectKey), plain(evidence)].filter(Boolean).join(' · ')} <SourceLink step={step} /></p>
      {mayChange && (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className={PRIMARY} aria-label={`Start: ${title}`} aria-disabled={isBusy} onClick={() => void run({ version, decision: 'start' }, 'The bot has it. Its answer comes in a chat of its own.')}>Start</button>
          <button type="button" className={BUTTON} aria-label={`Ask again tomorrow: ${title}`} aria-disabled={isBusy} onClick={() => void run({ version, decision: 'snooze', until: tomorrow() }, 'It comes back tomorrow.')}>Tomorrow</button>
          <button type="button" className={BUTTON} aria-label={`Dismiss: ${title}`} aria-disabled={isBusy} onClick={() => void run({ version, decision: 'dismiss' }, 'It stays away until something changes there.')}>Dismiss</button>
        </div>
      )}
    </li>
  );
}

export function UpkeepLook({ botId, look, onRun }: { botId: string; look: ManagedBotLookAround; onRun: UpkeepRun }) {
  const [isOpen, setIsOpen] = useState(false);
  const { settings, revision, next, blocked, runs, steps, mayChange } = look;
  const isOn = settings?.enabled === true;
  const isRunning = runs[0]?.state === 'running';
  return (
    <section aria-labelledby="bot-look-heading" className="mt-8">
      <h2 id="bot-look-heading" tabIndex={-1} className="text-base font-medium text-foreground">Look around</h2>
      <p className="mt-1 text-sm text-muted-foreground">The bot reads what is open and suggests what to do next. It changes nothing and writes to nobody.</p>
      {blocked && <p data-testid="bot-look-blocked" className="mt-2 break-words rounded-lg border border-border px-4 py-3 text-sm text-foreground"><span className="font-medium">It would be skipped now.</span> {blocked.reason}</p>}
      <dl className="mt-2 grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <Fact name="When">{isOn ? `${DAYS[settings.days]} at ${settings.times.join(', ')} (${settings.timeZone})${settings.quiet ? `\nQuiet from ${settings.quiet.from} until ${settings.quiet.until}` : ''}` : 'Off. It looks around only when you ask.'}</Fact>
        {next.length > 0 && <Fact name="Next">{next.map(({ local }) => local).join('\n')}</Fact>}
        <Fact name="Last time">{runs[0] ? <UpkeepRunText run={runs[0]} made="suggestion" /> : 'Never'}</Fact>
      </dl>
      {mayChange
        ? (
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={BUTTON} aria-expanded={isOpen} aria-label={isOn ? 'Change when it looks around' : 'Set up when it looks around'} onClick={() => setIsOpen(!isOpen)}>{isOn ? 'Change' : 'Set up'}</button>
            {isOn && <button type="button" className={BUTTON} aria-label="Switch off looking around" onClick={() => void onRun(() => saveLook(botId, { ...settings, enabled: false }, revision), 'It does not look around by itself any more.')}>Switch off</button>}
            <button type="button" className={BUTTON} aria-label="Look now: look around" aria-disabled={isRunning} onClick={() => { if (!isRunning) void onRun(() => lookNow(botId), 'The bot looks around. What it finds appears here.'); }}>{isRunning ? 'It looks around…' : 'Look now'}</button>
          </div>
        )
        : <p className="mt-2 text-xs text-muted-foreground">Only the operator can change it, signed in to this page.</p>}
      {isOpen && <LookForm botId={botId} look={look} onRun={onRun} onClose={() => setIsOpen(false)} />}
      <UpkeepRuns runs={runs} made="suggestion" />
      <h3 className="mt-4 text-sm font-medium text-foreground">Suggestions</h3>
      {steps.length === 0
        ? <p className="mt-1 text-sm text-muted-foreground">No suggestions now.</p>
        : <ul aria-label="Suggestions" className="mt-1 divide-y divide-border rounded-lg border border-border">{steps.map((step) => <Step key={`${step.id}:${step.version}`} step={step} mayChange={mayChange} onRun={onRun} />)}</ul>}
    </section>
  );
}
