/**
 * PAN-8199: one ready-made job: what a bot with it would say, what it needs, and the form that makes the bot. See docs/managed-bots/library.md.
 *
 * The first result comes from records of Overdeck and asks no model. The form asks only for what is missing. The bot is saved with the
 * runtime that is shown, without an account or a tool, and its rule is a draft that stays off.
 */
import { type FormEvent, useId, useRef, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { canRunManagedBot, EFFORT_LEVELS, type ManagedBotJobChoices, type ManagedBotJobCost, type ManagedBotJobCreated, type ManagedBotJobPreview, type ManagedBotJobQuestion, MANAGED_BOT_JOB_ANSWER_MAX } from '@overdeck/contracts';

import { useMoneyFormat } from '../../lib/displayCurrency';
import { HARNESS_OPTIONS, type Harness, HarnessSelect, ModelSelect, pickerEffortLevels, useAvailableModels } from '../shared/ModelPicker';
import formStyles from '../shared/ModalForm.module.css';
import { Boxes, Fact, Field, sentence } from './automation-form';
import { plain, touchable } from './bot-text';
import { useChatDrafts } from './surfaces-drafts';
import { BUTTON, LibraryPage, LibrarySection, LINK, More, PANEL, PlainText, PRIMARY, ROWS, SourceCards } from './library-parts';
import { goToBots } from './managedBotChatsApi';
import { useSettled } from './ManagedBotForm';
import { createFromJob, libraryKey, previewJob, valueOf } from './managedBotLibraryApi';
import { MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';
import { SourceLink } from './upkeep-look';

/** Waits in the chat until the person sends it, so opening the chat asks no model. */
export const FIRST_ASK = 'Do your job once now, for what is there. Say what you could not read.';

/** The Home of a bot with a first message in it that is not sent. A text that somebody wrote there already stays. */
export function openFirstChat(botId: string, projects: readonly string[]): void {
  const key = `${botId}/home`;
  useChatDrafts.setState(({ drafts }) => (drafts[key] ? { drafts } : { drafts: { ...drafts, [key]: { text: FIRST_ASK, files: [], project: projects.length === 1 ? projects[0]! : '', operationId: crypto.randomUUID() } } }));
  goToBots({ bot: botId, chat: 'home' });
}

type Form = { -readonly [Key in keyof ManagedBotJobChoices]: ManagedBotJobChoices[Key] } & { answers: Record<string, string> };

/** What the runtime is chosen from. The one that is shown is current while these are the same. */
const runtimeKey = ({ harness, model, effort }: Form): string => JSON.stringify([harness ?? null, model ?? null, effort ?? null]);

function costText({ runsPerMonth, usdPerRun, price }: ManagedBotJobCost, { formatCost, formatPrice }: ReturnType<typeof useMoneyFormat>): string {
  const often = runsPerMonth === null ? 'With its rule on, it runs as often as that happens.' : `With its rule on, about ${runsPerMonth} runs a month.`;
  const each = usdPerRun === null ? 'None of your bots has answered with this model yet, so nobody knows what a run costs.'
    : `An answer of your bots with this model has cost ${formatCost(usdPerRun)} on average${runsPerMonth === null ? '' : `, so about ${formatCost(usdPerRun * runsPerMonth)} a month`}.`;
  return [often, each, price && `A million tokens cost ${formatPrice(price.input)} to read and ${formatPrice(price.output)} to write.`].filter(Boolean).join(' ');
}

export function LibraryJobPage({ jobId }: { jobId: string }) {
  const [form, setForm] = useState<Form>({ answers: {} });
  const [made, setMade] = useState<ManagedBotJobCreated | null>(null);
  const asked = useSettled(form, 400);
  const preview = useQuery({
    queryKey: libraryKey('job', jobId, JSON.stringify(asked)), queryFn: async () => ({ runtime: runtimeKey(asked), preview: await valueOf(previewJob(jobId, asked)) }), placeholderData: keepPreviousData, staleTime: 30_000, retry: false, networkMode: 'always',
  });
  const back = { label: 'Back to the jobs', go: () => goToBots({ view: 'library' }) };
  const data = preview.data?.preview;

  if (made) {
    return (
      <LibraryPage title={`${made.bot.name} is made, but not all of it`} back={back} notice={`${made.bot.name} is saved on ${made.bot.hostLabel}.`}>
        <ul aria-label="What is missing" className={ROWS}>{made.problems.map((problem) => <li key={problem} className="break-words px-4 py-3 text-sm text-destructive">{plain(problem)}</li>)}</ul>
        <p className="mt-3 text-sm text-foreground">You can write the instructions under “Memory and tools” of the bot, and a rule on the page of the rules.</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className={PRIMARY} onClick={() => openFirstChat(made.bot.id, made.bot.projects)}>Start a private chat</button>
          <button type="button" className={BUTTON} onClick={() => goToBots({ bot: made.bot.id, view: 'memory' })}>Memory and tools</button>
          <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'rules' })}>Rules</button>
        </div>
      </LibraryPage>
    );
  }
  return (
    <LibraryPage
      title={data?.job.title ?? 'A ready-made job'} intro={data?.job.purpose} back={back}
      problem={preview.error && { text: sentence(preview.error.message), isOld: data !== undefined, retry: () => void preview.refetch() }}
    >
      {preview.isPending && <p className="mt-4 text-sm text-muted-foreground">Looking at the job…</p>}
      {data && (
        <>
          <FirstResult preview={data} />
          <MakeForm jobId={jobId} preview={data} form={form} isChecking={preview.data?.runtime !== runtimeKey(form)} onChange={(change) => setForm({ ...form, ...change })} onMade={setMade} />
          <LibrarySection title="What it reads" hint="The bot gets none of this by itself. You connect it, and you allow each operation.">
            <SourceCards sources={data.sources} />
          </LibrarySection>
          <LibrarySection title="What it is told">
            <More title="All of its instructions"><PlainText label="Its instructions" text={data.instructions} /></More>
            <More title={`The task of its rule “${data.rule.name}”`}><PlainText label="The task of its rule" text={data.rule.task} /></More>
          </LibrarySection>
          {data.playbook && <InSteps playbook={data.playbook} />}
        </>
      )}
    </LibraryPage>
  );
}

