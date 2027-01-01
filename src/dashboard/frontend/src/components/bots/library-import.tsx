/**
 * PAN-8199: `/bots?view=import`, taking over a bot from another tool or from another Overdeck. See docs/managed-bots/library.md.
 *
 * What is read was written by somebody else. All of it is shown before the yes, and only as text: an address in it is no link. The yes
 * names the parts and carries the digest of what was shown, so the server saves nothing else. A skill waits for a second look, and a
 * schedule is a draft that only the page of the rules can switch on.
 */
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_IMPORT_SOURCES, type ManagedBotEntry, type ManagedBotImported, type ManagedBotImportFrom, type ManagedBotImportPart, type ManagedBotImportPreview, type ManagedBotImportSource, type ManagedBotImportState } from '@overdeck/contracts';

import { FolderPicker } from '../CommandDeck/FolderPicker';
import formStyles from '../shared/ModalForm.module.css';
import { Boxes, Field, sentence } from './automation-form';
import { plain, touchable } from './bot-text';
import { openFirstChat } from './library-job';
import { BUTTON, LibraryPage, LibrarySection, More, PANEL, PlainText, PRIMARY, ROWS } from './library-parts';
import { goToBots } from './managedBotChatsApi';
import { acceptImport, libraryKey, previewImport } from './managedBotLibraryApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';
import { NoteDiff } from './NoteDiff';

/** What the server takes as the text of an export. */
const FILE_MAX = 1_000_000;
const NEW_BOT = '';

const KINDS: Record<ManagedBotImportPart['kind'], string> = { instructions: 'Instructions', note: 'Note', skill: 'Skill', rule: 'Schedule' };
const STATES: Record<ManagedBotImportState, string> = {
  new: 'new', changed: 'changed there since the last import', conflict: 'the bot has another text', same: 'the bot has exactly this', kept: 'you changed or removed it here, so it stays as it is',
};
const isOffered = ({ state }: ManagedBotImportPart): boolean => state === 'new' || state === 'changed' || state === 'conflict';
const partsText = (count: number): string => `${count} ${count === 1 ? 'part' : 'parts'}`;

