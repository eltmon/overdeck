/**
 * PAN-8186 WI-3: the form that creates or edits a managed bot. It starts blank, and a field the
 * person leaves alone stays unset: the server fills it in, and "What will be saved" shows the
 * computer, agent, model, effort, projects and access it answers. The save sends the harness, model
 * and effort shown there, never an unset one, so the server cannot store another runtime than the
 * person saw; Save waits while the shown runtime does not fit the choices yet. A new model takes its
 * provider's harness, also in an edit. Nothing is written before the save, and saving starts no session.
 *
 * A bot stays on its computer, so an edit cannot change that field. An edit sends only what changed,
 * with the revision it was opened from; when the bot changed meanwhile, the form says so and offers
 * the current values.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  canRunManagedBot,
  EFFORT_LEVELS,
  type EffortLevel,
  MANAGED_BOT_AVATARS,
  MANAGED_BOT_HANDLE_MAX,
  MANAGED_BOT_NAME_MAX,
  MANAGED_BOT_PURPOSE_MAX,
  type ManagedBotAvatar,
  type ManagedBotEdit,
  type ManagedBotEntry,
  type ManagedBotField,
  type ManagedBotRuntime,
  type RuntimeName,
} from '@overdeck/contracts';

import { FLEET_PROJECTS_QUERY_KEY, loadFleetProjects, loadMachines, MACHINES_QUERY_KEY } from '../Settings/anywhere/machinesApi';
import { HARNESS_OPTIONS, HarnessSelect, ModelSelect, pickerEffortLevels, useAvailableModels, type Harness } from '../shared/ModelPicker';
import formStyles from '../shared/ModalForm.module.css';
import { BotAvatar } from './BotAvatar';
import { createManagedBot, editManagedBot, type ManagedBotFailure, previewManagedBot } from './managedBotsApi';

interface FormState {
  /** '' is this computer. */
  hostId: string;
  name: string;
  handle: string;
  purpose: string;
  avatar: ManagedBotAvatar;
  model?: string;
  harness?: RuntimeName;
  effort?: EffortLevel;
  projects: string[];
  skills: string;
}

const BLANK: FormState = { hostId: '', name: '', handle: '', purpose: '', avatar: MANAGED_BOT_AVATARS[0], projects: [], skills: '' };

function stateOf(bot: ManagedBotEntry | null): FormState {
  return bot === null
    ? BLANK
    : { ...bot.runtime, hostId: bot.hostId, name: bot.name, handle: bot.handle, purpose: bot.purpose, avatar: bot.avatar, projects: bot.projects, skills: bot.skills.join(', ') };
}

const skillsOf = (text: string): string[] => [...new Set(text.split(',').map((skill) => skill.trim()).filter((skill) => skill !== ''))].sort();
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().every((entry, index) => entry === [...b].sort()[index]);

function changesOf(bot: ManagedBotEntry, form: FormState, runtime: ManagedBotRuntime): ManagedBotEdit {
  const skills = skillsOf(form.skills);
  return {
    ...(form.name.trim() === bot.name ? {} : { name: form.name.trim() }),
    ...(form.handle.trim() === bot.handle ? {} : { handle: form.handle.trim() }),
    ...(form.purpose.trim() === bot.purpose ? {} : { purpose: form.purpose.trim() }),
    ...(form.avatar === bot.avatar ? {} : { avatar: form.avatar }),
    ...(runtime.model === bot.runtime.model ? {} : { model: runtime.model }),
    ...(runtime.harness === bot.runtime.harness ? {} : { harness: runtime.harness }),
    ...(runtime.effort === bot.runtime.effort ? {} : { effort: runtime.effort }),
    ...(same(form.projects, bot.projects) ? {} : { projects: form.projects }),
    ...(same(skills, bot.skills) ? {} : { skills }),
  };
}

/** The choices a runtime is resolved from: a preview is current while these are the same. */
const runtimeKey = (choice: { hostId?: string } & Partial<ManagedBotRuntime>): string =>
  JSON.stringify([choice.hostId ?? '', choice.model ?? null, choice.harness ?? null, choice.effort ?? null]);

/** `value` once it has stayed the same for `ms`. */
export function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  const key = JSON.stringify(value);
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  });
  useEffect(() => {
    const timer = setTimeout(() => setSettled(latest.current), ms);
    return () => clearTimeout(timer);
  }, [key, ms]);
  return settled;
}

export interface ManagedBotFormProps {
  /** Null creates a bot. */
  bot: ManagedBotEntry | null;
  /** What a new bot starts with, instead of a blank form. */
  start?: Partial<Pick<FormState, 'name' | 'projects' | 'model' | 'harness'>>;
  onClose: () => void;
  onSaved: (bot: ManagedBotEntry) => void;
  /** Open the form again with the bot's current values. */
  onReload: () => void;
}

