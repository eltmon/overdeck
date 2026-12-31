/**
 * PAN-8189 WI-3: `/bots?bot=<id>&view=memory`: the instructions of a managed bot, what it remembers, its projects, skills and
 * tools, and what it is told in a chat. See docs/managed-bots/memory.md.
 *
 * The server sends each viewer only what they may read, and says what they may change (`mayEdit`, `mayAdd`, `mayGrant`). A
 * change names the version that was on the screen. When somebody else was faster, the draft stays and their text is shown
 * beside it. What a bot suggests is text until the person it is for accepts it.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MANAGED_BOT_INSTRUCTIONS_MAX_BYTES, MANAGED_BOT_NOTE_MAX_BYTES, type ManagedBotDeletedNote, type ManagedBotMemory, type ManagedBotNote, type ManagedBotNoteKind, type ManagedBotNoteRevision,
  type ManagedBotSuggestion,
} from '@overdeck/contracts';

import { useConfirm } from '../DialogProvider';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { touchable } from './chats-thread';
import { goToBots } from './managedBotChatsApi';
import { addNote, changeNote, decideSuggestion, loadAbilities, loadContext, loadMemory, loadNoteHistory, memoryKey } from './managedBotMemoryApi';
import { loadBotDirectory, type ManagedBotAnswer, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';
import { Actions, type EditorActions, Section } from './memory-section';
import { BotAbilities } from './memory-tools';
import { NoteDiff } from './NoteDiff';

const NOTES_POLL_MS = 5_000;
const ABILITIES_POLL_MS = 15_000;

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const kindText = ({ kind, projectKey }: { kind: ManagedBotNoteKind; projectKey: string | null }): string =>
  kind === 'instructions' ? 'Instructions' : kind === 'private' ? 'Private to you' : `Fact for ${projectKey}`;
/** What a button names: the start of the text. */
const short = (text: string | null): string => {
  const line = plain((text ?? 'a note without a text').split('\n')[0]!);
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
};