export function ImportManagedBotPage() {
  const queryClient = useQueryClient();
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, retry: false, networkMode: 'always' });
  const resultRef = useRef<HTMLDivElement>(null);
  const [source, setSource] = useState<ManagedBotImportSource>('openclaw');
  const [path, setPath] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [isChoosing, setIsChoosing] = useState(false);
  const [isReading, setIsReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seen, setSeen] = useState<{ from: ManagedBotImportFrom; preview: ManagedBotImportPreview } | null>(null);
  const [done, setDone] = useState<ManagedBotImported | null>(null);

  const reset = () => {
    setSeen(null);
    setError(null);
  };

  async function look(from: ManagedBotImportFrom) {
    setIsReading(true);
    setError(null);
    const answer = await previewImport(from);
    setIsReading(false);
    if (!answer.ok) {
      setSeen(null);
      return setError(sentence(answer.failure.error));
    }
    setSeen({ from, preview: answer.value });
  }
  // The keyboard goes on at what was read.
  const digest = seen?.preview.digest;
  useEffect(() => { if (digest !== undefined) resultRef.current?.querySelector('h2')?.focus(); }, [digest]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isReading) return;
    if (source !== 'overdeck') return path.trim() === '' ? setError('Name the folder or the archive first.') : void look({ source, path: path.trim() });
    if (file === null) return setError('Choose the file first.');
    if (file.size > FILE_MAX) return setError('This file is too large for an export of a bot.');
    const text = await file.text().catch(() => null);
    if (text === null) return setError('The browser cannot read this file any more. Choose it again.');
    void look({ source, text });
  }

  const back = { label: 'Back to Bots', go: () => goToBots({}) };
  if (done) return <Imported key={done.importId} done={done} back={back} />;
  const bots = (directory.data?.bots ?? []).filter((bot): bot is ManagedBotEntry => bot.kind === 'managed' && bot.status !== 'archived');
  return (
    <LibraryPage title="Take over a bot" intro="Overdeck reads the folder or the file and shows you all of it. Nothing in it is run or opened, and nothing is saved before you say so." back={back}>
      <form aria-label="Where it comes from" noValidate className="mt-2 rounded-lg border border-border p-4" onSubmit={(event) => void submit(event)}>
        <div className={formStyles.form}>
          <Field label="It comes from">
            <select className={`${formStyles.select} ${touchable}`} value={source} onChange={(event) => { reset(); setSource(event.target.value as ManagedBotImportSource); }}>
              {(['openclaw', 'hermes', 'openbot', 'overdeck'] as const).map((id) => <option key={id} value={id}>{MANAGED_BOT_IMPORT_SOURCES[id]}</option>)}
            </select>
          </Field>
          {source === 'overdeck' ? (
            <Field label="The file" hint="On the other computer, “Job and imports” of a bot saves it.">
              <input type="file" accept=".json,application/json" className={`text-sm text-foreground ${touchable}`} onChange={(event) => { reset(); setFile(event.target.files?.[0] ?? null); }} />
            </Field>
          ) : (
            <>
              <Field label="Folder or archive" hint="On the computer that Overdeck runs on. An archive is a .zip or a .tar.gz file.">
                <input className={`${formStyles.input} ${touchable}`} spellCheck={false} autoCapitalize="none" value={path} onChange={(event) => { reset(); setPath(event.target.value); }} />
              </Field>
              <div>
                <button type="button" className={BUTTON} aria-expanded={isChoosing} onClick={() => setIsChoosing(!isChoosing)}>{isChoosing ? 'Close the folders' : 'Choose a folder'}</button>
                {isChoosing && <div className="mt-2 rounded-lg border border-border p-2"><FolderPicker onSelect={(folder) => { reset(); setPath(folder); setIsChoosing(false); }} /></div>}
              </div>
            </>
          )}
        </div>
        {error && <p role="alert" className="mb-2 break-words text-sm text-destructive">{error}</p>}
        <button type="submit" className={seen ? BUTTON : PRIMARY} aria-disabled={isReading}>{isReading ? 'Reading it…' : seen ? 'Read it again' : 'Show what is in it'}</button>
      </form>
      <div ref={resultRef}>
        {seen && (
          <Preview
            key={seen.preview.digest} {...seen} bots={bots} isReading={isReading} onLook={(change) => void look({ ...seen.from, ...change })}
            onDone={(imported) => {
              for (const queryKey of [MANAGED_BOTS_QUERY_KEY, libraryKey()]) void queryClient.invalidateQueries({ queryKey });
              setDone(imported);
            }}
          />
        )}
      </div>
    </LibraryPage>
  );
}

