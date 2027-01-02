/**
 * PAN-8198: the rooms of this person at `/bots?view=rooms`, the form for a new one, and the place to use the code of an invitation.
 * A room of a linked computer stands here too, and while that computer is away the page says that some are missing.
 */
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_ROOM_NAME_MAX } from '@overdeck/contracts';

import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { touchable } from './chats-thread';
import { goToBots, useAskedAgain } from './managedBotChatsApi';
import { acceptInvite, createRoom, loadRooms, loadSharedBots, MANAGED_BOT_ROOMS_QUERY_KEY, ROOM_CANDIDATES_QUERY_KEY } from './managedBotRoomsApi';
import { useRoomsNotice } from './rooms-delete';
import { choicesOf, REMOTE_WARNING, useRoomCandidates } from './rooms-members';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const SHARED_KEY = ['managed-bots-shared'] as const;
const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const live = { retry: false, networkMode: 'always' } as const;
export const useRooms = () => useQuery({ queryKey: MANAGED_BOT_ROOMS_QUERY_KEY, queryFn: loadRooms, refetchInterval: 15_000, ...live });

function NewRoom({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const candidates = useRoomCandidates();
  const [name, setName] = useState('');
  const [project, setProject] = useState('');
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices = candidates.data ? choicesOf(candidates.data) : [];

  async function save(event: FormEvent) {
    event.preventDefault();
    if (isSaving) return;
    setIsSaving(true);
    setError(null);
    const answer = await createRoom({ name: name.trim(), project: project === '' ? null : project, members: choices.filter(({ key }) => chosen.includes(key)).map(({ input }) => input) });
    setIsSaving(false);
    if (!answer.ok) return setError(answer.failure.error);
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_ROOMS_QUERY_KEY });
    goToBots({ view: 'rooms', room: answer.value.id });
  }
  return (
    <form aria-label="New room" className="mt-3 space-y-3 rounded-lg border border-border p-4" onSubmit={(event) => void save(event)} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <label className="block text-sm text-foreground">Name
        <input className={`${formStyles.input} ${touchable} mt-1`} autoFocus required maxLength={MANAGED_BOT_ROOM_NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      {(candidates.data?.projects.length ?? 0) > 0 && (
        <label className="block text-sm text-foreground">Project the bots may read
          <select className={`${formStyles.select} ${touchable} mt-1`} value={project} onChange={(event) => setProject(event.target.value)}>
            <option value="">None</option>
            {candidates.data!.projects.map((key) => <option key={key} value={key}>{key}</option>)}
          </select>
        </label>
      )}
      <fieldset>
        <legend className="text-sm text-foreground">Who is in it, beside you</legend>
        {candidates.isPending && <p className="mt-1 text-sm text-muted-foreground">Loading…</p>}
        {candidates.isError && <p role="alert" className="mt-1 text-sm text-destructive">{candidates.error.message}</p>}
        {candidates.data && choices.length === 0 && <p className="mt-1 text-sm text-muted-foreground">There is no bot yet. Make one on the Bots page first.</p>}
        {choices.map(({ key, label }) => (
          <label key={key} className={`flex items-center gap-2 break-words text-sm text-foreground ${touchable}`}>
            <input type="checkbox" checked={chosen.includes(key)} onChange={(event) => setChosen(event.target.checked ? [...chosen, key] : chosen.filter((other) => other !== key))} />{label}
          </label>
        ))}
        <p className="mt-1 text-xs text-muted-foreground">{REMOTE_WARNING}</p>
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
        <button type="submit" className={PRIMARY} aria-disabled={isSaving}>Make the room</button>
      </div>
    </form>
  );
}

function SharedWithYou({ onNotice }: { onNotice: (text: string) => void }) {
  const queryClient = useQueryClient();
  const shared = useQuery({ queryKey: SHARED_KEY, queryFn: loadSharedBots, ...live });
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const bots = (shared.data ?? []).filter(({ role }) => role !== 'owner');
  async function accept(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const answer = await acceptInvite(code.trim());
    if (!answer.ok) return setError(answer.failure.error);
    setCode('');
    for (const queryKey of [SHARED_KEY, ROOM_CANDIDATES_QUERY_KEY]) await queryClient.invalidateQueries({ queryKey });
    onNotice(`${plain(answer.value.name)} on ${plain(answer.value.hostLabel)} is shared with you now.`);
  }
  return (
    <section aria-labelledby="bots-shared-heading" className="mt-8">
      <h2 id="bots-shared-heading" className="text-base font-medium text-foreground">Shared with you</h2>
      <p className="mt-1 text-sm text-muted-foreground">Bots of other computers that you may ask. Take one into a room to do so.</p>
      {shared.isError && <p role="alert" className="mt-2 text-sm text-destructive">{shared.error.message}</p>}
      {bots.length > 0 && (
        <ul aria-label="Shared with you" className="mt-2 divide-y divide-border rounded-lg border border-border">
          {bots.map((bot) => <li key={`${bot.hostId}/${bot.id}`} className="break-words px-4 py-3 text-sm text-foreground">{plain(bot.name)} on {plain(bot.hostLabel)}<span className="text-muted-foreground"> · {bot.away ? 'its computer cannot be reached now' : bot.rights.includes('ask') ? 'you may ask it' : 'you may only read its shared work, and no page shows that yet'}</span></li>)}
        </ul>
      )}
      <form aria-label="Use an invitation" className="mt-3 flex flex-wrap items-end gap-3" onSubmit={(event) => void accept(event)}>
        <label className="min-w-0 flex-1 basis-64 text-sm text-foreground">Code of an invitation
          <input className={`${formStyles.input} ${touchable} mt-1 font-mono`} required autoComplete="off" spellCheck={false} value={code} onChange={(event) => setCode(event.target.value)} />
        </label>
        <button type="submit" className={BUTTON}>Use the code</button>
      </form>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
    </section>
  );
}

