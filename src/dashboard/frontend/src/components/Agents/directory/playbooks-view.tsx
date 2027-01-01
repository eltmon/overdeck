/**
 * Playbooks on the Agents page (PAN-8214), `/agents?view=playbooks`: the runs, the playbooks that count for the operator or a project,
 * and who would get each step now.
 *
 * A preview is the check of a real run (`POST /api/playbooks/preview`) and starts nothing. `PreviewPlaybook` takes a text that is not saved
 * too, such as one from a template. The page does not edit a playbook: it is a file beside the context layers.
 *
 * The mockup is docs/design/pan-8214-playbooks-mockup.html.
 */
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PlaybookEntry, PlaybookField, PlaybookProblem } from '@overdeck/contracts';
import { ChevronRight } from 'lucide-react';
import { toast } from 'sonner';

import { cn } from '../../../lib/utils';
import Button from '../../primitives/Button';
import { Choice } from './log-view';
import { isOpen, isPrivate, PLAYBOOKS_KEY, type PreviewOf, startRun, usePlaybooks, usePlaybooksAt, usePreview, useRuns } from './playbooks-data';
import { RunTrace } from './playbooks-trace';
import { ROW_BUTTON } from './queue-controls';

const RUNS_FIRST = 10;
const TALL = 'max-sm:min-h-11';
const LINK_BUTTON = cn('text-[12px] font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring', TALL);
const FIELD = cn('min-h-8 w-full rounded-[var(--radius-sm)] border border-border bg-card px-2 text-[13px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring', TALL);

