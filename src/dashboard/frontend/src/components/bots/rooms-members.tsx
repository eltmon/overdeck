/**
 * PAN-8198: who is in a room, and the form with which the operator takes somebody in. Names are never typed: the operator chooses
 * from the bots and people that this computer knows, so that two with one name stay two.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ManagedBotInvitedRole, ManagedBotRoomCandidates, ManagedBotRoomMember, ManagedBotRoomMemberInput, ManagedBotRoomView } from '@overdeck/contracts';

import { useConfirm } from '../DialogProvider';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { touchable } from './chats-thread';
import { changeRoom, loadRoomCandidates, ROOM_CANDIDATES_QUERY_KEY, type RoomChange } from './managedBotRoomsApi';

const BUTTON = `${formStyles.button} ${touchable}`;
const SELECT = `${formStyles.select} ${touchable}`;
export const ROLE_WORDS: Record<ManagedBotInvitedRole, string> = { member: 'May write', viewer: 'Only reads' };

export interface Choice { readonly key: string; readonly label: string; readonly isPerson: boolean; readonly input: ManagedBotRoomMemberInput }

export function choicesOf({ bots, people }: ManagedBotRoomCandidates): Choice[] {
  return [
    ...bots.map((bot): Choice => ({ key: bot.ref, label: `${plain(bot.name)}, bot on ${plain(bot.computer)}`, isPerson: false, input: { bot: bot.ref } })),
    ...people.map((person): Choice => ({
      key: `${person.kind}:${person.id}`, label: person.kind === 'machine' ? `The operator of ${plain(person.label)}` : `${plain(person.label)}, teammate`, isPerson: true,
      input: { person: { kind: person.kind as 'member' | 'machine', id: person.id }, role: 'member' },
    })),
  ];
}

export const useRoomCandidates = (enabled = true) => useQuery({ queryKey: ROOM_CANDIDATES_QUERY_KEY, queryFn: loadRoomCandidates, enabled, retry: false, networkMode: 'always' });

/** What taking somebody in means, before it is done. */
export const REMOTE_WARNING = 'Everybody who may write in the room can ask a bot of a linked computer, and that computer sees you as the one who asks.';

export function RoomMembers({ view, mayChange, onChanged }: { view: ManagedBotRoomView; mayChange: boolean; onChanged: (text: string) => Promise<void> }) {
  const confirm = useConfirm();
  const mayEdit = mayChange && !view.isClosed;
  const candidates = useRoomCandidates(mayEdit);
  const [adding, setAdding] = useState('');
  const [role, setRole] = useState<ManagedBotInvitedRole>('member');
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(change: RoomChange, done: string) {
    if (isBusy) return;
    setIsBusy(true);
    setError(null);
    const answer = await changeRoom(view.id, view.revision, change);
    setIsBusy(false);
    if (!answer.ok) return setError(answer.failure.error);
    setAdding('');
    await onChanged(done);
  }
  async function remove(member: ManagedBotRoomMember) {
    const name = plain(member.name);
    const message = member.kind === 'bot' ? 'It gets nothing from this room any more, also not what is planned for later, and its open work here is told to stop.' : 'They cannot read or write here any more, and the work their posts started is told to stop. What they planned for later is not posted.';
    if (await confirm({ title: `Take out ${name} (${member.address})?`, message, confirmLabel: 'Take out', variant: 'destructive' })) await run({ action: 'remove', member: member.id }, `${name} (${member.address}) is out.`);
  }
  async function close() {
    if (await confirm({ title: 'Close this room?', message: 'Nobody can post any more, and all open work is told to stop. Everybody in it can still read it. You cannot open it again.', confirmLabel: 'Close the room', variant: 'destructive' })) await run({ action: 'close' }, 'The room is closed.');
  }

  const choices = candidates.data ? choicesOf(candidates.data) : [];
  const chosen = choices.find(({ key }) => key === adding);
  return (
    <section aria-label="Members" className="mt-3">
      <ul aria-label="Members" className="divide-y divide-border rounded-lg border border-border">
        {view.members.map((member) => (
          <li key={member.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
            <div className="min-w-0 flex-1 basis-64">
              <p className="break-words text-sm text-foreground">{member.mine ? 'You' : plain(member.name)}</p>
              <p className="break-words text-xs text-muted-foreground"><span className="font-mono">@{member.address}</span> · {member.kind === 'bot' ? `bot on ${plain(member.computer)}` : member.role === 'owner' ? 'runs the room' : ROLE_WORDS[member.role!]}</p>
            </div>
            {mayEdit && member.kind === 'person' && member.role !== 'owner' && (
              <select aria-label={`What ${plain(member.name)} may do`} className={`${SELECT} !w-auto`} value={member.role!} onChange={(event) => void run({ action: 'role', member: member.id, role: event.target.value as ManagedBotInvitedRole }, `${plain(member.name)}: ${ROLE_WORDS[event.target.value as ManagedBotInvitedRole].toLowerCase()}.`)}>
                {Object.entries(ROLE_WORDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            )}
            {mayEdit && member.role !== 'owner' && <button type="button" className={BUTTON} aria-disabled={isBusy} aria-label={`Take out ${plain(member.name)} (${member.address})`} onClick={() => void remove(member)}>Take out</button>}
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      {candidates.isError && <p role="alert" className="mt-2 text-sm text-destructive">Could not load whom you can take in. {candidates.error.message}</p>}
      {mayEdit && candidates.data && (
        <form aria-label="Take somebody in" className="mt-3 flex flex-wrap items-end gap-3 text-sm text-foreground" onSubmit={(event) => {
          event.preventDefault();
          if (chosen) void run({ action: 'add', member: 'person' in chosen.input ? { ...chosen.input, role } : chosen.input }, `${chosen.label} is in. They read what is posted from now on.`);
        }}>
          <label className="min-w-0 max-w-full">Take in
            <select className={`${SELECT} mt-1`} value={adding} onChange={(event) => setAdding(event.target.value)}>
              <option value="">Choose…</option>
              {choices.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          {chosen?.isPerson && (
            <label>What they may do
              <select className={`${SELECT} mt-1`} value={role} onChange={(event) => setRole(event.target.value as ManagedBotInvitedRole)}>{Object.entries(ROLE_WORDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
            </label>
          )}
          <button type="submit" className={BUTTON} aria-disabled={!chosen || isBusy}>Take in</button>
          <button type="button" className={BUTTON} aria-disabled={isBusy} onClick={() => void close()}>Close the room</button>
          <p className="basis-full text-xs text-muted-foreground">{REMOTE_WARNING} A bot here asks each person for their own access.</p>
        </form>
      )}
    </section>
  );
}
