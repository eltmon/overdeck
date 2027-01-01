/**
 * PAN-8199: `/bots?bot=<id>&view=job`, where a bot comes from: its job with the update of it, the report of a specialist, the skills and imports that
 * came from another tool, and its export. See docs/managed-bots/library.md.
 *
 * Each section loads for itself, so one that fails does not hide the others. An update and a skill carry the digest of what was shown.
 */
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_IMPORT_SOURCES, type ManagedBotEntry, type ManagedBotImportRunState, type ManagedBotImports, type ManagedBotJobUpdate, type ManagedBotJobUpdatePart, type ManagedBotSpecialistReport } from '@overdeck/contracts';

import { useConfirm } from '../DialogProvider';
import { sentence } from './automation-form';
import { plain } from './bot-text';
import { openFirstChat } from './library-job';
import { BUTTON, LibraryPage, LibrarySection, More, PlainText, PRIMARY, ROWS, SourceCards } from './library-parts';
import { goToBots, ManagedBotChatError } from './managedBotChatsApi';
import { decideSkill, libraryKey, loadExport, loadImports, loadReport, lookAtJob, sendFinding, undoImport, updateFromJob, valueOf } from './managedBotLibraryApi';
import { loadBotDirectory, type ManagedBotAnswer, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';
import { NoteDiff } from './NoteDiff';
import { SourceLink } from './upkeep-look';

/** Sends one change and loads the page again. `done` is said when it worked. */
type Run = <T>(change: () => Promise<ManagedBotAnswer<T>>, done: (value: T) => string) => Promise<void>;

const PARTS: Record<ManagedBotJobUpdatePart['part'], string> = { purpose: 'Purpose', instructions: 'Instructions', rule: 'Rule' };
const RUNS: Record<ManagedBotImportRunState, string> = { done: 'done', undone: 'taken back', running: 'still being saved', interrupted: 'not finished, because Overdeck stopped in the middle of it. Undo it, or import once more' };
const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const codeOf = (error: Error | null): string | null => (error instanceof ManagedBotChatError ? error.code : null);

export function LibraryBotPage({ botId }: { botId: string }) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const isBusy = useRef(false);
  const asks = { retry: false, networkMode: 'always' } as const;
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, ...asks });
  const job = useQuery({ queryKey: libraryKey('bot', botId, 'job'), queryFn: () => valueOf(lookAtJob(botId)), ...asks });
  const imports = useQuery({ queryKey: libraryKey('bot', botId, 'imports'), queryFn: () => loadImports(botId), ...asks });
  const report = useQuery({ queryKey: libraryKey('bot', botId, 'report'), queryFn: () => loadReport(botId), enabled: job.data?.job.kind === 'specialist', ...asks });
  const bot = directory.data?.bots.find((entry): entry is ManagedBotEntry => entry.kind === 'managed' && entry.id === botId);
  const name = bot?.name ?? 'This bot';
  // Most bots are made without a job, and a bot of another computer keeps its imports there.
  const isWithoutJob = codeOf(job.error) === 'not-from-a-job';
  const isElsewhere = codeOf(imports.error) === 'unknown-bot';
  const problem = [isWithoutJob || isElsewhere ? null : job.error, isElsewhere ? null : imports.error, report.error, directory.error].find((one) => one !== null);

  const onRun: Run = async (change, done) => {
    if (isBusy.current) return;
    isBusy.current = true;
    const section = document.activeElement?.closest('section');
    setNotice('');
    setError(null);
    const answer = await change();
    // Also after a refusal: it often says that the page is old.
    await Promise.all([libraryKey('bot', botId), libraryKey('jobs'), MANAGED_BOTS_QUERY_KEY].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    isBusy.current = false;
    if (answer.ok) setNotice(done(answer.value));
    else setError(sentence(answer.failure.error));
    // The button that held the keyboard is often gone now.
    requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) ((section?.isConnected ? section.querySelector('h2') : null) ?? document.querySelector<HTMLElement>('[data-testid="bot-library"] h1'))?.focus();
    });
  };

  return (
    <LibraryPage
      title={`${name}: job and imports`} back={{ label: 'Back to Bots', go: () => goToBots({}) }} notice={notice} error={error}
      problem={problem && { text: problem.message, isOld: job.data !== undefined || imports.data !== undefined, retry: () => { void queryClient.invalidateQueries({ queryKey: libraryKey('bot', botId) }); void directory.refetch(); } }}
    >
      {bot && <button type="button" className={`${BUTTON} mt-2`} onClick={() => openFirstChat(botId, bot.projects)}>Start a private chat</button>}
      {(job.isPending || imports.isPending) && <p className="mt-4 text-sm text-muted-foreground">Looking where it comes from…</p>}
      {isElsewhere && <p className="mt-4 text-sm text-foreground">{bot ? `${name} is kept on ${bot.hostLabel}. Open Overdeck there to see its job, its imports and its export.` : 'There is no such bot on this computer.'}</p>}
      {report.data && <Report botId={botId} name={name} report={report.data} onRun={onRun} />}
      {job.data && <Job botId={botId} update={job.data} onRun={onRun} />}
      {isWithoutJob && !isElsewhere && <LibrarySection title="Its job"><p className="mt-1 text-sm text-muted-foreground">This bot was not made from a ready-made job.</p></LibrarySection>}
      {imports.data && (
        <>
          <Skills botId={botId} skills={imports.data.skills} onRun={onRun} />
          <Imports name={name} imports={imports.data.imports} onRun={onRun} />
          <Export botId={botId} />
        </>
      )}
    </LibraryPage>
  );
}