function Problems({ problems }: { problems: readonly PlaybookProblem[] }) {
  if (problems.length === 0) return null;
  return (
    <ul aria-label="To correct">
      {problems.map(({ severity, message, file, line, column }, index) => (
        <li key={index} className={cn('border-t border-border py-2 [overflow-wrap:anywhere]', severity === 'error' && 'text-destructive')}>
          {severity === 'warning' && 'Warning: '}{message}
          {(file || line !== null) && <span className="block text-[12px] text-muted-foreground">{[file || 'line', line, column].filter((part) => part !== null).join(':')}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Who would get each step now, and what is missing. It starts nothing. */
export function PreviewPlaybook({ of, project }: { of: PreviewOf; project: string }) {
  const { data, error, isFetching, refetch } = usePreview(of, project);
  if (!data) {
    return error && !isFetching
      ? <p role="alert">{isPrivate(error) ? 'This preview is private. Ask the person who runs this Overdeck.' : <>{error.message} <button type="button" onClick={() => void refetch()} className={LINK_BUTTON}>Look again</button></>}</p>
      : <p className="text-muted-foreground">Looking…</p>;
  }
  return (
    <div data-component="playbook-preview">
      <p role="status" className="py-1">{data.ready ? 'Every step has an agent now.' : 'It cannot run now.'} This is only a look. Nothing was started.</p>
      <Problems problems={data.problems} />
      <ol aria-label="Who would get each step">
        {data.steps.map(({ id, task, requires, approval, agent, reason, missing }) => (
          <li key={id} className="border-t border-border py-1.5 [overflow-wrap:anywhere]">
            {id} <span className="text-[12px] text-muted-foreground">needs {requires.join(', ')}{approval && ', and your yes before it starts'}</span>
            <span className="line-clamp-2 text-[12px] text-muted-foreground" title={task}>{task}</span>
            {agent !== null ? <span className="block">{agent.name} <span className="text-[12px] text-muted-foreground">{reason}</span></span>
              : <span className="block text-destructive">{missing.length > 0 ? `Nobody has ${missing.join(', ')}.` : reason}</span>}
          </li>
        ))}
      </ol>
    </div>
  );
}

const TYPE_TEXT: Record<PlaybookField['type'], string> = { text: 'text', link: 'a link', number: 'a number', boolean: 'yes or no', choice: 'one of these', file: 'the name of a file' };

function Input({ field, value, onChange }: { field: PlaybookField; value: string; onChange: (value: string) => void }) {
  const { name, type, options, optional, about } = field;
  const choices = type === 'boolean' ? [['true', 'Yes'], ['false', 'No']] as const : options.map((option) => [option, option] as const);
  const shared = { value, required: !optional, className: FIELD, onChange: ({ target }: { target: { value: string } }) => onChange(target.value) };
  return (
    <label className="grid gap-0.5 text-[12px] text-muted-foreground">
      <span>{name}, {TYPE_TEXT[type]}{optional && ', can be empty'}{about && `. ${about}`}</span>
      {type === 'choice' || type === 'boolean'
        ? <select {...shared}><option value="">Choose</option>{choices.map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select>
        : type === 'text' ? <textarea rows={2} {...shared} className={cn(FIELD, 'py-1')} />
          : <input type={type === 'link' ? 'url' : type === 'number' ? 'number' : 'text'} {...(type === 'number' ? { step: 'any' } : {})} {...shared} />}
    </label>
  );
}

const valueOf = ({ type }: PlaybookField, text: string): unknown => (type === 'number' ? Number(text) : type === 'boolean' ? text === 'true' : text);

/** Starts exactly the version that was looked at. */
function StartForm({ playbook, onStarted }: { playbook: PlaybookEntry; onStarted: (run: string) => void }) {
  const [issueId, setIssueId] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const queryClient = useQueryClient();
  const start = useMutation({
    networkMode: 'always',
    mutationFn: () => startRun({
      playbook: playbook.id, revision: playbook.revision, issueId: issueId.trim(),
      inputs: Object.fromEntries(playbook.inputs.flatMap((field) => (values[field.name] ? [[field.name, valueOf(field, values[field.name]!)]] : []))),
    }),
    onSuccess: async ({ run, message }) => {
      toast.success(message);
      await queryClient.invalidateQueries({ queryKey: [PLAYBOOKS_KEY, 'runs'] });
      onStarted(run.id);
    },
    // Another version can be there now.
    onError: () => void queryClient.invalidateQueries({ queryKey: [PLAYBOOKS_KEY, 'list'] }),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!start.isPending) start.mutate();
  };
  return (
    <form onSubmit={submit} aria-label={`Start ${playbook.title}`} className="grid max-w-[460px] gap-2 py-3">
      <label className="grid gap-0.5 text-[12px] text-muted-foreground">
        Issue that this work is for
        <input value={issueId} required placeholder="PAN-12" autoCapitalize="characters" onChange={(event) => setIssueId(event.target.value)} className={FIELD} />
      </label>
      {playbook.inputs.map((field) => <Input key={field.name} field={field} value={values[field.name] ?? ''} onChange={(value) => setValues({ ...values, [field.name]: value })} />)}
      {start.isError && <p role="alert" className="text-destructive">{start.error.message}</p>}
      <div><Button type="submit" disabled={start.isPending} className={TALL}>Start version {playbook.revision}</Button></div>
    </form>
  );
}

function Playbook({ playbook, project, onStarted }: { playbook: PlaybookEntry; project: string; onStarted: (run: string) => void }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { revision } = playbook;
  return (
    <li data-component="playbook" className="border-t border-border py-2">
      <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)} className={cn('flex min-h-8 w-full gap-2 text-left hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring', TALL)}>
        <ChevronRight aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {playbook.title}
          <span className="block text-[12px] text-muted-foreground">{playbook.id}, {revision === null ? <span className="text-destructive">cannot run</span> : `version ${revision}`}, from {playbook.from} · {playbook.steps.map((step) => step.id).join(', ')}</span>
        </span>
      </button>
      {open && (
        <div id={id} className="pl-6">
          {/* Another version is another look. */}
          <PreviewPlaybook key={revision} of={{ playbook: playbook.id }} project={project} />
          {revision !== null && <StartForm playbook={playbook} onStarted={onStarted} />}
        </div>
      )}
    </li>
  );
}

function CheckText({ project }: { project: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [checked, setChecked] = useState<{ text: string; count: number } | null>(null);
  if (!open) return <button type="button" onClick={() => setOpen(true)} className={cn(ROW_BUTTON, 'mt-3')}>Check a text that is not saved</button>;
  return (
    <form aria-label="Check a text that is not saved" className="mt-3 grid gap-2" onSubmit={(event) => { event.preventDefault(); setChecked({ text, count: (checked?.count ?? 0) + 1 }); }}>
      <label className="grid gap-0.5 text-[12px] text-muted-foreground">
        The text of a playbook
        <textarea value={text} required rows={10} spellCheck={false} onChange={(event) => setText(event.target.value)} className={cn(FIELD, 'py-1 font-mono')} />
      </label>
      <div className="flex gap-2">
        <Button type="submit" className={TALL}>Check</Button>
        <Button variant="ghost" className={TALL} onClick={() => { setOpen(false); setChecked(null); }}>Close</Button>
      </div>
      {checked !== null && <PreviewPlaybook key={checked.count} of={{ text: checked.text }} project={project} />}
    </form>
  );
}

const Section = ({ title, children }: { title: string; children: ReactNode }) => <section aria-label={title} className="mt-5 first:mt-0"><h2 className="mb-1 text-[14px] font-medium">{title}</h2>{children}</section>;

export function PlaybooksView() {
  const [at, change] = usePlaybooksAt();
  const list = usePlaybooks(at.project);
  const runs = useRuns(null, true);
  const [all, setAll] = useState(false);
  if (isPrivate(list.error) || isPrivate(runs.error)) {
    return <p data-component="playbooks-view" className="p-4 text-[13px]">The playbooks are private. Ask the person who runs this Overdeck.</p>;
  }
  const again = (what: string, hasOld: boolean, run: () => void) => (
    <p role="alert">{hasOld ? `The ${what} could not be loaded again. This is how they were before.` : `The ${what} could not be loaded.`} <button type="button" onClick={run} className={LINK_BUTTON}>Try again</button></p>
  );
  const every = runs.data?.runs ?? [];
  const shown = all ? every : every.filter((run, index) => index < RUNS_FIRST || isOpen(run) || run.id === at.run);
  return (
    <div data-component="playbooks-view" className="h-full overflow-y-auto text-[13px] text-foreground">
      <div className="mx-auto max-w-[1100px] p-4 @container">
        <Section title="Runs">
          {runs.isError && again('runs', runs.data !== undefined, () => void runs.refetch())}
          {!runs.isFetched && <p className="text-muted-foreground">Loading the runs…</p>}
          {runs.data && every.length === 0 && <p className="text-muted-foreground">Nothing has run yet.</p>}
          {at.run !== null && runs.data && !every.some(({ id }) => id === at.run) && <p>The run that you opened is not among the newest ones.</p>}
          {/* With the opened run in the key, a link to another one opens it. */}
          <ul>{shown.map((run) => <RunTrace key={`${run.id}${run.id === at.run ? ':open' : ''}`} run={run} mayDecide={runs.data!.mayDecide} opened={run.id === at.run || run.state === 'waiting'} />)}</ul>
          {shown.length < every.length && <button type="button" onClick={() => setAll(true)} className={cn(LINK_BUTTON, 'mt-1')}>Show all {every.length}</button>}
        </Section>
        <Section title="Playbooks">
          {(list.data ? list.data.projects.length > 0 : at.project !== '') && (
            <div className="mb-3"><Choice label="Playbooks for" value={at.project} options={[['', 'The operator'], ...(list.data?.projects ?? []).map(({ key, name }) => [key, name] as const)]} onChange={(project) => change({ project })} /></div>
          )}
          {list.isError && again('playbooks', list.data !== undefined, () => void list.refetch())}
          {!list.isFetched && <p className="text-muted-foreground">Loading the playbooks…</p>}
          {list.data && (
            <>
              {/* A playbook in the list shows its own. */}
              <Problems problems={list.data.problems.filter(({ playbook }) => !list.data!.playbooks.some(({ id }) => id === playbook))} />
              {list.data.playbooks.length === 0 && <p className="text-muted-foreground">There is no playbook yet. It is a file in the folder playbooks beside the context layers, or comes with a skill pack.</p>}
              <ul>{list.data.playbooks.map((playbook) => <Playbook key={`${playbook.id}:${playbook.from}`} playbook={playbook} project={at.project} onStarted={(run) => change({ run })} />)}</ul>
              <CheckText project={at.project} />
            </>
          )}
        </Section>
      </div>
    </div>
  );
}
