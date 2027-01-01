/**
 * PAN-8193 WI-1: what a managed bot may spend, and what it was spent on, in "Budget and upkeep" (`upkeep-page.tsx`).
 *
 * What receipts show, what is set aside for a turn that runs, and the estimate of a turn without a receipt are three amounts and
 * never added up on the screen. An actual amount nobody knows is said to be unknown, not 0.
 */
import { type FormEvent, useState } from 'react';
import { MANAGED_BOT_BUDGET_MAX_USD, MANAGED_BOT_MAX_RUNNING_MAX, type ManagedBotBudget, type ManagedBotLimits, type ManagedBotSpend, type ManagedBotSpendKind, type ManagedBotSpendPeriod } from '@overdeck/contracts';

import { useMoneyFormat } from '../../lib/displayCurrency';
import { browserTimeZone } from '../chat/ConversationScheduleDialog';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { Fact } from './automation-form';
import { touchable } from './chats-thread';
import { changeBudget, type UpkeepRun } from './managedBotUpkeepApi';

const BUTTON = `${formStyles.button} ${touchable}`;
const INPUT = `${formStyles.input} ${touchable} mt-1`;

const KIND_WORDS: Record<ManagedBotSpendKind, string> = { chat: 'Chat', item: 'Item', rule: 'Rule', work: 'Work on an issue', worker: 'Worker', suggestion: 'Look around', memory: 'Tidy the memory' };
const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** A reset is a midnight on the clock of the budget, which can be another one than that of the browser. */
const resetAt = (iso: string, timeZone: string): string => `${new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone })} (${timeZone})`;

type Cost = (usd: number | null | undefined) => string;

function periodText({ limitUsd, settledUsd, heldUsd, unknownUsd, unknownTurns, leftUsd }: ManagedBotSpendPeriod, cost: Cost): string {
  return [
    limitUsd === null ? `${cost(settledUsd)} spent` : `${cost(settledUsd)} of ${cost(limitUsd)} spent`,
    heldUsd > 0 && `${cost(heldUsd)} set aside for what runs`,
    unknownTurns > 0 && `${unknownTurns} ${unknownTurns === 1 ? 'turn' : 'turns'} without a known amount${unknownUsd > 0 ? `, estimated at ${cost(unknownUsd)}` : ''}`,
    leftUsd !== null && `${cost(Math.max(0, leftUsd))} left`,
  ].filter(Boolean).join(' · ');
}

function BudgetForm({ botId, limits, onRun, onClose }: { botId: string; limits: ManagedBotLimits; onRun: UpkeepRun; onClose: () => void }) {
  const { budget } = limits;
  // The version somebody reads stays the version a save replaces, also when the page loads a newer one meanwhile.
  const [revision, setRevision] = useState(limits.revision);
  const [form, setForm] = useState(() => ({
    dailyUsd: String(budget?.dailyUsd ?? ''), monthlyUsd: String(budget?.monthlyUsd ?? ''), turnUsd: String(budget?.turnUsd ?? ''), maxRunning: String(budget?.maxRunning ?? ''), timeZone: budget?.timeZone ?? browserTimeZone(),
  }));
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (isSaving) return;
    const numberOf = (text: string): number | null => (text.trim() === '' ? null : Number(text));
    const next: ManagedBotBudget = {
      dailyUsd: numberOf(form.dailyUsd), monthlyUsd: numberOf(form.monthlyUsd), turnUsd: numberOf(form.turnUsd), maxRunning: numberOf(form.maxRunning), timeZone: form.timeZone.trim(),
    };
    if ((next.dailyUsd !== null || next.monthlyUsd !== null) && next.turnUsd === null) return setError('Say how much to set aside for each turn. Without it, two turns at once could spend the same money.');
    setIsSaving(true);
    setError(null);
    const answer = await onRun(() => changeBudget(botId, next, revision), 'The budget is saved. It counts from the next turn.', { isForm: true });
    setIsSaving(false);
    if (answer.ok) return onClose();
    if (answer.failure.code !== 'stale-revision') return setError(answer.failure.error);
    setError('Somebody changed the budget meanwhile. What is saved now stands above. Save again to replace it with yours.');
    setRevision((answer.failure as { revision?: number }).revision ?? revision);
  }

  const field = (key: keyof typeof form, label: string, limit: object) => (
    <label className="block text-sm text-foreground">{label}
      <input className={INPUT} value={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.value })} {...limit} />
    </label>
  );
  const amount = { type: 'number', inputMode: 'decimal', min: 0.01, max: MANAGED_BOT_BUDGET_MAX_USD, step: 'any', placeholder: 'No limit' };
  return (
    <form aria-label="Budget" className="mt-3 rounded-lg border border-border p-4" onSubmit={(event) => void save(event)} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        {field('dailyUsd', 'A day, in USD', { ...amount, autoFocus: true })}
        {field('monthlyUsd', 'A month, in USD', amount)}
        {field('turnUsd', 'Set aside for each turn, in USD', { ...amount, placeholder: limits.usualUsd === null ? '' : `An answer costs about ${limits.usualUsd.toFixed(2)}` })}
        {field('maxRunning', 'Turns at the same time', { type: 'number', inputMode: 'numeric', min: 1, max: MANAGED_BOT_MAX_RUNNING_MAX, step: 1, placeholder: 'No limit' })}
        {field('timeZone', 'Time zone', { required: true })}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">When less is left than one turn needs, new work waits until the day or the month is over. A turn that needs more than its amount takes what is left, and is stopped when nothing is.</p>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
        <button type="submit" className={`${formStyles.primaryButton} ${touchable}`} aria-disabled={isSaving}>Save</button>
      </div>
    </form>
  );
}