/** The text of one note. `start` is what it goes from, and `note` the version a save replaces. */
function NoteForm({ label, start, note, max, choices, projects, busy, onSave, onReload, onClose }: {
  label: string;
  start: string;
  note: ManagedBotNote | null;
  max: number;
  /** For a new note: the kinds to choose from. */
  choices: readonly ManagedBotNoteKind[];
  projects: readonly string[];
  busy: boolean;
  onSave: (text: string, kind: ManagedBotNoteKind | null, project: string | null, revision: number | undefined) => Promise<ManagedBotAnswer<unknown>>;
  onReload: () => Promise<ManagedBotNote | null>;
  onClose: () => void;
}) {
  const [text, setText] = useState(start);
  const [kind, setKind] = useState<ManagedBotNoteKind | null>(choices[0] ?? null);
  const [project, setProject] = useState(projects[0] ?? '');
  const [seen, setSeen] = useState(note);
  const [isOvertaken, setIsOvertaken] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bytes = new TextEncoder().encode(text).length;

  async function save() {
    setError(null);
    const answer = await onSave(text, kind, kind === 'project' ? project : null, seen?.revision);
    if (answer.ok) return;
    if (answer.failure.code !== 'stale-revision') return setError(answer.failure.error);
    const fresh = await onReload();
    if (!fresh) return setError('This was deleted meanwhile. Your text is still here: copy it, or bring the note back under Deleted.');
    setSeen(fresh);
    setIsOvertaken(true);
  }
  return (
    <form
      aria-label={label}
      className="mt-3 space-y-3 rounded-lg border border-border p-4"
      onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}
      onSubmit={(event) => { event.preventDefault(); if (!busy) void save(); }}
    >
      {choices.length > 1 && (
        <label className="block text-sm text-foreground">For whom
          <select className={`${formStyles.select} ${touchable} mt-1`} value={kind ?? ''} onChange={(event) => setKind(event.target.value as ManagedBotNoteKind)}>
            {choices.map((choice) => <option key={choice} value={choice}>{choice === 'private' ? 'Only you' : 'Everybody who may ask the bot about a project'}</option>)}
          </select>
        </label>
      )}
      {kind === 'project' && (
        <label className="block text-sm text-foreground">Project
          <select className={`${formStyles.select} ${touchable} mt-1`} value={project} onChange={(event) => setProject(event.target.value)}>
            {projects.map((key) => <option key={key} value={key}>{key}</option>)}
          </select>
        </label>
      )}
      <label className="block text-sm text-foreground">Text
        <textarea autoFocus rows={5} className={`${formStyles.textarea} mt-1`} value={text} onChange={(event) => setText(event.target.value)} />
      </label>
      <p className={`text-xs ${bytes > max ? 'text-destructive' : 'text-muted-foreground'}`}>{bytes.toLocaleString()} of {max.toLocaleString()} bytes. Do not write a password, a token or a key here.</p>
      {isOvertaken && seen && (
        <div role="alert" className="text-sm text-destructive">
          {plain(seen.author)} changed this meanwhile. Save again to replace that text with yours. This is the difference:
          <NoteDiff label="Your text against the saved one" before={seen.text ?? ''} after={text} />
        </div>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={`${formStyles.button} ${touchable}`} onClick={onClose}>Cancel</button>
        <button type="submit" className={`${formStyles.primaryButton} ${touchable}`} aria-disabled={busy}>Save</button>
      </div>
    </form>
  );
}

function versionText({ revision, action, author, source, fromRevision, at }: ManagedBotNoteRevision): string {
  const what = action === 'create' ? 'written' : action === 'edit' ? 'changed' : action === 'delete' ? 'deleted' : `brought back from version ${fromRevision}`;
  return `Version ${revision}: ${what} by ${plain(author)}, ${when(at)}, ${source === 'suggestion' ? 'from a suggestion of the bot' : source === 'dashboard' ? 'in the dashboard' : `through ${plain(source)}`}`;
}

/** Every version, with what it changed. The current one comes first. */
function History({ botId, note, editor }: { botId: string; note: ManagedBotNote | ManagedBotDeletedNote; editor: EditorActions }) {
  const history = useQuery({ queryKey: memoryKey(botId, 'history', note.id), queryFn: () => loadNoteHistory(note.id), retry: false, networkMode: 'always' });
  const revisions = history.data?.revisions ?? [];
  const current = history.data?.note.revision;
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => headingRef.current?.focus(), []);
  return (
    <div role="group" aria-label={`History: ${kindText(note)}`} className="mt-3 rounded-lg border border-border p-4" onKeyDown={(event) => { if (event.key === 'Escape') editor.close(); }}>
      <h3 ref={headingRef} tabIndex={-1} className="text-sm font-medium text-foreground">History</h3>
      {history.isPending && <p className="mt-2 text-sm text-muted-foreground">Loading the history…</p>}
      {history.isError && <p role="alert" className="mt-2 text-sm text-destructive">{history.error.message}</p>}
      {history.data && <ol aria-label="Versions" className="mt-2 space-y-4">
        {revisions.map((entry, at) => (
          <li key={entry.revision}>
            <p className="text-sm text-foreground">{versionText(entry)}</p>
            {entry.text === null && entry.action !== 'delete'
              ? <p className="text-sm text-destructive">The text of this version is missing, or was changed outside Overdeck.</p>
              : <NoteDiff label={`Changes in version ${entry.revision}`} before={revisions[at + 1]?.text ?? ''} after={entry.text ?? ''} />}
            {entry.text !== null && entry.revision !== current && (
              <Actions busy={editor.busy} actions={[{
                label: 'Restore this version', name: `Restore version ${entry.revision}`,
                run: () => void editor.run(() => changeNote(note.id, { action: 'undo', to: entry.revision, revision: current! }), `Version ${entry.revision} is back, as a new version.`),
              }]} />
            )}
          </li>
        ))}
      </ol>}
      <Actions busy={false} actions={[{ label: 'Close', name: 'Close the history', run: editor.close }]} />
    </div>
  );
}

