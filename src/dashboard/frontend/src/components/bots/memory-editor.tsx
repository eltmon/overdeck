/**
 * PAN-8189 WI-3: `/bots?bot=<id>&view=memory`: the instructions of a managed bot, what it remembers, its projects, skills and
 * tools, and what it is told in a chat. See docs/managed-bots/memory.md.
 *
 * The server sends each viewer only what they may read, and says what they may change (`mayEdit`, `mayAdd`, `mayGrant`). A
 * change names the version that was on the screen. When somebody else was faster, the draft stays and their text is shown
 * beside it. What a bot suggests is text until the person it is for accepts it.
 *
 * The page stays where it is: a change closes only its own form, notes keep the order they had when the page was opened, and
 * what comes later (a suggestion, a failed read, "Saved") is said in a line that lies over the page.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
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
import { memoryDraft, type Opened, setMemoryDraft } from './memory-drafts';
import { Actions, EditOnBotsPage, type EditorActions, nextRow, type Place, rowProps, Section } from './memory-section';
import { BotAbilities } from './memory-tools';
import { NoteDiff } from './NoteDiff';

const NOTES_POLL_MS = 5_000;
const ABILITIES_POLL_MS = 15_000;
const NOTICE_MS = 8_000;

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const kindText = ({ kind, projectKey }: { kind: ManagedBotNoteKind; projectKey: string | null }): string =>
  kind === 'instructions' ? 'Instructions' : kind === 'private' ? 'Private to you' : `Fact for ${projectKey}`;
const sectionOf = (kind: ManagedBotNoteKind): string => (kind === 'instructions' ? 'Instructions' : 'Notes');
/** What a button names: the start of the text. */
const short = (text: string | null): string => {
  const line = plain((text ?? 'a note without a text').split('\n')[0]!);
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
};

/** How a text fits, in characters: the limit counts bytes, which nobody else does. Null while there is much room. */
function sizeText(text: string, max: number): { isTooLong: boolean; words: string } | null {
  const bytes = new TextEncoder().encode(text).length;
  const characters = (some: number): string => (Math.ceil((some * [...text].length) / bytes / 10) * 10).toLocaleString();
  if (bytes > max) return { isTooLong: true, words: `Too long: shorten it by about ${characters(bytes - max)} characters.` };
  return bytes > max * 0.9 ? { isTooLong: false, words: 'There is little room left.' } : null;
}