function SpendRow({ spend, cost }: { spend: ManagedBotSpend; cost: Cost }) {
  const { kind, requester, startedAt, endedAt, estimateUsd, actualUsd, code, model } = spend;
  const actual = actualUsd !== null ? cost(actualUsd) : endedAt === null ? 'still runs' : 'unknown, no receipt with a price';
  return (
    <li data-testid="bot-spend" className="px-4 py-2">
      <p className="break-words text-sm text-foreground">{KIND_WORDS[kind]}, for {plain(requester.label)}</p>
      <p className="break-words text-xs text-muted-foreground"><time dateTime={startedAt}>{when(startedAt)}</time> · {plain(model)} · Estimate: {estimateUsd === null ? 'unknown' : cost(estimateUsd)} · Actual: {actual}</p>
      {code === 'budget-stopped' && <p className="text-sm text-foreground">It was stopped because the budget was used up.</p>}
    </li>
  );
}

export function UpkeepBudget({ botId, limits, onRun }: { botId: string; limits: ManagedBotLimits; onRun: UpkeepRun }) {
  const { formatCost } = useMoneyFormat();
  const cost: Cost = (usd) => formatCost(usd);
  const [isOpen, setIsOpen] = useState(false);
  const { budget, day, month, running, pause, usualUsd, recent, mayChange } = limits;
  return (
    <section aria-labelledby="bot-budget-heading" className="mt-6">
      <h2 id="bot-budget-heading" tabIndex={-1} className="text-base font-medium text-foreground">Budget</h2>
      {pause && (
        <p role="status" data-testid="bot-budget-pause" className="mt-2 break-words rounded-lg border border-border px-4 py-3 text-sm text-foreground">
          <span className="font-medium">{pause.code === 'budget-not-enforceable' ? 'Starts nothing by itself.' : pause.until === null ? 'New work waits.' : `New work waits until ${budget === null ? when(pause.until) : resetAt(pause.until, budget.timeZone)}.`}</span> {plain(pause.reason)}
        </p>
      )}
      {budget === null && <p className="mt-1 text-sm text-muted-foreground">No budget yet, so this bot may spend what its work needs.</p>}
      <dl className="mt-2 grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <Fact name="Today">{periodText(day, cost)}</Fact>
        <Fact name="This month">{periodText(month, cost)}</Fact>
        {budget !== null && budget.turnUsd !== null && <Fact name="Each turn">{cost(budget.turnUsd)} is set aside before it starts</Fact>}
        <Fact name="At once">{budget !== null && budget.maxRunning !== null ? `${budget.maxRunning} at most, ` : ''}{running} {running === 1 ? 'runs' : 'run'} now</Fact>
        {usualUsd !== null && <Fact name="An answer">costs about {cost(usualUsd)}</Fact>}
        {budget !== null && <Fact name="Resets">The day: {resetAt(day.resetsAt, budget.timeZone)}{'\n'}The month: {resetAt(month.resetsAt, budget.timeZone)}</Fact>}
      </dl>
      {mayChange
        ? <button type="button" className={`${BUTTON} mt-3`} aria-expanded={isOpen} onClick={() => setIsOpen(!isOpen)}>{budget === null ? 'Set a budget' : 'Change the budget'}</button>
        : <p className="mt-2 text-xs text-muted-foreground">Only the operator can change it, signed in to this page.</p>}
      {isOpen && <BudgetForm botId={botId} limits={limits} onRun={onRun} onClose={() => setIsOpen(false)} />}
      <h3 className="mt-4 text-sm font-medium text-foreground">What it was spent on</h3>
      {recent.length === 0
        ? <p className="mt-1 text-sm text-muted-foreground">Nothing this month.</p>
        : <ul aria-label="What it was spent on" className="mt-1 max-h-80 divide-y divide-border overflow-y-auto rounded-lg border border-border" tabIndex={0}>{recent.map((spend) => <SpendRow key={spend.id} spend={spend} cost={cost} />)}</ul>}
    </section>
  );
}