/** Exactly what the bot is told when a chat starts. */
function Told({ botId, projects }: { botId: string; projects: readonly string[] }) {
  const [audience, setAudience] = useState<'me' | 'others'>('me');
  const [project, setProject] = useState('');
  const context = useQuery({ queryKey: memoryKey(botId, 'context', audience, project), queryFn: () => loadContext(botId, audience, project), retry: false, networkMode: 'always' });
  return (
    <section aria-label="What the bot is told" className="mt-6">
      <h2 className="text-base font-medium text-foreground">What the bot is told</h2>
      <p className="mt-1 text-sm text-muted-foreground">This is the whole text a session of the bot starts with.</p>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        <label className="block text-sm text-foreground">In a chat with
          <select className={`${formStyles.select} ${touchable} mt-1`} value={audience} onChange={(event) => setAudience(event.target.value as 'me' | 'others')}>
            <option value="me">You alone</option>
            <option value="others">You and other people</option>
          </select>
        </label>
        <label className="block text-sm text-foreground">About
          <select className={`${formStyles.select} ${touchable} mt-1`} value={project} onChange={(event) => setProject(event.target.value)}>
            <option value="">No project</option>
            {projects.map((key) => <option key={key} value={key}>{key}</option>)}
          </select>
        </label>
      </div>
      {context.isPending && <p className="mt-2 text-sm text-muted-foreground">Loading…</p>}
      {context.isError && <p role="alert" className="mt-2 text-sm text-destructive">{context.error.message}</p>}
      {context.data && !context.isError && (
        <>
          {context.data.leftOut > 0 && <p className="mt-2 text-sm text-destructive">{context.data.leftOut} older notes do not fit, so the bot is not told them. Shorten or delete some.</p>}
          <pre role="region" aria-label="Text for the bot" tabIndex={0} className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-3 font-mono text-xs text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">{plain(context.data.text)}</pre>
        </>
      )}
    </section>
  );
}