/** The text of one note. `start` is what it goes from, and `note` the version a save replaces. */
function NoteForm({ botId, opened, label, start, note, max, choices, projects, busy, onSave, onReload, onClose }: {
  botId: string;
  opened: Opened;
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
  const [kept] = useState(() => {
    const draft = memoryDraft(botId);
    return draft?.opened.id === opened.id ? draft : undefined;
  });
  const [from] = useState(kept?.from ?? start);
  const [text, setText] = useState(kept?.text ?? start);
  const [kind, setKind] = useState<ManagedBotNoteKind | null>(kept?.kind ?? choices[0] ?? null);
  const [project, setProject] = useState(kept?.project ?? projects[0] ?? '');
  const [seen, setSeen] = useState(kept ? kept.seen : note);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const sizeId = useId();
  const [isOvertaken, setIsOvertaken] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const size = sizeText(text.trim(), max);
  // An unchanged text is no draft, so nobody is asked about it.
  useEffect(() => {
    if (text !== from) setMemoryDraft(botId, { opened, from, text, kind, project, seen });
    else if (memoryDraft(botId)?.opened.id === opened.id) setMemoryDraft(botId, null);
  }, [botId, opened, from, text, kind, project, seen]);

  async function save() {
    setError(text.trim() === '' ? 'Write a text first.' : null);
    if (text.trim() === '' || size?.isTooLong) return fieldRef.current?.focus();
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
      noValidate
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
        <textarea ref={fieldRef} autoFocus rows={5} aria-describedby={sizeId} aria-invalid={size?.isTooLong ?? false} className={`${formStyles.textarea} mt-1`} value={text} onChange={(event) => setText(event.target.value)} />
      </label>
      <div className="text-xs text-muted-foreground">
        <p>Do not write a password, a token or a key here.</p>
        {/* Its line is always there, so that Save does not move while somebody writes. */}
        <p id={sizeId} className={`min-h-4 ${size?.isTooLong ? 'text-destructive' : ''}`}>{size?.words}</p>
      </div>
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

/** Where a version comes from. `tidy`: PAN-8193. */
const SOURCES: Partial<Record<string, string>> = { suggestion: 'from a suggestion of the bot', dashboard: 'in the dashboard', tidy: 'when the memory was tidied', 'tidy-duplicate': 'as a duplicate, without asking, as the settings allow' };

function versionText({ revision, action, author, source, fromRevision, at }: ManagedBotNoteRevision): string {
  const what = action === 'create' ? 'written' : action === 'edit' ? 'changed' : action === 'delete' ? 'deleted' : `brought back from version ${fromRevision}`;
  return `Version ${revision}: ${what} by ${plain(author)}, ${when(at)}, ${SOURCES[source] ?? `through ${plain(source)}`}`;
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
      <h3 ref={headingRef} tabIndex={-1} className="w-fit text-sm font-medium text-foreground">History</h3>
      {/* Above the list, so that it does not move when the list arrives. */}
      <Actions busy={false} actions={[{ label: 'Close', name: 'Close the history', run: editor.close }]} />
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
                label: 'Restore this version', name: `Restore this version: ${entry.revision}`,
                run: () => void editor.run(() => changeNote(note.id, { action: 'undo', to: entry.revision, revision: current! }), `Version ${entry.revision} is back, as a new version.`, { closes: [`history-${note.id}`], focus: { section: sectionOf(note.kind), row: note.id, button: true } }),
              }]} />
            )}
          </li>
        ))}
      </ol>}
    </div>
  );
}

/** Exactly what the bot is told when a chat starts. */
function Told({ botId, projects }: { botId: string; projects: readonly string[] }) {
  const [audience, setAudience] = useState<'me' | 'others'>('me');
  const [project, setProject] = useState('');
  const context = useQuery({ queryKey: memoryKey(botId, 'context', audience, project), queryFn: () => loadContext(botId, audience, project), placeholderData: keepPreviousData, retry: false, networkMode: 'always' });
  const isLoading = context.isPending || context.isPlaceholderData;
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
      {/* One height for every text, so that nothing below moves. The text before stays, marked, until the new one is there. */}
      <div className="relative mt-2 flex h-80 flex-col gap-2" aria-busy={isLoading}>
        {isLoading && <p className="absolute right-3 top-3 z-[1] rounded-md border border-border bg-popover px-2 py-1 text-xs text-foreground">Loading…</p>}
        {context.isError && <p role="alert" className="text-sm text-destructive">{context.error.message}</p>}
        {context.data && !context.isError && (
          <>
            {context.data.leftOut > 0 && <p className="text-sm text-destructive">{context.data.leftOut} older notes do not fit, so the bot is not told them. Shorten or delete some.</p>}
            <pre role="region" aria-label="Text for the bot" tabIndex={0} className={`min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-3 font-mono text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${isLoading ? 'text-muted-foreground' : 'text-foreground'}`}>{plain(context.data.text)}</pre>
          </>
        )}
      </div>
    </section>
  );
}