export function ManagedBotForm({ bot, start, onClose, onSaved, onReload }: ManagedBotFormProps) {
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState<FormState>(() => ({ ...stateOf(bot), ...start }));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<ManagedBotFailure | null>(null);
  const { groups, harnessPolicy } = useAvailableModels();
  const machines = useQuery({ queryKey: MACHINES_QUERY_KEY, queryFn: loadMachines, staleTime: 15_000, networkMode: 'always' });
  const fleetProjects = useQuery({ queryKey: FLEET_PROJECTS_QUERY_KEY, queryFn: loadFleetProjects, staleTime: 15_000, networkMode: 'always' });

  const selfId = machines.data?.self.environmentId;
  const hostId = form.hostId === '' ? selfId : form.hostId;
  const link = machines.data?.links.find((candidate) => candidate.environmentId === hostId);
  const hostOffline = link !== undefined && link.state !== 'online';
  const hostProjects = (fleetProjects.data?.projects ?? []).flatMap((project) => {
    const key = hostId === selfId ? project.local?.key : project.machines.find((machine) => machine.environmentId === hostId)?.key;
    return key === undefined ? [] : [key];
  });
  const projectChoices = [...new Set([...form.projects, ...hostProjects])].sort();

  const skills = skillsOf(form.skills);
  const input = {
    ...(form.hostId === '' ? {} : { hostId: form.hostId }),
    name: form.name.trim(),
    ...(form.handle.trim() === '' ? {} : { handle: form.handle.trim() }),
    purpose: form.purpose.trim(),
    avatar: form.avatar,
    ...(form.model === undefined ? {} : { model: form.model }),
    ...(form.harness === undefined ? {} : { harness: form.harness }),
    ...(form.effort === undefined ? {} : { effort: form.effort }),
    projects: form.projects,
    skills,
  };
  // The runtime shows before there is a name. Projects a bot already has stay valid while its computer is offline.
  const asked = useSettled({ ...input, name: input.name || 'bot', projects: form.projects.filter((key) => !bot?.projects.includes(key)) }, 250);
  // An edit that leaves the runtime alone keeps it as it is, also when it could not be chosen today.
  const keepsRuntime = bot !== null && form.model === bot.runtime.model && form.harness === bot.runtime.harness && form.effort === bot.runtime.effort;
  const preview = useQuery({
    queryKey: ['managed-bot-preview', asked],
    queryFn: async () => ({ runtime: runtimeKey(asked), answer: await previewManagedBot(asked) }),
    enabled: !keepsRuntime,
    placeholderData: (previous) => previous,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
  });
  const answer = !keepsRuntime && preview.data?.runtime === runtimeKey(input) ? preview.data.answer : undefined;
  const planned = keepsRuntime
    ? { host: { label: link?.label ?? bot.hostLabel, local: bot.hostId === selfId }, handle: bot.handle, runtime: bot.runtime }
    : answer?.ok ? answer.value : null;
  const checking = !keepsRuntime && answer === undefined;
  const previewFailure = answer && !answer.ok ? answer.failure : null;
  const shown = failure ?? previewFailure;
  const model = form.model ?? planned?.runtime.model ?? '';
  // A refused default still needs a control to choose another harness with.
  const harness = form.harness ?? planned?.runtime.harness ?? (previewFailure?.field === 'harness' ? bot?.runtime.harness ?? 'claude-code' : undefined);
  const efforts = (model === '' ? undefined : pickerEffortLevels(model)) ?? EFFORT_LEVELS;

  const update = (patch: Partial<FormState>) => {
    setFailure(null);
    setForm((current) => ({ ...current, ...patch }));
  };

  useEffect(() => {
    formRef.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, []);
  useEffect(() => {
    if (!failure?.field) return;
    // The model and harness pickers are buttons inside a group; every other field is marked itself.
    (formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? formRef.current?.querySelector<HTMLElement>(`[data-field="${failure.field}"] button`))?.focus();
  }, [failure]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || checking) return;
    if (input.name === '') {
      setFailure({ code: 'invalid-field', field: 'name', error: 'Give the bot a name.' });
      return;
    }
    if (planned === null) {
      // Ask again: Overdeck may answer now. Only a runtime the person has seen is saved.
      const again = (await preview.refetch()).data?.answer;
      if (again && !again.ok) setFailure(again.failure);
      return;
    }
    const changes = bot === null ? null : changesOf(bot, form, planned.runtime);
    if (changes !== null && Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    setFailure(null);
    const result = bot === null || changes === null ? await createManagedBot({ ...input, ...planned.runtime }) : await editManagedBot(bot, changes);
    setSaving(false);
    if (result.ok) onSaved(result.value);
    else setFailure(result.failure);
  }

  const fieldError = (field: ManagedBotField) => (shown?.field === field ? shown.error : null);
  const invalid = (field: ManagedBotField) =>
    fieldError(field) === null ? {} : { 'aria-invalid': true as const, 'aria-describedby': `${id}-${field}-error` };
  const errorLine = (field: ManagedBotField): ReactNode =>
    fieldError(field) === null ? null : (
      <p id={`${id}-${field}-error`} role="alert" className={formStyles.error}>
        {fieldError(field)}
      </p>
    );
  const harnessLabel = (name: string) => HARNESS_OPTIONS.find((option) => option.id === name)?.label ?? name;

  return (
    <form
      ref={formRef}
      noValidate
      aria-label={bot === null ? 'Create a bot' : `Edit ${bot.name}`}
      data-testid="managed-bot-form"
      className="mt-3 rounded-lg border border-border bg-card px-4"
      onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || saving) return;
        event.preventDefault();
        onClose();
      }}
    >
      <div className={formStyles.form}>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className={formStyles.field}>
            <label className={formStyles.label} htmlFor={`${id}-name`}>Name</label>
            <input id={`${id}-name`} className={formStyles.input} maxLength={MANAGED_BOT_NAME_MAX} disabled={saving} value={form.name} {...invalid('name')} onChange={(event) => update({ name: event.target.value })} />
            {errorLine('name')}
          </div>
          <div className={formStyles.field}>
            <label className={formStyles.label} htmlFor={`${id}-handle`}>Handle</label>
            <input id={`${id}-handle`} className={formStyles.input} maxLength={MANAGED_BOT_HANDLE_MAX + 1} disabled={saving} placeholder={form.name.trim() === '' ? 'from the name' : planned?.handle} value={form.handle} {...invalid('handle')} onChange={(event) => update({ handle: event.target.value })} />
            {errorLine('handle')}
          </div>
        </div>

        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor={`${id}-purpose`}>Purpose</label>
          <textarea id={`${id}-purpose`} className={formStyles.textarea} rows={2} maxLength={MANAGED_BOT_PURPOSE_MAX} disabled={saving} value={form.purpose} {...invalid('purpose')} onChange={(event) => update({ purpose: event.target.value })} />
          {errorLine('purpose')}
        </div>

        <fieldset className={formStyles.field} disabled={saving}>
          <legend className={formStyles.label}>Avatar</legend>
          <div className="mt-1.5 flex flex-wrap gap-2">
            {MANAGED_BOT_AVATARS.map((avatar) => (
              <label key={avatar} className="relative cursor-pointer">
                <input type="radio" name={`${id}-avatar`} aria-label={avatar} className="peer sr-only" checked={form.avatar === avatar} onChange={() => update({ avatar })} />
                <span className="flex h-9 w-9 items-center justify-center rounded-md border border-border text-muted-foreground peer-checked:border-primary peer-checked:text-primary peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-primary">
                  <BotAvatar avatar={avatar} />
                </span>
              </label>
            ))}
          </div>
          {errorLine('avatar')}
        </fieldset>

        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor={`${id}-host`}>Computer</label>
          <select id={`${id}-host`} className={formStyles.select} disabled={saving || bot !== null} value={form.hostId === selfId ? '' : form.hostId} {...invalid('hostId')} onChange={(event) => update({ hostId: event.target.value, projects: [] })}>
            <option value="">{machines.data ? `${machines.data.self.label} (this computer)` : 'This computer'}</option>
            {(machines.data?.links ?? []).map((candidate) => (
              <option key={candidate.id} value={candidate.environmentId}>
                {candidate.label}{candidate.state === 'online' ? '' : ' (offline)'}
              </option>
            ))}
            {bot !== null && bot.hostId !== selfId && link === undefined && <option value={bot.hostId}>{bot.hostLabel}</option>}
          </select>
          {errorLine('hostId')}
          {bot !== null && <p className={formStyles.hint}>A bot stays on the computer it was created for.</p>}
          {hostOffline && <p className={formStyles.hint}>{link.label} is offline. You can save the bot now; it can work when that computer is back.</p>}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <fieldset className={formStyles.field} disabled={saving} data-field="model" aria-labelledby={`${id}-model`} aria-describedby={fieldError('model') === null ? undefined : `${id}-model-error`}>
            <span id={`${id}-model`} className={formStyles.label}>Model</span>
            <ModelSelect labelId={`${id}-model`} label="Model" groups={groups} value={model} selectedHarness={harness as Harness | undefined} onChange={(next, row) => update({ model: next, harness: row?.harness })} />
            {errorLine('model')}
          </fieldset>
          <fieldset className={formStyles.field} disabled={saving} data-field="harness" aria-labelledby={`${id}-harness`} aria-describedby={fieldError('harness') === null ? `${id}-harness-hint` : `${id}-harness-error`}>
            <span id={`${id}-harness`} className={formStyles.label}>Harness</span>
            {harness === undefined
              ? <p className={formStyles.hint}>Set by the model.</p>
              : <HarnessSelect labelId={`${id}-harness`} value={harness as Harness} modelId={model} harnessPolicy={harnessPolicy} onChange={(next) => { if (next !== harness || planned === null) update({ harness: next }); }} />}
            {errorLine('harness')}
            <p id={`${id}-harness-hint`} className={formStyles.hint}>For now only Claude Code can answer in chats.{harness === undefined || canRunManagedBot(harness) ? '' : ' This bot can be saved, but it does not answer yet.'}</p>
          </fieldset>
          <div className={formStyles.field}>
            <label className={formStyles.label} htmlFor={`${id}-effort`}>Effort</label>
            <select id={`${id}-effort`} className={formStyles.select} disabled={saving} value={form.effort ?? ''} {...invalid('effort')} onChange={(event) => update({ effort: event.target.value === '' ? undefined : event.target.value as EffortLevel })}>
              {bot === null && <option value="">Default</option>}
              {[...new Set([...efforts, ...(form.effort ? [form.effort] : [])])].map((level) => <option key={level} value={level}>{level}</option>)}
            </select>
            {errorLine('effort')}
          </div>
          <div className={formStyles.field}>
            <label className={formStyles.label} htmlFor={`${id}-skills`}>Skills</label>
            <input id={`${id}-skills`} className={formStyles.input} disabled={saving} placeholder="release-notes, docs" value={form.skills} {...invalid('skills')} onChange={(event) => update({ skills: event.target.value })} />
            {errorLine('skills')}
          </div>
        </div>

        <fieldset className={formStyles.field} disabled={saving}>
          <legend className={formStyles.label}>Projects it may work in</legend>
          {projectChoices.length === 0
            ? <p className={formStyles.hint}>{fleetProjects.isPending ? 'Loading projects…' : fleetProjects.isError ? 'Could not load the projects.' : 'No projects found on the chosen computer. You can add them later.'}</p>
            : (
                <div className="mt-1.5 flex max-h-40 flex-wrap gap-x-5 gap-y-1 overflow-y-auto">
                  {projectChoices.map((key) => (
                    <label key={key} className="flex min-h-8 items-center gap-2 text-sm text-foreground">
                      <input type="checkbox" checked={form.projects.includes(key)} onChange={(event) => update({ projects: event.target.checked ? [...form.projects, key] : form.projects.filter((entry) => entry !== key) })} />
                      {key}
                    </label>
                  ))}
                </div>
              )}
          {errorLine('projects')}
        </fieldset>

        <section aria-label="What will be saved" aria-busy={checking} data-testid="managed-bot-preview" className="rounded-md border border-border bg-background px-3 py-2 text-sm">
          <h3 className="font-medium text-foreground">What will be saved</h3>
          {planned === null ? (
            <p className="mt-1 text-muted-foreground">{previewFailure ? (previewFailure.field ? 'Correct the marked field to see it.' : previewFailure.error) : 'Checking…'}</p>
          ) : (
            <dl className="mt-1 grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-0.5 text-foreground [&>dd]:min-w-0 [&>dd]:break-words [&>dt]:text-muted-foreground">
              <dt>Computer</dt><dd>{planned.host.label}{planned.host.local ? ' (this computer)' : ''}</dd>
              <dt>Harness</dt><dd>{harnessLabel(planned.runtime.harness)}</dd>
              <dt>Model</dt><dd className="font-mono-ui">{planned.runtime.model}</dd>
              <dt>Effort</dt><dd>{planned.runtime.effort}</dd>
              <dt>Projects</dt><dd>{form.projects.length === 0 ? 'None' : [...form.projects].sort().join(', ')}</dd>
              <dt>Skills</dt><dd>{skills.length === 0 ? 'None' : skills.join(', ')}</dd>
              <dt>Access</dt><dd>{form.projects.length === 0 ? 'No project.' : 'Only the projects above.'} It cannot approve anything; approvals stay with you.</dd>
            </dl>
          )}
        </section>

        {failure && !failure.field && (
          <p role="alert" className={formStyles.error}>
            {failure.error}{' '}
            {failure.code === 'stale-revision' && <button type="button" className={formStyles.button} onClick={onReload}>Load current values</button>}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <p className="mr-auto text-sm text-muted-foreground">Saving starts no session.</p>
          <button type="button" className={formStyles.button} disabled={saving} onClick={onClose}>Cancel</button>
          <button type="submit" className={formStyles.primaryButton} disabled={saving || checking}>{saving ? 'Saving…' : bot === null ? 'Create bot' : 'Save changes'}</button>
        </div>
      </div>
    </form>
  );
}