function Notes({ botId, botName, memory, matches, editor, reload }: { botId: string; botName: string; memory: ManagedBotMemory; matches: (...texts: string[]) => boolean; editor: EditorActions; reload: () => Promise<ManagedBotMemory | undefined> }) {
  const confirm = useConfirm();
  const { busy, run, open, isOpen, close } = editor;
  const maxOf = (kind: ManagedBotNoteKind): number => (kind === 'instructions' ? MANAGED_BOT_INSTRUCTIONS_MAX_BYTES : MANAGED_BOT_NOTE_MAX_BYTES);
  const fresh = (id: string | undefined) => async () => (await reload())?.notes.find((note) => note.id === id) ?? null;
  const [edited, setEdited] = useState<ManagedBotNote | null>(null);
  const matching = memory.notes.filter((note) => matches(kindText(note), note.text ?? '', note.author));
  // An open form stays, with its draft, when a search leaves its note out or somebody deletes it.
  const isKept = edited !== null && isOpen(`edit-${edited.id}`) && !matching.some(({ id }) => id === edited.id);
  const found = isKept ? [...matching, memory.notes.find(({ id }) => id === edited.id) ?? edited] : matching;
  const instructions = memory.notes.find(({ kind }) => kind === 'instructions') ?? null;
  const suggestions = memory.suggestions.filter((entry) => matches(kindText(entry), entry.text));
  const addable = memory.mayAdd.filter((kind) => kind === 'private' || (kind === 'project' && memory.projects.length > 0));

  async function remove(note: ManagedBotNote) {
    const yes = await confirm({
      title: note.kind === 'instructions' ? 'Delete the instructions?' : 'Delete this note?',
      message: `${botName} does not know it in new chats and after its next start. What it already said stays in the chats. You can bring the text back under Deleted.`,
      confirmLabel: 'Delete',
      variant: 'destructive',
    });
    if (yes) await run(() => changeNote(note.id, { action: 'delete', revision: note.revision }), 'Deleted. You can bring it back under Deleted.');
  }

  const accept = (entry: ManagedBotSuggestion, text: string | undefined, revision: number | undefined) =>
    run(() => decideSuggestion(entry.id, { decision: 'accept', ...(text === undefined ? {} : { text }), ...(entry.kind === 'instructions' && revision !== undefined ? { revision } : {}) }), `Accepted. ${botName} knows it in new chats.`);

  const row = (note: ManagedBotNote) => (
    <li key={note.id} data-testid="managed-bot-note" className="px-4 py-3">
      {note.text === null
        ? <p className="text-sm text-destructive">The file of this text is missing, or was changed outside Overdeck. The bot is not told it. Write it again, or bring back an earlier version.</p>
        : <p className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-sm text-foreground">{plain(note.text)}</p>}
      <p className="mt-1 text-xs text-muted-foreground">{kindText(note)} · {plain(note.author)} · {when(note.updatedAt)} · version {note.revision}</p>
      {note.mayEdit && (
        <Actions busy={busy} actions={[
          { label: 'Edit', name: `Edit: ${short(note.text)}`, run: () => { setEdited(note); open(`edit-${note.id}`); } },
          { label: 'History', name: `History of: ${short(note.text)}`, run: () => open(`history-${note.id}`) },
          { label: 'Delete', name: `Delete: ${short(note.text)}`, run: () => void remove(note) },
        ]} />
      )}
      {isOpen(`edit-${note.id}`) && (
        <NoteForm
          label={`Edit: ${kindText(note)}`} start={note.text ?? ''} note={note} max={maxOf(note.kind)} choices={[]} projects={[]} busy={busy} onReload={fresh(note.id)} onClose={close}
          onSave={(text, _kind, _project, revision) => run(() => changeNote(note.id, { action: 'edit', text, revision: revision! }), `Saved. ${botName} knows it in new chats.`)}
        />
      )}
      {isOpen(`history-${note.id}`) && <History botId={botId} note={note} editor={editor} />}
    </li>
  );
  const newForm = (id: string, label: string, choices: readonly ManagedBotNoteKind[]) => isOpen(id) && (
    <NoteForm
      label={label} start="" note={null} max={maxOf(choices[0]!)} choices={choices} projects={memory.projects} busy={busy} onClose={close}
      // Only instructions can be there already: another window wrote the first ones meanwhile.
      onReload={async () => (await reload())?.notes.find(({ kind }) => kind === 'instructions') ?? null}
      onSave={(text, kind, project, revision) => run(() => (instructions && revision !== undefined ? changeNote(instructions.id, { action: 'edit', text, revision }) : addNote(botId, { kind: kind!, project, text })), `Saved. ${botName} knows it in new chats.`)}
    />
  );

  return (
    <>
      {suggestions.length > 0 && (
        <Section title={`${botName} suggests`} hint="The bot does not know this until you accept it." empty={null} count={suggestions.length}>
          {suggestions.map((entry) => (
            <li key={entry.id} data-testid="managed-bot-suggestion" className="px-4 py-3">
              {entry.kind === 'instructions' && instructions
                ? <NoteDiff label="Suggested instructions against yours" before={instructions.text ?? ''} after={entry.text} />
                : <p className="whitespace-pre-wrap break-words text-sm text-foreground">{plain(entry.text)}</p>}
              <p className="mt-1 text-xs text-muted-foreground">{kindText(entry)} · {when(entry.createdAt)}</p>
              <Actions busy={busy} actions={[
                { label: 'Accept', name: `Accept: ${short(entry.text)}`, run: () => void accept(entry, undefined, instructions?.revision), primary: true },
                { label: 'Edit first', name: `Edit first: ${short(entry.text)}`, run: () => open(`suggestion-${entry.id}`) },
                { label: 'Reject', name: `Reject: ${short(entry.text)}`, run: () => void run(() => decideSuggestion(entry.id, { decision: 'reject' }), 'Rejected. Nothing was saved.') },
              ]} />
              {isOpen(`suggestion-${entry.id}`) && (
                <NoteForm
                  label="Edit the suggestion" start={entry.text} note={entry.kind === 'instructions' ? instructions : null} max={maxOf(entry.kind)} choices={[]} projects={[]} busy={busy}
                  onReload={fresh(instructions?.id)} onClose={close} onSave={(text, _kind, _project, revision) => accept(entry, text, revision)}
                />
              )}
            </li>
          ))}
        </Section>
      )}
      <Section
        title="Instructions" hint="What the bot always follows. Everybody who may ask the bot can learn what is in here." empty={instructions ? null : 'This bot has no instructions.'}
        count={found.filter(({ kind }) => kind === 'instructions').length}
        after={memory.mayAdd.includes('instructions') && (!instructions || isOpen('new-instructions')) && (
          <>
            <Actions busy={busy} actions={[{ label: 'Write instructions', name: 'Write instructions', run: () => open('new-instructions') }]} />
            {newForm('new-instructions', 'Write instructions', ['instructions'])}
          </>
        )}
      >
        {found.filter(({ kind }) => kind === 'instructions').map(row)}
      </Section>
      <Section
        title="Notes" hint="A private note is used only in your own chats with the bot. A fact is for everybody who may ask it about the project." empty={memory.notes.every(({ kind }) => kind === 'instructions') ? 'No notes yet.' : null}
        count={found.filter(({ kind }) => kind !== 'instructions').length}
        after={addable.length > 0 && (
          <>
            <Actions busy={busy} actions={[{ label: 'Add a note', name: 'Add a note', run: () => open('new-note') }]} />
            {newForm('new-note', 'Add a note', addable)}
          </>
        )}
      >
        {found.filter(({ kind }) => kind !== 'instructions').map(row)}
      </Section>
      {memory.deleted.length > 0 && (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer text-foreground">Deleted ({memory.deleted.length})</summary>
          <p className="mt-1 text-muted-foreground">The bot is not told these. Their old versions are kept so that you can bring them back.</p>
          <ul aria-label="Deleted" className="mt-2 divide-y divide-border rounded-lg border border-border">
            {memory.deleted.map((note) => (
              <li key={note.id} className="px-4 py-3">
                <p className="text-sm text-foreground">{kindText(note)}, deleted {when(note.deletedAt)}</p>
                <Actions busy={busy} actions={[{ label: 'History', name: `History of the deleted note: ${kindText(note)}, ${when(note.deletedAt)}`, run: () => open(`history-${note.id}`) }]} />
                {isOpen(`history-${note.id}`) && <History botId={botId} note={note} editor={editor} />}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

export function EditorManagedBotMemory({ botId }: { botId: string }) {
  const queryClient = useQueryClient();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openedBy = useRef<HTMLElement | null>(null);
  const [search, setSearch] = useState('');
  const [opened, setOpened] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, retry: false, networkMode: 'always' });
  const memory = useQuery({ queryKey: memoryKey(botId, 'notes'), queryFn: () => loadMemory(botId), refetchInterval: NOTES_POLL_MS, retry: false, networkMode: 'always' });
  const abilities = useQuery({ queryKey: memoryKey(botId, 'abilities'), queryFn: () => loadAbilities(botId), refetchInterval: ABILITIES_POLL_MS, retry: false, networkMode: 'always' });
  const botName = directory.data?.bots.find((bot) => bot.kind === 'managed' && bot.id === botId)?.name ?? 'This bot';

  // Whoever comes from another page has lost the button they used.
  useEffect(() => {
    if (document.activeElement === document.body) headingRef.current?.focus();
  }, []);

  const matches = (...texts: string[]): boolean => texts.some((text) => text.toLowerCase().includes(search.trim().toLowerCase()));
  /** The rows with their buttons come back in one step with the end of `busy`, so no click between the two is lost. */
  async function refresh() {
    const rows = [memoryKey(botId, 'notes'), memoryKey(botId, 'abilities')] as const;
    await Promise.all(rows.map((queryKey) => queryClient.cancelQueries({ queryKey })));
    const [notes, tools] = await Promise.allSettled([loadMemory(botId), loadAbilities(botId)]);
    if (notes.status === 'fulfilled') queryClient.setQueryData(rows[0], notes.value);
    if (tools.status === 'fulfilled') queryClient.setQueryData(rows[1], tools.value);
    for (const part of ['context', 'history']) void queryClient.invalidateQueries({ queryKey: memoryKey(botId, part) });
  }
  const editor: EditorActions = {
    busy,
    async run(change, done) {
      setBusy(true);
      setFailure(null);
      setNotice('');
      const answer = await change();
      // Also after a refusal: it often says that the page is old.
      await refresh();
      setBusy(false);
      if (answer.ok) {
        setOpened(null);
        setNotice(done);
        headingRef.current?.focus();
      } else setFailure(answer.failure.error);
      return answer;
    },
    open: (id) => {
      openedBy.current = document.activeElement as HTMLElement | null;
      setNotice('');
      setFailure(null);
      setOpened(id);
    },
    isOpen: (id) => opened === id,
    close: () => {
      setOpened(null);
      setFailure(null);
      const back = openedBy.current?.isConnected ? openedBy.current : headingRef.current;
      back?.focus();
    },
  };
  const problem = memory.error ?? abilities.error;
  // A form shows its own refusal, beside the text it is about.
  const isFormOpen = opened !== null && !opened.startsWith('history-') && !opened.startsWith('tool-');
  const projects = (memory.data?.projects ?? []).filter((key) => matches(key));

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-8 max-sm:px-4" data-testid="bot-memory">
      <button type="button" className={`${formStyles.button} ${touchable}`} onClick={() => goToBots({})}>Back to Bots</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-3 break-words text-xl font-medium text-foreground">{botName}: memory and tools</h1>
      <p role="status" className="mt-2 text-sm text-foreground empty:hidden">{notice}</p>
      {failure && !isFormOpen && <p role="alert" className="mt-2 text-sm text-destructive">{failure}</p>}
      {problem && (
        <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">
          {memory.data && abilities.data ? 'This page may be old.' : 'Could not load all of this page.'} {problem.message}
          <button type="button" className={`${formStyles.button} ${touchable}`} onClick={() => void queryClient.invalidateQueries({ queryKey: memoryKey(botId) })}>Try again</button>
        </p>
      )}
      {memory.isPending && <p className="mt-2 text-sm text-muted-foreground">Loading the memory of this bot…</p>}
      {(memory.data || abilities.data) && (
        <label className="mt-4 block text-sm text-foreground">Search
          <input type="search" className={`${formStyles.input} ${touchable} mt-1`} placeholder="Instructions, notes, projects, skills and tools" value={search} onChange={(event) => setSearch(event.target.value)} />
        </label>
      )}
      {memory.data && (
        <>
          <Notes botId={botId} botName={botName} memory={memory.data} matches={matches} editor={editor} reload={async () => (await memory.refetch()).data} />
          <Section title="Projects" hint="Change them with Edit on the Bots page." empty={memory.data.projects.length === 0 ? 'No projects you may ask this bot about.' : null} count={projects.length}>
            {projects.map((key) => <li key={key} className="px-4 py-2 text-sm text-foreground">{key}</li>)}
          </Section>
        </>
      )}
      {abilities.data && <BotAbilities botId={botId} botName={botName} abilities={abilities.data} matches={matches} editor={editor} />}
      {memory.data && <Told botId={botId} projects={memory.data.projects} />}
    </main>
  );
}