export function ListManagedBotRooms({ isNew = false }: { isNew?: boolean }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const rooms = useRooms();
  const [isMaking, setIsMaking] = useState(isNew);
  const askedAgain = useAskedAgain(({ times }) => times);
  const [seen, setSeen] = useState(askedAgain);
  if (seen !== askedAgain) {
    setSeen(askedAgain);
    if (isNew) setIsMaking(true);
  }
  const [notice, setNotice] = useState(() => useRoomsNotice.getState().text);
  useEffect(() => useRoomsNotice.setState({ text: '' }), []);
  // The form of a new room takes the keyboard itself.
  useEffect(() => { if (!isNew) headingRef.current?.focus(); }, [isNew]);
  const { data } = rooms;
  return (
    <main data-testid="bot-rooms" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={() => goToBots({})}>Back to Bots</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 text-xl font-medium text-foreground">Rooms</h1>
      <p className="mt-1 text-sm text-muted-foreground">People and bots in one conversation, also over linked computers. A bot works only when somebody names it with @.</p>
      <p role="status" className="mt-2 text-sm text-foreground empty:hidden">{notice}</p>
      {rooms.isPending && <p className="mt-4 text-sm text-muted-foreground">Loading the rooms…</p>}
      {rooms.isError && (
        <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">
          {data ? 'This list may be old.' : 'Could not load the rooms.'} {rooms.error.message}
          <button type="button" className={BUTTON} onClick={() => void rooms.refetch()}>Try again</button>
        </p>
      )}
      {data && data.unreachable.length > 0 && <p className="mt-2 break-words text-sm text-muted-foreground">Cannot be reached now, so its rooms are missing: {data.unreachable.map(plain).join(', ')}.</p>}
      {data && (data.rooms.length === 0 ? <p className="mt-4 text-sm text-muted-foreground">You are in no room yet.</p> : (
        <ul aria-label="Rooms" className="mt-4 divide-y divide-border rounded-lg border border-border">
          {data.rooms.map((room) => (
            <li key={room.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
              <div className="min-w-0 flex-1 basis-64">
                <p className="break-words text-sm text-foreground">{plain(room.name)}{room.isClosed && <span className="text-muted-foreground"> · closed</span>}</p>
                <p className="break-words text-xs text-muted-foreground">{room.role === 'owner' ? '' : `on ${plain(room.hostLabel)} · `}{room.lastPostAt === null ? 'nothing posted yet' : `last post ${when(room.lastPostAt)}`}</p>
              </div>
              <button type="button" className={BUTTON} aria-label={`Open ${plain(room.name)}`} onClick={() => goToBots({ view: 'rooms', room: room.id, ...(room.role === 'owner' ? {} : { host: room.hostId }) })}>Open</button>
            </li>
          ))}
        </ul>
      ))}
      {data?.mayCreate && !isMaking && <button type="button" className={`${BUTTON} mt-3`} onClick={() => setIsMaking(true)}>New room</button>}
      {isMaking && <NewRoom onClose={() => setIsMaking(false)} />}
      <SharedWithYou onNotice={setNotice} />
    </main>
  );
}

export function ManagedBotRoomsEntry() {
  const rooms = useRooms();
  const open = (rooms.data?.rooms ?? []).filter(({ isClosed }) => !isClosed).length;
  return (
    <section aria-labelledby="bot-rooms-heading" className="mt-6">
      <h2 id="bot-rooms-heading" className="text-base font-medium text-foreground">Rooms</h2>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 flex-1 basis-64 text-sm text-muted-foreground">Several bots and people in one conversation, also over linked computers.{rooms.data ? ` ${open === 0 ? 'None is open.' : `${open} open.`}` : ''}</p>
        <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'rooms' })}>Show rooms</button>
      </div>
    </section>
  );
}