function Preview({ from, preview, bots, isReading, onLook, onDone }: {
  from: ManagedBotImportFrom; preview: ManagedBotImportPreview; bots: readonly ManagedBotEntry[]; isReading: boolean; onLook: (change: Partial<ManagedBotImportFrom>) => void; onDone: (done: ManagedBotImported) => void;
}) {
  const { parts, skipped, agents, agent, into, earlier, projects, digest } = preview;
  const offered = parts.filter(isOffered);
  const left = parts.filter((part) => !isOffered(part));
  // Where the bot has another text, a person has to choose the imported one.
  const [take, setTake] = useState<readonly string[]>(() => offered.filter(({ state }) => state !== 'conflict').map(({ key }) => key));
  const [name, setName] = useState(preview.bot.name);
  const [chosen, setChosen] = useState<string[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [failure, setFailure] = useState<{ text: string; isStale: boolean } | null>(null);
  const taken = offered.filter(({ key }) => take.includes(key));
  const count = (kind: ManagedBotImportPart['kind']): number => taken.filter((part) => part.kind === kind).length;
  const fail = (text: string, isStale = false) => setFailure({ text, isStale });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (isSaving || isReading) return;
    if (taken.length === 0) return fail('Choose at least one part.');
    if (into === null && name.trim() === '') return fail('Give the bot a name.');
    setIsSaving(true);
    setFailure(null);
    // `into` as it was shown, so that a bot of an earlier import cannot take the place of a new one meanwhile.
    const answer = await acceptImport({ ...from, into: into?.id ?? null, digest, take: taken.map(({ key }) => key), ...(into === null ? { name: name.trim(), projects: chosen } : {}) });
    setIsSaving(false);
    if (answer.ok) return onDone(answer.value);
    fail(sentence(answer.failure.error), answer.failure.code === 'stale-version' || answer.failure.code === 'import-undone');
  }

  return (
    <>
      <LibrarySection title="What is in it" hint={<>From {plain(preview.from)}, {MANAGED_BOT_IMPORT_SOURCES[preview.source]}. Somebody else wrote these texts, so read them before you take them.</>}>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          {agents.length > 1 && (
            <Field label={`Which of the ${agents.length} bots in it`}>
              <select className={`${formStyles.select} ${touchable}`} disabled={isReading} value={agent ?? ''} onChange={(event) => onLook({ agent: event.target.value })}>
                {agent === null && <option value="">Choose a bot</option>}
                {agents.map(({ id, name: title }) => <option key={id} value={id}>{plain(title)}</option>)}
              </select>
            </Field>
          )}
          <Field label="Who gets it" hint={earlier ? `${earlier.name} was imported from there before.` : undefined}>
            <select className={`${formStyles.select} ${touchable}`} disabled={isReading} value={into?.id ?? NEW_BOT} onChange={(event) => onLook({ into: event.target.value === NEW_BOT ? null : event.target.value })}>
              <option value={NEW_BOT}>A new bot</option>
              {into && !bots.some(({ id }) => id === into.id) && <option value={into.id}>{into.name}</option>}
              {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </Field>
        </div>
        {offered.length === 0
          ? <p className="mt-3 text-sm text-foreground">There is nothing here that could be saved{left.length > 0 ? ': the bot has all of it, or you changed it here' : ''}.</p>
          : <ul aria-label="What would be saved" className={ROWS}>{offered.map((part) => <PartRow key={part.key} part={part} isTaken={take.includes(part.key)} onTake={(isTaken) => setTake(isTaken ? [...take, part.key] : take.filter((key) => key !== part.key))} />)}</ul>}
        {left.length > 0 && <More title={`Nothing happens to these (${left.length})`}><ul aria-label="Nothing happens to these" className={ROWS}>{left.map((part) => <PartRow key={part.key} part={part} />)}</ul></More>}
      </LibrarySection>
      {skipped.length > 0 && (
        <LibrarySection title="What is left out" hint="None of this is saved, whatever you choose above.">
          <ul aria-label="What is left out" className={ROWS}>
            {skipped.map(({ what, why }, at) => (
              <li key={at} className="break-words px-4 py-3 text-sm text-foreground"><p className="font-medium">{plain(what)}</p><p>{plain(why)}</p></li>
            ))}
          </ul>
        </LibrarySection>
      )}
      {offered.length > 0 && (
        <form aria-label="Save it" noValidate className={PANEL} onSubmit={(event) => void save(event)}>
          <h2 className="text-base font-medium text-foreground">{into === null ? 'Make a new bot of it' : `Add it to ${into.name}`}</h2>
          {into === null && (
            <div className={`${formStyles.form} mt-1`}>
              <Field label="Name of the new bot"><input className={`${formStyles.input} ${touchable}`} value={name} onChange={(event) => setName(event.target.value)} /></Field>
              {projects.length > 0 && <Boxes legend="Projects whose files it may read. You can leave this empty." options={projects.map((key) => [key, key] as const)} chosen={chosen} onChange={setChosen} />}
            </div>
          )}
          <ul className="mt-2 list-disc pl-5 text-sm text-foreground">
            <li>The bot gets no account, no tool and no right to approve from this.</li>
            {count('skill') > 0 && <li>{count('skill') === 1 ? 'The skill waits' : `The ${count('skill')} skills wait`} until you have read the text once more and accepted it.</li>}
            {count('rule') > 0 && <li>{count('rule') === 1 ? 'The schedule is saved as a draft and stays' : `The ${count('rule')} schedules are saved as drafts and stay`} off. Nothing runs before you switch it on, on the page of the rules.</li>}
            <li>You can undo the import afterwards.</li>
          </ul>
          {failure && (
            <p role="alert" className="mt-3 flex flex-wrap items-center gap-2 break-words text-sm text-destructive">
              {failure.text}
              {failure.isStale && <button type="button" className={BUTTON} onClick={() => { setFailure(null); onLook({}); }}>Show it as it is now</button>}
            </p>
          )}
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <button type="button" className={BUTTON} onClick={() => goToBots({})}>Cancel</button>
            <button type="submit" className={PRIMARY} aria-disabled={isSaving || isReading}>{isSaving ? 'Saving it…' : `Save ${partsText(taken.length)}`}</button>
          </div>
        </form>
      )}
    </>
  );
}

/** Without `onTake` it is only shown. */
function PartRow({ part, isTaken = false, onTake }: { part: ManagedBotImportPart; isTaken?: boolean; onTake?: (isTaken: boolean) => void }) {
  const { kind, title, from, text, now, state, says } = part;
  const name = kind === 'instructions' ? KINDS[kind] : `${KINDS[kind]}: ${plain(title)}`;
  return (
    <li data-state={state} className="break-words px-4 py-3 text-sm text-foreground">
      {onTake
        ? <label className={`flex items-center gap-2 font-medium ${touchable}`}><input type="checkbox" className="shrink-0" checked={isTaken} onChange={(event) => onTake(event.target.checked)} /><span className="min-w-0 break-words">{name}</span></label>
        : <p className="font-medium">{name}</p>}
      <p className="text-muted-foreground">{STATES[state]}, from {plain(from)}</p>
      {says && <p>{plain(says)}</p>}
      {state === 'conflict' && <p>{isTaken ? 'The imported text takes the place of the one that the bot has.' : 'The bot keeps what it has. Choose this to take the imported text instead.'}</p>}
      {now !== null && state !== 'same' ? <NoteDiff label={`What changes in ${name}`} before={now} after={text} /> : <PlainText label={`All of ${name}`} text={text} />}
    </li>
  );
}

function Imported({ done: { bot, saved, waitingSkills, drafts }, back }: { done: ManagedBotImported; back: { label: string; go: () => void } }) {
  return (
    <LibraryPage title={`${bot.name} is ready`} back={back} notice={`${partsText(saved)} saved.`}>
      <ul aria-label="What is next" className={ROWS}>
        <li className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-foreground">
          <span className="min-w-0 flex-1 basis-64">Only you can read the chat. A first message waits in it, and you send it when you want.</span>
          <button type="button" className={PRIMARY} onClick={() => openFirstChat(bot.id, bot.projects)}>Start a private chat</button>
        </li>
        {waitingSkills.length > 0 && (
          <li className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-foreground">
            <span className="min-w-0 flex-1 basis-64 break-words">{waitingSkills.length === 1 ? 'One skill waits' : `${waitingSkills.length} skills wait`} for you: {waitingSkills.join(', ')}. The bot cannot read it before you accept it.</span>
            <button type="button" className={BUTTON} onClick={() => goToBots({ bot: bot.id, view: 'job' })}>Read the skills</button>
          </li>
        )}
        {drafts > 0 && (
          <li className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-foreground">
            <span className="min-w-0 flex-1 basis-64">{drafts === 1 ? 'One schedule is a draft and is off.' : `${drafts} schedules are drafts and are off.`} You see when each would run and what it costs before you switch it on.</span>
            <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'rules' })}>Look at the rules</button>
          </li>
        )}
        <li className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-foreground">
          <span className="min-w-0 flex-1 basis-64">You can undo the import, or save the bot as a file.</span>
          <button type="button" className={BUTTON} onClick={() => goToBots({ bot: bot.id, view: 'job' })}>Job and imports</button>
        </li>
      </ul>
    </LibraryPage>
  );
}