function Report({ botId, name, report, onRun }: { botId: string; name: string; report: ManagedBotSpecialistReport; onRun: Run }) {
  return (
    <LibrarySection title="Its report" hint={`From the records of Overdeck, ${when(report.at)}, for ${report.projects.join(', ')}. No model was asked.`}>
      <p className="mt-2 break-words text-sm text-foreground">{plain(report.headline)}</p>
      {report.sections.map(({ title, findings, more }) => (
        <div key={title} className="mt-3">
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          <ul aria-label={title} className={ROWS}>
            {findings.map((finding) => (
              <li key={finding.id} className="break-words px-4 py-3 text-sm text-foreground">
                <p className="font-medium">{plain(finding.title)}</p>
                <p>{plain(finding.says)}</p>
                <div className="mt-1 flex flex-wrap items-center gap-3">
                  <SourceLink step={finding} />
                  {finding.send && (
                    <button type="button" className={BUTTON} aria-label={`${finding.send}: ${plain(finding.title)}`} onClick={() => void onRun(() => sendFinding(botId, finding.id, finding.digest), ({ route }) => (route === 'agent' ? 'The agent of this issue has it now.' : `${name} has it now. Its answer comes in its chats.`))}>{finding.send}</button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {more > 0 && <p className="mt-1 text-sm text-muted-foreground">And {more} more.</p>}
        </div>
      ))}
      {report.unread.length > 0 && <p className="mt-2 break-words text-sm text-foreground">Could not be read now: {report.unread.join(', ')}.</p>}
    </LibrarySection>
  );
}

function Job({ botId, update, onRun }: { botId: string; update: ManagedBotJobUpdate; onRun: Run }) {
  const { job, from, to, parts, sources, asksFor, digest } = update;
  const isNewer = to > from;
  const changed = parts.filter(({ state }) => state === 'update');
  const kept = parts.filter(({ state }) => state === 'kept').map(({ part }) => PARTS[part].toLowerCase());
  return (
    <LibrarySection title="Its job" hint={`${job.title}, version ${from}.`}>
      <SourceCards sources={sources} />
      {isNewer && (
        <div className="mt-3 rounded-lg border border-border p-4">
          <h3 className="text-sm font-medium text-foreground">Version {to} is there</h3>
          {changed.map(({ part, now, next }) => <NoteDiff key={part} label={`What changes in: ${PARTS[part]}`} before={now ?? ''} after={next} />)}
          {changed.length === 0 && <p className="mt-1 text-sm text-foreground">It changes no text of this bot.</p>}
          {kept.length > 0 && <p className="mt-2 text-sm text-foreground">You changed these yourself, so they stay: {kept.join(', ')}.</p>}
          {asksFor.length > 0 && <p className="mt-2 break-words text-sm text-foreground">This version reads: {asksFor.join('; ')}. The update connects and allows nothing.</p>}
          <button type="button" className={`${PRIMARY} mt-3`} onClick={() => void onRun(() => updateFromJob(botId, digest), () => `The bot has version ${to} of its job now.`)}>Update the bot</button>
        </div>
      )}
    </LibrarySection>
  );
}

function Skills({ botId, skills, onRun }: { botId: string; skills: ManagedBotImports['skills']; onRun: Run }) {
  const confirm = useConfirm();
  if (skills.length === 0) return null;
  async function remove({ name, digest }: ManagedBotImports['skills'][number]) {
    if (!await confirm({ title: `Remove the skill ${name}?`, message: 'The bot cannot read it any more, and its text is deleted here. You can import it again.', confirmLabel: 'Remove', variant: 'destructive' })) return;
    await onRun(() => decideSkill(botId, { name, decision: 'remove', digest }), () => `${name} is removed.`);
  }
  return (
    <LibrarySection title="Imported skills" hint="Somebody else wrote these texts. The bot can read a skill only after you accepted it, and no program in it runs.">
      <ul aria-label="Imported skills" className={ROWS}>
        {skills.map((skill) => (
          <li key={`${skill.name} ${skill.digest}`} className="break-words px-4 py-3 text-sm text-foreground">
            <p><span className="font-medium">{skill.name}</span>: {skill.state === 'waiting' ? 'waits for you' : 'accepted'}</p>
            {skill.description !== '' && <p>{plain(skill.description)}</p>}
            {skill.state === 'waiting' ? <PlainText label={`All of ${skill.name}`} text={skill.text} /> : <More title="Its text"><PlainText label={`All of ${skill.name}`} text={skill.text} /></More>}
            <div className="mt-2 flex flex-wrap gap-2">
              {skill.state === 'waiting' && (
                <button type="button" className={PRIMARY} aria-label={`Accept the skill ${skill.name}`} onClick={() => void onRun(() => decideSkill(botId, { name: skill.name, decision: 'accept', digest: skill.digest }), () => `The bot can read ${skill.name} now.`)}>Accept</button>
              )}
              <button type="button" className={BUTTON} aria-label={`Remove the skill ${skill.name}`} onClick={() => void remove(skill)}>Remove</button>
            </div>
          </li>
        ))}
      </ul>
    </LibrarySection>
  );
}

function Imports({ name, imports, onRun }: { name: string; imports: ManagedBotImports['imports']; onRun: Run }) {
  const confirm = useConfirm();
  if (imports.length === 0) return null;
  // A later import can stand on an earlier one, so only the last one can be taken back.
  const last = imports.find(({ state }) => state !== 'undone');
  async function undo(one: ManagedBotImports['imports'][number]) {
    const message = one.isNew ? `This import made ${name}, so the bot goes to the archive. You can restore it.` : 'What the import wrote is taken back. What you changed since then stays.';
    if (!await confirm({ title: 'Undo this import?', message, confirmLabel: 'Undo it' })) return;
    await onRun(() => undoImport(one.id), ({ kept, archived }) => `The import is taken back.${archived ? ` ${name} is in the archive.` : ''}${kept.length > 0 ? ` These stay, because they were changed since then: ${kept.join(', ')}.` : ''}`);
  }
  return (
    <LibrarySection title="Imports">
      <ul aria-label="Imports" className={ROWS}>
        {imports.map((one) => (
          <li key={one.id} className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-foreground">
            <div className="min-w-0 flex-1 basis-64 break-words">
              <p className="font-medium">{plain(one.from)}, {MANAGED_BOT_IMPORT_SOURCES[one.source]}</p>
              <p className="text-muted-foreground"><time dateTime={one.at}>{when(one.at)}</time>, {RUNS[one.state]}</p>
            </div>
            {one.id === last?.id && one.state !== 'running' && <button type="button" className={BUTTON} aria-label={`Undo the import from ${plain(one.from)}`} onClick={() => void undo(one)}>Undo</button>}
          </li>
        ))}
      </ul>
    </LibrarySection>
  );
}

function Export({ botId }: { botId: string }) {
  const [wanted, setWanted] = useState(false);
  const exported = useQuery({ queryKey: libraryKey('bot', botId, 'export'), queryFn: () => loadExport(botId), enabled: wanted, retry: false, networkMode: 'always', gcTime: 0 });
  function save() {
    if (!exported.data) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(exported.data.portable, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = exported.data.file;
    link.click();
    URL.revokeObjectURL(url);
  }
  return (
    <LibrarySection title="Take it to another computer" hint="A file with its instructions, the notes that you can read, its schedules and its accepted skills. “Take over a bot” on the other computer reads it.">
      {!wanted && <button type="button" className={`${BUTTON} mt-2`} onClick={() => setWanted(true)}>See what the file holds</button>}
      {wanted && exported.isPending && <p className="mt-2 text-sm text-muted-foreground">Collecting it…</p>}
      {exported.error && <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">{exported.error.message}<button type="button" className={BUTTON} onClick={() => void exported.refetch()}>Try again</button></p>}
      {exported.data && (
        <>
          <PlainText label="What the file holds" text={JSON.stringify(exported.data.portable, null, 2)} />
          <h3 className="mt-3 text-sm font-medium text-foreground">What stays here</h3>
          <ul aria-label="What stays here" className={ROWS}>{exported.data.leftOut.map(({ what, why }, at) => <li key={at} className="break-words px-4 py-3 text-sm text-foreground"><p className="font-medium">{plain(what)}</p><p>{plain(why)}</p></li>)}</ul>
          <button type="button" className={`${PRIMARY} mt-3`} onClick={save}>Save the file</button>
        </>
      )}
    </LibrarySection>
  );
}