function FirstResult({ preview: { first, job, chosen } }: { preview: ManagedBotJobPreview }) {
  const found = first.evidence.length > 0;
  return (
    <LibrarySection
      title="What you would get"
      hint={found ? 'Overdeck found this in its own records just now. No model was asked.' : chosen.length === 0 ? 'Choose a project below, and Overdeck looks what is there now.' : 'Overdeck found nothing to show for it now, so this is an example with made-up facts.'}
    >
      {found && (
        <ul aria-label="Found now" className={ROWS}>
          {first.evidence.map((one) => (
            <li key={`${one.url} ${one.title}`} className="break-words px-4 py-3 text-sm text-foreground">
              <p className="font-medium">{plain(one.title)}</p>
              <p className="text-muted-foreground">{plain(one.says)}</p>
              <SourceLink step={one} />
            </li>
          ))}
        </ul>
      )}
      {first.isPartial && <p className="mt-2 text-sm text-foreground">Some records could not be read now, so this is not all.</p>}
      {found
        ? <More title="An example of its answer, with made-up facts"><PlainText label={`An example of ${job.title}`} text={first.example} /></More>
        : <PlainText label={`An example of ${job.title}`} text={first.example} />}
    </LibrarySection>
  );
}

function MakeForm({ jobId, preview, form, isChecking, onChange, onMade }: {
  jobId: string; preview: ManagedBotJobPreview; form: Form; isChecking: boolean; onChange: (change: Partial<Form>) => void; onMade: (made: ManagedBotJobCreated) => void;
}) {
  const id = useId();
  const queryClient = useQueryClient();
  const money = useMoneyFormat();
  const formRef = useRef<HTMLFormElement>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Only after a try: nobody is told that an empty field is wrong before they had a chance to fill it. */
  const [hasTried, setHasTried] = useState(false);
  const { groups, harnessPolicy } = useAvailableModels();
  const { job, bot, projects, chosen, problems, rule, cost, skills } = preview;
  const picked = form.projects ?? chosen;
  const isOpen = (question: ManagedBotJobQuestion): boolean => question.required && (form.answers[question.id] ?? '').trim() === '';
  const required = job.questions.filter((question) => question.required);
  const optional = job.questions.filter((question) => !question.required);
  const missing = [...(picked.length === 0 ? ['a project'] : []), ...required.filter(isOpen).map(({ ask }) => `“${ask}”`)];
  const runtime = bot?.runtime;
  const model = form.model ?? runtime?.model ?? '';
  const efforts = (model === '' ? undefined : pickerEffortLevels(model)) ?? EFFORT_LEVELS;
  const set = (change: Partial<Form>) => {
    setError(null);
    onChange(change);
  };
  const answer = (question: string, text: string) => set({ answers: { ...form.answers, [question]: text } });
  const question = (one: ManagedBotJobQuestion) => (
    <Field key={one.id} label={one.ask} hint={`${one.kind === 'people' ? 'Names of accounts at GitHub, with commas between them. Only these people can start its rule.' : one.required ? '' : 'You can leave this empty.'} For example: ${one.example}`.trim()}>
      <input className={`${formStyles.input} ${touchable}`} maxLength={MANAGED_BOT_JOB_ANSWER_MAX} required={one.required} aria-invalid={hasTried && isOpen(one)} value={form.answers[one.id] ?? ''} onChange={(event) => answer(one.id, event.target.value)} />
    </Field>
  );

  async function make(event: FormEvent) {
    event.preventDefault();
    if (isSaving) return;
    setHasTried(true);
    if (missing.length > 0) {
      setError(`Still missing: ${missing.join(', ')}.`);
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-missing="true"] input')?.focus());
      return;
    }
    // The bot is saved with the runtime that is shown, so that has to be known.
    if (!runtime || isChecking) return setError(isChecking ? 'Overdeck still checks your choices. Try again in a moment.' : 'Overdeck cannot choose a model now. What is wrong stands above.');
    setIsSaving(true);
    setError(null);
    const result = await createFromJob(jobId, { ...form, ...runtime, projects: picked });
    setIsSaving(false);
    if (!result.ok) return setError(sentence(result.failure.error));
    for (const queryKey of [MANAGED_BOTS_QUERY_KEY, libraryKey('jobs')]) void queryClient.invalidateQueries({ queryKey });
    if (result.value.problems.length > 0) return onMade(result.value);
    openFirstChat(result.value.bot.id, result.value.bot.projects);
  }

  return (
    <form ref={formRef} aria-label="Make the bot" noValidate className={PANEL} onSubmit={(event) => void make(event)}>
      <h2 className="text-base font-medium text-foreground">Make the bot</h2>
      <div className={`${formStyles.form} mt-1`}>
        <Field label="Name"><input className={`${formStyles.input} ${touchable}`} value={form.name ?? job.title} onChange={(event) => set({ name: event.target.value })} /></Field>
        {projects.length > 1 && (job.isAcross ? (
          <div data-missing={hasTried && picked.length === 0}><Boxes legend="Projects it looks at" options={projects.map((key) => [key, key] as const)} chosen={picked} onChange={(next) => set({ projects: next })} /></div>
        ) : (
          <Field label="Project">
            <select className={`${formStyles.select} ${touchable}`} required aria-invalid={hasTried && picked.length === 0} value={picked[0] ?? ''} onChange={(event) => set({ projects: event.target.value === '' ? [] : [event.target.value] })}>
              <option value="">Choose a project</option>
              {projects.map((key) => <option key={key} value={key}>{key}</option>)}
            </select>
          </Field>
        ))}
        {required.map(question)}
      </div>
      {optional.length > 0 && <More title={`Questions that make it better (${optional.length})`}><div className={formStyles.form}>{optional.map(question)}</div></More>}
      {skills.length > 0 && (
        <More title={`Skills that help (${skills.length})`}>
          {skills.some(({ installed }) => installed) && (
            <Boxes legend="Give it these skills" options={skills.filter(({ installed }) => installed).map(({ name }) => [name, name] as const)} chosen={form.skills ?? []} onChange={(next) => set({ skills: next })} />
          )}
          {skills.filter(({ installed }) => !installed).map(({ name }) => <p key={name} className="mt-1 text-sm text-muted-foreground">{name} is not installed on this computer. The Skills page shows what you can add. The job works without it.</p>)}
        </More>
      )}
      <More title="Another model, harness, effort or handle">
        <div className="mt-2 grid gap-4 sm:grid-cols-2">
          <div className={formStyles.field}>
            <span id={`${id}-model`} className={formStyles.label}>Model</span>
            <ModelSelect labelId={`${id}-model`} label="Model" groups={groups} value={model} selectedHarness={(form.harness ?? runtime?.harness) as Harness | undefined} onChange={(next, row) => set({ model: next, harness: row?.harness })} />
          </div>
          {(form.harness ?? runtime?.harness) && (
            <div className={formStyles.field}>
              <span id={`${id}-harness`} className={formStyles.label}>Harness</span>
              <HarnessSelect labelId={`${id}-harness`} value={(form.harness ?? runtime?.harness) as Harness} modelId={model} harnessPolicy={harnessPolicy} onChange={(next) => set({ harness: next })} />
            </div>
          )}
          <Field label="Effort">
            <select className={`${formStyles.select} ${touchable}`} value={form.effort ?? ''} onChange={(event) => set({ effort: event.target.value === '' ? undefined : event.target.value })}>
              <option value="">Default</option>
              {efforts.map((level) => <option key={level} value={level}>{level}</option>)}
            </select>
          </Field>
          <Field label="Handle"><input className={`${formStyles.input} ${touchable}`} placeholder={bot?.handle} value={form.handle ?? ''} onChange={(event) => set({ handle: event.target.value === '' ? undefined : event.target.value })} /></Field>
        </div>
      </More>
      <dl data-testid="bot-job-facts" aria-busy={isChecking} className="mt-4 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        {bot && <Fact name="Runs with">{`${HARNESS_OPTIONS.find((option) => option.id === bot.runtime.harness)?.label ?? bot.runtime.harness}, ${bot.runtime.model}, ${bot.runtime.effort} effort, on ${bot.host}, as @${bot.handle}.${canRunManagedBot(bot.runtime.harness) ? '' : ' For now only Claude Code can answer in chats, so this bot can be saved and does not answer yet.'}`}</Fact>}
        {cost && <Fact name="Cost">{`A chat costs when you write in it. ${costText(cost, money)}`}</Fact>}
        <Fact name="May">{`${picked.length === 0 ? 'Nothing before you choose a project.' : `Read the files of ${picked.join(', ')}.`} It gets no account, no tool and no right to approve.`}</Fact>
        <Fact name="Rule">{`“${rule.name}” is saved as a draft and stays off. When you switch it on, it runs: ${rule.when}. It then may: ${rule.actions.join(', ')}.`}</Fact>
      </dl>
      {problems.length > 0 && (
        <ul aria-label="What is wrong" className="mt-3 text-sm text-destructive">
          {problems.map(({ field, says }) => <li key={field} className="break-words">{sentence(says)}{field === 'projects' && projects.length === 0 && <> <a href="/projects/new" className={LINK}>Add a project</a></>}</li>)}
        </ul>
      )}
      {error && <p role="alert" className="mt-3 break-words text-sm text-destructive">{error}</p>}
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'library' })}>Cancel</button>
        <button type="submit" className={PRIMARY} aria-disabled={isSaving}>{isSaving ? 'Making it…' : 'Make the bot'}</button>
      </div>
    </form>
  );
}

