/**
 * PAN-8198: `/bots?bot=<id>&view=people`, for the operator: with whom the bot is shared, and which other bots it may ask or be asked by.
 *
 * Nothing here lets anybody approve a step. The code of an invitation is shown once; Overdeck keeps only its hash.
 */
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_INVITE_DEFAULT_HOURS, type ManagedBotInvitedRole, type ManagedBotMember, type ManagedBotPeer, type ManagedBotPrincipal } from '@overdeck/contracts';

import { useMoneyFormat } from '../../lib/displayCurrency';
import { useConfirm } from '../DialogProvider';
import { writeClipboard } from '../Settings/anywhere/connectMessage';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { touchable } from './chats-thread';
import { useManagedBotAuthority } from './managedBotAuthorityApi';
import { goToBots } from './managedBotChatsApi';
import { changePerson, invitePerson, loadPeers, loadPeople, peopleKey, savePeer, withdrawInvite } from './managedBotRoomsApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY, type ManagedBotAnswer } from './managedBotsApi';
import { useRoomCandidates } from './rooms-members';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const SELECT = `${formStyles.select} ${touchable}`;
const ROLES: Record<ManagedBotInvitedRole, string> = { member: 'Member: reads the shared work, asks and stops', viewer: 'Viewer: only reads the shared work, and no page shows that yet' };
const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const keyOf = ({ kind, id }: Pick<ManagedBotPrincipal, 'kind' | 'id'>): string => `${kind}:${id}`;
type Run = <T>(change: () => Promise<ManagedBotAnswer<T>>, done: string) => Promise<ManagedBotAnswer<T>>;

function Row({ title, detail, children }: { title: string; detail: string; children?: ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1 basis-64">
        <p className="break-words text-sm text-foreground">{title}</p>
        <p className="break-words text-xs text-muted-foreground">{detail}</p>
      </div>
      {children}
    </li>
  );
}