function Notes({ botId, botName, memory, order, shownSuggestions, opened, matches, editor, reload }: { botId: string; botName: string; memory: ManagedBotMemory; order: readonly string[]; shownSuggestions: readonly string[]; opened: Opened | null; matches: (...texts: string[]) => boolean; editor: EditorActions; reload: () => Promise<ManagedBotMemory | undefined> }) {
  const confirm = useConfirm();
  const { busy, run, open, isOpen, close, mayDrop } = editor;
  const maxOf = (kind: ManagedBotNoteKind): number => (kind === 'instructions' ? MANAGED_BOT_INSTRUCTIONS_MAX_BYTES : MANAGED_BOT_NOTE_MAX_BYTES);
  const fresh = (id: string | undefined) => async () => (await reload())?.notes.find((note) => note.id === id) ?? null;
  // An open form stays, with its draft, when a search leaves its note or suggestion out, or it is gone meanwhile.
  const withOpened = <T extends { id: string }>(all: readonly T[], mine: T | undefined): T[] => (mine && !all.some(({ id }) => id === mine.id) ? [...all, mine] : [...all]);
  const found = withOpened(memory.notes, opened?.note)
    .filter((note) => note.id === opened?.note?.id || matches(kindText(note), note.text ?? '', note.author))
    .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const instructions = memory.notes.find(({ kind }) => kind === 'instructions') ?? null;
  const suggestions = withOpened(memory.suggestions.filter(({ id }) => shownSuggestions.includes(id)), opened?.suggestion)
    .filter((entry) => entry.id === opened?.suggestion?.id || matches(kindText(entry), entry.text));
  const suggests = `${botName} suggests`;
  const addable = memory.mayAdd.filter((kind) => kind === 'private' || (kind === 'project' && memory.projects.length > 0));

  async function remove(note: ManagedBotNote) {
    const closes = [`edit-${note.id}`, `history-${note.id}`];
    if (!(await mayDrop(closes))) return;
    const yes = await confirm({
      title: note.kind === 'instructions' ? 'Delete the instructions?' : 'Delete this note?',
      message: `${botName} does not know it in new chats and after its next start. What it already said stays in the chats. You can bring the text back under Deleted.`,
      confirmLabel: 'Delete',
      variant: 'destructive',
    });
    if (yes) await run(() => changeNote(note.id, { action: 'delete', revision: note.revision }), 'Deleted. You can bring it back under Deleted.', { closes, focus: { section: sectionOf(note.kind), row: nextRow(note.id) } });
  }

  const accept = (entry: ManagedBotSuggestion, text: string | undefined, revision: number | undefined, isForm: boolean) =>
    run(() => decideSuggestion(entry.id, { decision: 'accept', ...(text === undefined ? {} : { text }), ...(entry.kind === 'instructions' && revision !== undefined ? { revision } : {}) }), `Accepted. ${botName} knows it in new chats.`, { closes: [`suggestion-${entry.id}`], focus: { section: suggests, row: nextRow(entry.id) }, isForm });

  async function decide(entry: ManagedBotSuggestion, isYes: boolean) {
    const closes = [`suggestion-${entry.id}`];
    if (!(await mayDrop(closes))) return;
    if (isYes) await accept(entry, undefined, instructions?.revision, false);
    else await run(() => decideSuggestion(entry.id, { decision: 'reject' }), 'Rejected. Nothing was saved.', { closes, focus: { section: suggests, row: nextRow(entry.id) } });
  }

  const row = (note: ManagedBotNote) => (
    <li key={note.id} data-testid="managed-bot-note" {...rowProps(note.id)}>
      {note.text === null
        ? <p className="text-sm text-destructive">The file of this text is missing, or was changed outside Overdeck. The bot is not told it. Write it again, or bring back an earlier version.</p>
        : <p className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-sm text-foreground">{plain(note.text)}</p>}
      <p className="mt-1 text-xs text-muted-foreground">{kindText(note)} · {plain(note.author)} · {when(note.updatedAt)} · version {note.revision}</p>
      {note.mayEdit && (
        <Actions busy={busy} actions={[
          { label: 'Edit', name: `Edit: ${short(note.text)}`, run: () => open({ id: `edit-${note.id}`, note }) },
          { label: 'History', name: `History of: ${short(note.text)}`, run: () => open({ id: `history-${note.id}` }) },
          { label: 'Delete', name: `Delete: ${short(note.text)}`, run: () => void remove(note) },
        ]} />
      )}
      {opened && isOpen(`edit-${note.id}`) && (
        <NoteForm
          botId={botId} opened={opened} label={`Edit: ${kindText(note)}`} start={note.text ?? ''} note={note} max={maxOf(note.kind)} choices={[]} projects={[]} busy={busy} onReload={fresh(note.id)} onClose={close}
          onSave={(text, _kind, _project, revision) => run(() => changeNote(note.id, { action: 'edit', text, revision: revision! }), `Saved. ${botName} knows it in new chats.`, { closes: [opened.id], focus: { section: sectionOf(note.kind), row: note.id, button: true }, isForm: true })}
        />
      )}
      {isOpen(`history-${note.id}`) && <History botId={botId} note={note} editor={editor} />}
    </li>
  );
  const newForm = (id: string, label: string, choices: readonly ManagedBotNoteKind[]) => opened && isOpen(id) && (
    <NoteForm
      botId={botId} opened={opened} label={label} start="" note={null} max={maxOf(choices[0]!)} choices={choices} projects={memory.projects} busy={busy} onClose={close}
      // Only instructions can be there already: another window wrote the first ones meanwhile.
      onReload={async () => (await reload())?.notes.find(({ kind }) => kind === 'instructions') ?? null}
      onSave={(text, kind, project, revision) => run<unknown>(() => (instructions && revision !== undefined ? changeNote(instructions.id, { action: 'edit', text, revision }) : addNote(botId, { kind: kind!, project, text })), `Saved. ${botName} knows it in new chats.`, {
        closes: [id], focus: (saved) => ({ section: sectionOf(kind!), row: (saved as { id?: string }).id ?? instructions?.id, button: true }), isForm: true,
      })}
    />
  );

  return (
    <>
      {suggestions.length > 0 && (
        <Section title={suggests} hint="The bot does not know this until you accept it." empty={null} count={suggestions.length}>
          {suggestions.map((entry) => (
            <li key={entry.id} data-testid="managed-bot-suggestion" {...rowProps(entry.id)}>
              {entry.kind === 'instructions' && instructions
                ? <NoteDiff label="Suggested instructions against yours" before={instructions.text ?? ''} after={entry.text} />
                : <p className="whitespace-pre-wrap break-words text-sm text-foreground">{plain(entry.text)}</p>}
              <p className="mt-1 text-xs text-muted-foreground">{kindText(entry)} · {when(entry.createdAt)}</p>
              <Actions busy={busy} actions={[
                { label: 'Accept', name: `Accept: ${short(entry.text)}`, run: () => void decide(entry, true), primary: true },
                { label: 'Edit first', name: `Edit first: ${short(entry.text)}`, run: () => open({ id: `suggestion-${entry.id}`, suggestion: entry }) },
                { label: 'Reject', name: `Reject: ${short(entry.text)}`, run: () => void decide(entry, false) },
              ]} />
              {opened && isOpen(`suggestion-${entry.id}`) && (
                <NoteForm
                  botId={botId} opened={opened} label="Edit the suggestion" start={entry.text} note={entry.kind === 'instructions' ? instructions : null} max={maxOf(entry.kind)} choices={[]} projects={[]} busy={busy}
                  onReload={fresh(instructions?.id)} onClose={close} onSave={(text, _kind, _project, revision) => accept(entry, text, revision, true)}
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
            <Actions busy={busy} actions={[{ label: 'Write instructions', name: 'Write instructions', run: () => open({ id: 'new-instructions' }) }]} />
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
            <Actions busy={busy} actions={[{ label: 'Add a note', name: 'Add a note', run: () => open({ id: 'new-note' }) }]} />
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
                <Actions busy={busy} actions={[{ label: 'History', name: `History of the deleted note: ${kindText(note)}, ${when(note.deletedAt)}`, run: () => open({ id: `history-${note.id}` }) }]} />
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
  const confirm = useConfirm();
  const pageRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openedBy = useRef<HTMLElement | null>(null);
  const [search, setSearch] = useState('');
  // Whoever left with a text that is not saved finds its form open again.
  const [opened, setOpened] = useState<Opened | null>(() => memoryDraft(botId)?.opened ?? null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const [goal, setGoal] = useState<Place | 'opener' | null>(null);
  // Newest first when the page is opened. After that a note keeps its place, and a new one comes last.
  const [order, setOrder] = useState<readonly string[]>([]);
  // A suggestion that comes later waits behind a line, so that it does not push away what somebody reads or writes.
  const [shownSuggestions, setShownSuggestions] = useState<readonly string[] | null>(null);
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, retry: false, networkMode: 'always' });
  const memory = useQuery({ queryKey: memoryKey(botId, 'notes'), queryFn: () => loadMemory(botId), refetchInterval: NOTES_POLL_MS, retry: false, networkMode: 'always' });
  const abilities = useQuery({ queryKey: memoryKey(botId, 'abilities'), queryFn: () => loadAbilities(botId), refetchInterval: ABILITIES_POLL_MS, retry: false, networkMode: 'always' });
  const botName = directory.data?.bots.find((bot) => bot.kind === 'managed' && bot.id === botId)?.name ?? 'This bot';

  const unplaced = (memory.data?.notes ?? []).filter(({ id }) => !order.includes(id));
  if (unplaced.length > 0) setOrder([...order, ...unplaced.map(({ id }) => id)]);
  const suggestionIds = memory.data?.suggestions.map(({ id }) => id);
  if (suggestionIds && shownSuggestions === null) setShownSuggestions(suggestionIds);
  const waiting = shownSuggestions === null ? [] : (suggestionIds ?? []).filter((id) => !shownSuggestions.includes(id));

  // Whoever comes from another page has lost the button they used.
  useEffect(() => {
    if (document.activeElement === document.body) headingRef.current?.focus();
  }, []);
  useEffect(() => {
    if (notice === '') return;
    const timer = setTimeout(() => setNotice(''), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  // Only when the button or form that had the focus is gone. Who went on somewhere else stays there.
  useEffect(() => {
    if (goal === null || (document.activeElement !== null && document.activeElement !== document.body)) return;
    if (goal === 'opener') return (openedBy.current?.isConnected ? openedBy.current : headingRef.current)?.focus();
    const row = goal.row === undefined ? null : pageRef.current?.querySelector<HTMLElement>(`[data-row="${goal.row}"]`);
    const sections = [...(pageRef.current?.querySelectorAll('section') ?? [])];
    const section = sections.find((element) => element.getAttribute('aria-label') === goal.section) ?? sections[0];
    ((goal.button ? row?.querySelector('button') : row) ?? section?.querySelector('h2') ?? headingRef.current)?.focus();
  }, [goal]);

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
  /** True when there is no changed text, or the person gives it up. */
  async function mayDrop(ids?: string[]): Promise<boolean> {
    const draft = memoryDraft(botId);
    if (!draft || (ids && !ids.includes(draft.opened.id))) return true;
    const yes = await confirm({ title: 'Drop your text?', message: 'What you wrote is not saved.', confirmLabel: 'Drop it', cancelLabel: 'Keep writing', variant: 'destructive' });
    if (yes) {
      setMemoryDraft(botId, null);
      setOpened(null);
    }
    return yes;
  }
  /** At once when there is nothing to ask, so that the first key somebody presses reaches the new form. */
  function afterDraft(go: () => void): void {
    if (!memoryDraft(botId)) go();
    else void mayDrop().then((may) => { if (may) go(); });
  }
  const editor: EditorActions = {
    busy,
    async run(change, done, { closes = [], focus, isForm = false }) {
      setBusy(true);
      setFailure(null);
      setNotice('');
      const answer = await change();
      // Also after a refusal: it often says that the page is old.
      await refresh();
      setBusy(false);
      if (answer.ok) {
        if (closes.includes(memoryDraft(botId)?.opened.id ?? '')) setMemoryDraft(botId, null);
        setOpened((now) => (now && closes.includes(now.id) ? null : now));
        setNotice(done);
        setGoal(typeof focus === 'function' ? focus(answer.value) : { ...focus });
      } else if (!isForm) setFailure(answer.failure.error);
      return answer;
    },
    open: (next) => {
      const by = document.activeElement as HTMLElement | null;
      if (opened?.id !== next.id) afterDraft(() => {
        openedBy.current = by;
        setNotice('');
        setFailure(null);
        setGoal(null);
        setOpened(next);
      });
    },
    isOpen: (id) => opened?.id === id,
    close: () => afterDraft(() => {
      setOpened(null);
      setFailure(null);
      setGoal('opener');
    }),
    leave: () => afterDraft(() => goToBots({})),
    toApps: () => afterDraft(() => goToBots({ bot: botId, view: 'apps' })),
    mayDrop,
  };
  const showWaiting = () => {
    setShownSuggestions([...(shownSuggestions ?? []), ...waiting]);
    setGoal({ section: `${botName} suggests`, row: waiting[0] });
  };
  const problem = memory.error ?? abilities.error;
  const projects = (memory.data?.projects ?? []).filter((key) => matches(key));
  const hasLine = notice !== '' || failure !== null || problem !== null || waiting.length > 0;

  return (
    <div ref={pageRef} className="mx-auto w-full max-w-3xl px-6 py-8 max-sm:px-4 [&_:is(button,h2,h3,input,li,select,textarea)]:scroll-mt-16" data-testid="bot-memory">
      <button type="button" className={`${formStyles.button} ${touchable}`} onClick={editor.leave}>Back to Bots</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-3 break-words text-xl font-medium text-foreground focus:outline-none">{botName}: memory and tools</h1>
      {/* Its room is always there, and it stays in view. A longer message lies over the page, so nothing moves. */}
      <div data-testid="bot-memory-line" className="pointer-events-none sticky top-0 z-10 mt-1 h-12 max-md:h-14">
        <div className={`absolute inset-x-0 top-1 flex flex-wrap items-center gap-y-1 rounded-md text-sm text-foreground ${hasLine ? 'pointer-events-auto border border-border bg-popover px-3 py-1' : ''}`}>
          {problem && (
            <p role="alert" className="mr-3 flex flex-wrap items-center gap-2 text-destructive">
              {memory.data && abilities.data ? 'This page may be old.' : 'Could not load all of this page.'} {problem.message}
              <button type="button" className={`${formStyles.button} ${touchable}`} onClick={() => void queryClient.invalidateQueries({ queryKey: memoryKey(botId) })}>Try again</button>
            </p>
          )}
          {failure && <p role="alert" className="mr-3 py-1 text-destructive">{failure}</p>}
          <p role="status" className={notice === '' ? '' : 'mr-3 py-1'}>{notice}</p>
          <div aria-live="polite" className="flex items-center gap-2">
            {waiting.length > 0 && (
              <>
                <span>{waiting.length} new {waiting.length === 1 ? 'suggestion' : 'suggestions'}</span>
                <button type="button" className={`${formStyles.button} ${touchable}`} aria-label="Show the new suggestions" onClick={showWaiting}>Show</button>
              </>
            )}
          </div>
        </div>
      </div>
      {memory.isPending && <p className="mt-2 text-sm text-muted-foreground">Loading the memory of this bot…</p>}
      {(memory.data || abilities.data) && (
        <label className="mt-1 block text-sm text-foreground">Search
          <input type="search" className={`${formStyles.input} ${touchable} mt-1`} placeholder="Instructions, notes, projects, skills and tools" value={search} onChange={(event) => setSearch(event.target.value)} />
        </label>
      )}
      {memory.data && (
        <>
          <Notes botId={botId} botName={botName} memory={memory.data} order={order} shownSuggestions={shownSuggestions ?? []} opened={opened} matches={matches} editor={editor} reload={async () => (await memory.refetch()).data} />
          <Section title="Projects" hint={<EditOnBotsPage onLeave={editor.leave} />} empty={memory.data.projects.length === 0 ? 'No projects you may ask this bot about.' : null} count={projects.length}>
            {projects.map((key) => <li key={key} className="px-4 py-2 text-sm text-foreground">{key}</li>)}
          </Section>
          <Told botId={botId} projects={memory.data.projects} />
        </>
      )}
      {/* Last, because they arrive last: looking for the skills takes longer. */}
      {abilities.data && !memory.isPending && <BotAbilities botId={botId} botName={botName} abilities={abilities.data} matches={matches} editor={editor} />}
    </div>
  );
}