function InSteps({ playbook: { text, file, preview } }: { playbook: NonNullable<ManagedBotJobPreview['playbook']> }) {
  const href = '/agents?view=playbooks';
  return (
    <LibrarySection title="In steps, with an agent for each" hint="This job also has a playbook. The bot does not start it. You save it yourself and start it on the page of the playbooks.">
      <ol aria-label="Steps" className={ROWS}>
        {preview.steps.map(({ id, task, agent, reason }) => (
          <li key={id} className="break-words px-4 py-3 text-sm text-foreground">
            <p>{plain(task)}</p>
            <p className="text-muted-foreground">{agent ? `Now ${plain(agent.name)} would get it. ` : 'Nobody can do this step yet. '}{sentence(plain(reason))}</p>
          </li>
        ))}
      </ol>
      {preview.problems.length > 0 && <ul aria-label="Why it cannot start yet" className="mt-2 text-sm text-foreground">{preview.problems.map((problem, at) => <li key={at} className="break-words">{sentence(plain(problem.message))}</li>)}</ul>}
      <More title="The text of the playbook"><p className="mt-1 break-words text-sm text-foreground">Save it as <code className="font-mono text-xs">{file}</code>.</p><PlainText label="The playbook" text={text} /></More>
      <p className="mt-2 text-sm">
        <a href={href} className={LINK} onClick={(event) => { event.preventDefault(); window.history.pushState({}, '', href); window.dispatchEvent(new PopStateEvent('popstate')); }}>Open the playbooks</a>
      </p>
    </LibrarySection>
  );
}
