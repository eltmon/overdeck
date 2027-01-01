/**
 * PAN-8200 WI-2: how a bot works with the operator: steering, tracking and delegation, for the computer and for one bot.
 *
 * Each of them is where a message or a form starts. The server never asks a habit whether something is allowed.
 */
import { type FormEvent, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ManagedBotHabitChoices, ManagedBotHabits } from '@overdeck/contracts';

import formStyles from '../shared/ModalForm.module.css';
import { touchable } from './bot-text';
import { MANAGED_BOT_HABITS_QUERY_KEY, saveManagedBotHabits, useManagedBotHabits } from './managedBotSurfacesApi';

type Habit = keyof ManagedBotHabits;
type Option = readonly [value: string, words: string];
const HABITS: readonly { readonly habit: Habit; readonly label: string; readonly options: readonly [Option, Option] }[] = [
  { habit: 'steering', label: 'What you write while the bot works', options: [['wait', 'waits for its turn'], ['now', 'goes into the turn that runs']] },
  { habit: 'tracking', label: 'Work you send', options: [['true', 'gets an item in its list'], ['false', 'gets no item']] },
  { habit: 'delegation', label: 'Workers for that work', options: [['true', 'may be asked for'], ['false', 'are not asked for']] },
];
const UNSET = '';

function HabitsForm({ botId, title }: { botId: string | null; title: string }) {
  const queryClient = useQueryClient();
  const { data, error } = useManagedBotHabits(botId);
  const [changed, setChanged] = useState<ManagedBotHabitChoices | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  if (!data) return error ? <p role="alert" className="mt-2 text-sm text-destructive">Could not load the settings. {error.message}</p> : <p className="mt-2 text-sm text-muted-foreground">Loading…</p>;
  const choices = changed ?? data.choices;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (isSaving || !data) return;
    setIsSaving(true);
    setNotice('');
    setFailure(null);
    const answer = await saveManagedBotHabits(botId, choices, data.revision);
    // Also after a refusal: another screen was first. What was chosen here stays, next to what is saved now.
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_HABITS_QUERY_KEY });
    setIsSaving(false);
    if (!answer.ok) return setFailure(answer.failure.error);
    setChanged(null);
    setNotice('Saved. It counts from the next message and the next work.');
  }

  return (
    <form aria-label={title} className="mt-2 space-y-3 rounded-lg border border-border p-4" onSubmit={(event) => void save(event)}>
      <p className="text-sm font-medium text-foreground">{title}</p>
      {HABITS.map(({ habit, label, options }) => {
        const fallback = options.find(([value]) => value === String(data.fallback[habit]))?.[1];
        return (
          <label key={habit} className="block text-sm text-foreground">{label}
            <select
              className={`${formStyles.select} ${touchable} mt-1`}
              value={choices[habit] === null ? UNSET : String(choices[habit])}
              onChange={({ target: { value } }) => { setNotice(''); setChanged({ ...choices, [habit]: value === UNSET ? null : habit === 'steering' ? value : value === 'true' }); }}
            >
              <option value={UNSET}>{botId === null ? 'Overdeck decides' : 'As for all bots'}: {fallback}</option>
              {options.map(([value, words]) => <option key={value} value={value}>{words}</option>)}
            </select>
          </label>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={`${formStyles.button} ${touchable}`} disabled={changed === null || isSaving}>{isSaving ? 'Saving…' : 'Save'}</button>
        <p role="status" className="text-sm text-foreground">{notice}</p>
      </div>
      {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
    </form>
  );
}

export function HabitsOfBot({ botId, botName }: { botId: string; botName: string }) {
  return (
    <section aria-labelledby="bot-habits-heading" className="mt-8">
      <h2 id="bot-habits-heading" className="text-base font-medium text-foreground">How it works with you</h2>
      <p className="mt-1 text-sm text-muted-foreground">Where your messages and your work start. A step that needs your approval still needs it, and a budget still holds.</p>
      <HabitsForm botId={botId} title={`For ${botName}`} />
      <details className="mt-3">
        <summary className={`cursor-pointer text-sm text-foreground ${touchable} max-md:content-center`}>For all bots, where a bot has no choice of its own</summary>
        <HabitsForm botId={null} title="For all bots" />
      </details>
    </section>
  );
}