function InviteForm({ botId, botName, projects, people, onRun, onClose }: { botId: string; botName: string; projects: readonly string[]; people: readonly ManagedBotPrincipal[]; onRun: Run; onClose: () => void }) {
  const [who, setWho] = useState('');
  const [role, setRole] = useState<ManagedBotInvitedRole>('member');
  const [chosen, setChosen] = useState<readonly string[]>(projects);
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const person = people.find((one) => keyOf(one) === who);
  async function invite(event: FormEvent) {
    event.preventDefault();
    if (!person) return;
    setError(null);
    const answer = await onRun(() => invitePerson(botId, { principal: person, role, projects: [...chosen], expiresInHours: MANAGED_BOT_INVITE_DEFAULT_HOURS }), 'The invitation is ready. Give its code to that person.');
    if (answer.ok) setCode(answer.value);
    else setError(answer.failure.error);
  }
  if (code !== null) {
    return (
      <div role="group" aria-label="The invitation" className="mt-3 rounded-lg border border-border p-4 text-sm text-foreground">
        <p>Send this code to {plain(person!.label)}. They use it under Bots, Rooms, on their own computer. It works once, only for them, for {MANAGED_BOT_INVITE_DEFAULT_HOURS / 24} days, and it is not shown again.</p>
        <code className="mt-2 block break-all font-mono text-xs" data-testid="invite-code">{code}</code>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className={PRIMARY} onClick={() => void writeClipboard(code)}>Copy the code</button>
          <button type="button" className={BUTTON} onClick={onClose}>Done</button>
        </div>
      </div>
    );
  }
  return (
    <form aria-label={`Share ${botName}`} className="mt-3 space-y-3 rounded-lg border border-border p-4 text-sm text-foreground" onSubmit={(event) => void invite(event)} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      <label className="block">Person
        <select className={`${SELECT} mt-1`} autoFocus required value={who} onChange={(event) => setWho(event.target.value)}>
          <option value="">Choose…</option>
          {people.map((one) => <option key={keyOf(one)} value={keyOf(one)}>{one.kind === 'machine' ? `The operator of ${plain(one.label)}` : `${plain(one.label)}, teammate`}</option>)}
        </select>
      </label>
      {people.length === 0 && <p className="text-muted-foreground">Nobody to choose yet. Link the computer of that person first. A teammate appears here after they tried to ask a bot.</p>}
      <label className="block">What they may do
        <select className={`${SELECT} mt-1`} value={role} onChange={(event) => setRole(event.target.value as ManagedBotInvitedRole)}>{Object.entries(ROLES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
      </label>
      {projects.length > 0 && (
        <fieldset>
          <legend>Projects they may ask about</legend>
          {projects.map((key) => <label key={key} className={`flex items-center gap-2 ${touchable}`}><input type="checkbox" checked={chosen.includes(key)} onChange={(event) => setChosen(event.target.checked ? [...chosen, key] : chosen.filter((other) => other !== key))} />{key}</label>)}
        </fieldset>
      )}
      <p className="text-xs text-muted-foreground">They never see your own chats with the bot, and they cannot approve a step.</p>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex justify-end gap-2"><button type="button" className={BUTTON} onClick={onClose}>Cancel</button><button type="submit" className={PRIMARY}>Make an invitation</button></div>
    </form>
  );
}

const PEER_FLAGS = [['send', 'This bot may ask it'], ['receive', 'It may ask this bot'], ['files', 'Files may go along']] as const;

function PeerForm({ botId, peer, isComputer, onRun, onClose }: { botId: string; peer: ManagedBotPeer; isComputer: boolean; onRun: Run; onClose: () => void }) {
  const [form, setForm] = useState(peer);
  const [maxUsd, setMaxUsd] = useState(peer.maxUsd === null ? '' : String(peer.maxUsd));
  const [error, setError] = useState<string | null>(null);
  async function save(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const answer = await onRun(() => savePeer(botId, { ...form, maxUsd: maxUsd.trim() === '' ? null : Number(maxUsd) }), 'Saved. It counts from the next request.');
    if (answer.ok) onClose();
    else setError(answer.failure.error);
  }
  const flags = isComputer ? PEER_FLAGS.filter(([key]) => key === 'files') : PEER_FLAGS;
  return (
    <form aria-label={`Connection with ${plain(peer.label)}`} className="basis-full space-y-2 text-sm text-foreground" onSubmit={(event) => void save(event)} onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
      {flags.map(([key, label], index) => <label key={key} className={`flex items-center gap-2 ${touchable}`}><input type="checkbox" autoFocus={index === 0} checked={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.checked })} />{label}</label>)}
      <label className="block">At most for one request, in USD
        <input type="number" min={0.01} step="any" placeholder="No limit" className={`${formStyles.input} ${touchable} mt-1`} value={maxUsd} onChange={(event) => setMaxUsd(event.target.value)} />
      </label>
      <p className="text-xs text-muted-foreground">The amount is for everything this bot does for the request. What another bot does that it asks costs extra, each time at most what is left then.</p>
      <p className="text-xs text-muted-foreground">{isComputer ? 'For posts in rooms that are kept on that computer.' : 'Both bots have to be connected, each on its own page. A request goes as far as both allow.'}</p>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex gap-2"><button type="submit" className={PRIMARY}>Save</button><button type="button" className={BUTTON} onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const peerText = ({ send, receive, files, maxUsd }: ManagedBotPeer, isComputer: boolean, cost: (usd: number) => string): string => [
  ...(isComputer ? [] : [send && receive ? 'both may ask' : send ? 'this bot may ask it' : receive ? 'it may ask this bot' : 'not connected']), files ? 'with files' : 'no files', ...(maxUsd === null ? [] : [`at most ${cost(maxUsd)} for one request`]),
].join(' · ');

export function PeopleManagedBotRooms({ botId }: { botId: string }) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { formatCost } = useMoneyFormat();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const live = { retry: false, networkMode: 'always' } as const;
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, ...live });
  const people = useQuery({ queryKey: [...peopleKey(botId), 'members'], queryFn: () => loadPeople(botId), refetchInterval: 15_000, ...live });
  const peers = useQuery({ queryKey: [...peopleKey(botId), 'peers'], queryFn: () => loadPeers(botId), ...live });
  const authority = useManagedBotAuthority();
  const candidates = useRoomCandidates();
  const [open, setOpen] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { headingRef.current?.focus(); }, []);

  const bot = directory.data?.bots.find((one) => one.kind === 'managed' && one.id === botId);
  const botName = plain(bot?.name ?? 'This bot');
  const projects = bot?.kind === 'managed' ? bot.projects : [];
  const run: Run = async (change, done) => {
    setNotice('');
    setError(null);
    const answer = await change();
    await queryClient.invalidateQueries({ queryKey: peopleKey(botId) });
    if (answer.ok) setNotice(done);
    return answer;
  };
  const act = async <T,>(change: () => Promise<ManagedBotAnswer<T>>, done: string): Promise<void> => {
    const answer = await run(change, done);
    if (!answer.ok) setError(answer.failure.error);
    headingRef.current?.focus({ preventScroll: true });
  };
  const close = () => { setOpen(null); headingRef.current?.focus({ preventScroll: true }); };
  async function takeOut(person: ManagedBotMember) {
    const name = plain(person.label);
    if (await confirm({ title: `Take ${name} out?`, message: `${name} cannot read or ask ${botName} any more, and their open work stops. To come back they need a new invitation.`, confirmLabel: 'Take out', variant: 'destructive' })) await act(() => changePerson(person, { action: 'revoke' }), `${name} is out.`);
  }

  const isIn = new Set((people.data?.members ?? []).flatMap(({ principal }) => (principal ? [keyOf(principal)] : [])));
  // A teammate is known here once they tried to ask a bot. Linked computers come from the list, with their own name.
  const teammates = (authority.data?.receipts ?? []).map(({ principal }) => principal).filter(({ kind }) => kind === 'member');
  const known = new Map<string, ManagedBotPrincipal>();
  for (const principal of [...teammates, ...candidates.data?.people ?? []]) if (!isIn.has(keyOf(principal))) known.set(keyOf(principal), principal);

  const saved = new Map((peers.data ?? []).map((peer) => [peer.peer, peer]));
  const blank = (peer: string, label: string): ManagedBotPeer => saved.get(peer) ?? { peer, label, send: false, receive: false, files: false, projects: null, skills: null, maxUsd: null, revision: 0 };
  const own = candidates.data?.bots.find(({ ref }) => ref.endsWith(`/${botId}`));
  const others = (candidates.data?.bots ?? []).filter(({ ref }) => ref !== own?.ref).map(({ ref, name, computer }) => blank(ref, `${name} on ${computer}`));
  const computers = [...(own ? [blank(own.ref.split('/')[0]!, `Rooms on ${own.computer}`)] : []), ...(candidates.data?.people ?? []).filter(({ kind }) => kind === 'machine').map(({ id, label }) => blank(id, `Rooms on ${label}`))];
  // A bot that is not shared any more keeps its row, so that the operator can end the connection.
  const gone = [...saved.values()].filter(({ peer }) => ![...others, ...computers].some((one) => one.peer === peer));
  const problem = people.error ?? peers.error ?? candidates.error;
  const peerRows = (list: readonly ManagedBotPeer[], isComputer: boolean) => list.map((peer) => (
    <Row key={peer.peer} title={plain(peer.label)} detail={peerText(peer, isComputer, formatCost)}>
      {open === peer.peer
        ? <PeerForm botId={botId} peer={peer} isComputer={isComputer} onRun={run} onClose={close} />
        : <button type="button" className={BUTTON} aria-label={`Change the connection with ${plain(peer.label)}`} onClick={() => setOpen(peer.peer)}>Change</button>}
    </Row>
  ));
  return (
    <div data-testid="bot-people" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={() => goToBots({})}>Back to Bots</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 break-words text-xl font-medium text-foreground">{botName}: people and other bots</h1>
      <p role="status" className="mt-2 text-sm text-foreground empty:hidden">{notice}</p>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      {problem && (
        <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">
          Could not load all of this page. {problem.message}
          <button type="button" className={BUTTON} onClick={() => { for (const query of [people, peers, candidates]) void query.refetch(); }}>Try again</button>
        </p>
      )}
      <section aria-labelledby="bot-people-heading" className="mt-6">
        <h2 id="bot-people-heading" className="text-base font-medium text-foreground">Shared with</h2>
        <p className="mt-1 text-sm text-muted-foreground">Who may ask this bot by an invitation. You approve its steps, and nobody else does.</p>
        {people.isPending && <p className="mt-2 text-sm text-muted-foreground">Loading the people…</p>}
        {people.data && (
          <ul aria-label="Shared with" className="mt-2 divide-y divide-border rounded-lg border border-border">
            {people.data.members.map((person) => {
              const name = plain(person.label);
              return (
                <Row key={person.id} title={name} detail={person.role === 'owner' ? 'Runs the bot' : `${person.role === 'member' ? 'Member' : 'Viewer'}${person.status === 'paused' ? ' · paused, so they have no access now' : ''}`}>
                  {person.role !== 'owner' && (
                    <>
                      {person.status === 'active' && <button type="button" className={BUTTON} aria-label={`Make a ${person.role === 'member' ? 'viewer' : 'member'}: ${name}`} onClick={() => void act(() => changePerson(person, { action: 'role', role: person.role === 'member' ? 'viewer' : 'member' }), `${name} is a ${person.role === 'member' ? 'viewer' : 'member'} now.`)}>{person.role === 'member' ? 'Make a viewer' : 'Make a member'}</button>}
                      {person.status === 'paused'
                        ? <button type="button" className={BUTTON} aria-label={`Let them go on: ${name}`} onClick={() => void act(() => changePerson(person, { action: 'resume' }), `${name} can go on.`)}>Let them go on</button>
                        : <button type="button" className={BUTTON} aria-label={`Pause ${name}`} onClick={() => void act(() => changePerson(person, { action: 'pause' }), `${name} has no access until you let them go on.`)}>Pause</button>}
                      <button type="button" className={BUTTON} aria-label={`Take out ${name}`} onClick={() => void takeOut(person)}>Take out</button>
                    </>
                  )}
                </Row>
              );
            })}
            {people.data.invites.map((invite) => (
              <Row key={invite.id} title={`Invited: ${plain(invite.principal.label)}`} detail={`As a ${invite.role}, until ${when(invite.expiresAt)}`}>
                <button type="button" className={BUTTON} aria-label={`Take back the invitation of ${plain(invite.principal.label)}`} onClick={() => void act(() => withdrawInvite(invite), 'The invitation does not work any more.')}>Take back</button>
              </Row>
            ))}
          </ul>
        )}
        {open === 'invite'
          ? <InviteForm botId={botId} botName={botName} projects={projects} people={[...known.values()]} onRun={run} onClose={close} />
          : <button type="button" className={`${BUTTON} mt-3`} onClick={() => setOpen('invite')}>Share with somebody</button>}
      </section>
      <section aria-labelledby="bot-peers-heading" className="mt-8">
        <h2 id="bot-peers-heading" className="text-base font-medium text-foreground">Other bots</h2>
        <p className="mt-1 text-sm text-muted-foreground">Which bots it may ask by itself, and which may ask it. In a room, people ask it without this.</p>
        {others.length + gone.length === 0 && !candidates.isPending && <p className="mt-2 text-sm text-muted-foreground">There is no other bot here, and no linked computer shares one.</p>}
        {others.length + gone.length > 0 && <ul aria-label="Other bots" className="mt-2 divide-y divide-border rounded-lg border border-border">{peerRows([...others, ...gone], false)}</ul>}
        {computers.length > 0 && (
          <>
            <h3 className="mt-4 text-sm font-medium text-foreground">Files and limits for rooms</h3>
            <ul aria-label="Files and limits for rooms" className="mt-2 divide-y divide-border rounded-lg border border-border">{peerRows(computers, true)}</ul>
          </>
        )}
      </section>
    </div>
  );
}
