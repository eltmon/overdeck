/**
 * Bots that outside callers may ask over A2A (PAN-8206), below the tags on `/agents?view=capabilities`: what is
 * published and how far it reaches, who has a credential and used it when, and the ways to take each away.
 *
 * Only the operator gets it from the server, and the server decides every change again. A new credential is in the
 * state of the open panel and nowhere else: not in the address, a query that is kept, a toast or a log. When the panel
 * closes it is gone, and only a new one helps.
 *
 * The mockup is docs/design/pan-8206-serving-mockup.html.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { ServeCandidate, ServedAgent, ServedCaller, ServedReach, ServingView } from '@overdeck/contracts';

import { useNow } from '../../../hooks/useNow';
import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { useConfirm } from '../../DialogProvider';
import { AppLink } from '../../analytics/AppLink';
import Button from '../../primitives/Button';
import { SettingsPath } from '../../settings-path/SettingsPath';
import { call, change, POLITE, TagsError } from './tags-data';

const SERVING = '/serving';
export const SERVED_HREF = '/agents?view=capabilities#served-agents';
const TALL = 'max-sm:min-h-11';
const FIELD = 'min-h-8 w-full rounded-[var(--radius-sm)] border border-border bg-card px-2 text-[13px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11';
const LABEL = 'grid min-w-0 gap-0.5 text-muted-foreground';
const CHECK = 'flex min-h-7 items-center gap-2 text-foreground max-sm:min-h-11';
const REACH: Record<ServedReach, { choice: string; short: string }> = {
  loopback: { choice: 'Programs on this computer', short: 'this computer only' },
  private: { choice: 'Also the local network', short: 'local network' },
  public: { choice: 'Also the internet', short: 'internet' },
};

/** The answer to a change is the whole view, sometimes with a credential, which must not get into the query. */
type Changed = ServingView & { token?: string };

function useServingChange<T>(run: (input: T) => Promise<Changed>, onDone: (view: ServingView, input: T, token: string | undefined) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    networkMode: 'always',
    // The credential would stay in the memory of the mutations otherwise.
    gcTime: 0,
    mutationFn: async (input: T) => {
      const { served, candidates, projects, publicOrigins, token } = await run(input);
      const view: ServingView = { served, candidates, projects, publicOrigins };
      await queryClient.cancelQueries({ queryKey: [SERVING] });
      queryClient.setQueryData([SERVING], view);
      onDone(view, input, token);
    },
    // Somebody may have changed it in another window.
    onError: () => void queryClient.invalidateQueries({ queryKey: [SERVING] }),
  });
}

function Copy({ text, label, variant }: { text: string; label: string; variant?: 'ghost' }) {
  const [said, setSaid] = useState<string | null>(null);
  const copy = async () => {
    // Without a safe address (http in the local network) the browser has no clipboard.
    const copied = await Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => true, () => false);
    setSaid(copied ? 'Copied' : 'Select the text to copy it');
  };
  return <Button variant={variant} className={TALL} onClick={() => void copy()}><span aria-live="polite">{said ?? label}</span></Button>;
}

function NewCredential({ label, token, endpoint, onClose }: { label: string; token: string; endpoint: string; onClose: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <div role="group" aria-label={`The credential of ${label}`} className="grid gap-2 rounded-[var(--radius-sm)] border border-border bg-card p-3">
      <p>The credential of {label}. You see it only now, because Overdeck keeps no copy.</p>
      <input ref={field} readOnly aria-label="Credential" value={token} autoComplete="off" spellCheck={false} onFocus={(event) => event.target.select()} className={`${FIELD} font-mono-ui`} />
      <p className="text-muted-foreground [overflow-wrap:anywhere]">The caller sends it to {endpoint}. Give both to the person who runs the caller, over a private channel. Do not paste the credential into a chat with an agent.</p>
      <div className="flex flex-wrap gap-2">
        <Copy text={token} label="Copy credential" />
        <Button variant="ghost" className={TALL} onClick={onClose}>Done</Button>
      </div>
    </div>
  );
}

function AddCaller({ served, projects, onClose, onCreated }: { served: ServedAgent; projects: readonly string[]; onClose: () => void; onCreated: (label: string, token: string) => void }) {
  const [label, setLabel] = useState('');
  const [project, setProject] = useState('');
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const add = useServingChange(
    (input: { label: string; project: string | null }) => change<Changed>('POST', `${SERVING}/${served.id}/callers`, input),
    (_view, input, token) => onCreated(input.label, token ?? ''),
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    add.mutate({ label: label.trim(), project: project || null });
  };
  return (
    <form onSubmit={submit} aria-label={`Add a caller of ${served.name}`} className="grid max-w-[460px] gap-2">
      <label className={LABEL}>
        Who is it
        <input ref={first} required maxLength={80} value={label} onChange={(event) => setLabel(event.target.value)} placeholder="Build server" autoComplete="off" className={FIELD} />
      </label>
      <label className={LABEL}>
        Project the bot may read for it
        <select value={project} onChange={(event) => setProject(event.target.value)} className={FIELD}>
          <option value="">None</option>
          {projects.map((key) => <option key={key} value={key}>{key}</option>)}
        </select>
      </label>
      <p className="text-muted-foreground">
        {project === '' ? 'The caller can get the bot to repeat its instructions and its skills.' : `The caller can get the bot to read out every file of ${project}, the facts you saved about it, and the instructions and skills of the bot.`} The bot uses none of its connected tools for it, and the caller cannot have anything changed, started or approved.
      </p>
      {add.isError && <p role="alert" className="text-destructive-foreground">{add.error.message}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className={TALL} disabled={add.isPending || label.trim() === ''}>Create credential</Button>
        <Button variant="ghost" className={TALL} onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}

function CallerRow({ caller, busy, onRevoke }: { caller: ServedCaller; busy: boolean; onRevoke: () => void }) {
  const now = useNow(30_000);
  return (
    <li className="flex items-center gap-3 border-t border-border py-2">
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {caller.label}
        <p className="text-muted-foreground">
          {caller.project === null ? 'No project' : `The bot may read ${caller.project} for it`} · {caller.lastUsedAt === null ? 'never used' : `last access ${formatRelativeTime(caller.lastUsedAt, now)}`}
          {caller.conversation !== null && <> · <AppLink href={`/conv/${encodeURIComponent(caller.conversation)}`} aria-label={`Read the last conversation of ${caller.label}`} className="text-primary underline-offset-2 hover:underline">Read its last conversation</AppLink></>}
        </p>
      </div>
      <Button variant="ghost" className={TALL} aria-label={`Revoke ${caller.label}`} disabled={busy} onClick={onRevoke}>Revoke</Button>
    </li>
  );
}

function ServedRow({ served, projects, onSaid }: { served: ServedAgent; projects: readonly string[]; onSaid: (text: string) => void }) {
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);
  const [issued, setIssued] = useState<{ label: string; token: string } | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [returned, setReturned] = useState(0);
  useEffect(() => { if (returned > 0) addButton.current?.focus(); }, [returned]);
  const revoke = useServingChange(({ id }: ServedCaller) => change<Changed>('DELETE', `${SERVING}/callers/${id}`), (_view, { label }) => onSaid(`${label} has no access to ${served.name} any more.`));
  const unpublish = useServingChange((id: string) => change<Changed>('DELETE', `${SERVING}/${id}`), () => onSaid(`${served.name} is not published any more.`));
  const askToRevoke = async (caller: ServedCaller) => {
    if (await confirm({
      title: `Revoke ${caller.label}?`, message: `Its credential stops working now, its open work stops, and it cannot read earlier answers any more. The other callers of ${served.name} keep their access.`,
      confirmLabel: 'Revoke', cancelLabel: 'Keep it', variant: 'destructive',
    })) revoke.mutate(caller);
  };
  const askToUnpublish = async () => {
    if (await confirm({
      title: `Unpublish ${served.name}?`, message: 'The address, all its credentials and the work behind them end now. When you publish the bot again, it gets a new address and needs new credentials.',
      confirmLabel: 'Unpublish', cancelLabel: 'Keep it', variant: 'destructive',
    })) unpublish.mutate(served.id);
  };
  const back = () => {
    setAdding(false);
    setIssued(null);
    setReturned((count) => count + 1);
  };
  const busy = revoke.isPending || unpublish.isPending;
  const failed = revoke.error ?? unpublish.error;
  return (
    <li data-component="served-agent" className="grid gap-1.5 border-t border-border py-3">
      <h3 className="text-[13px] font-medium [overflow-wrap:anywhere]">{served.name} <span className="font-normal text-muted-foreground">{served.botName === served.name ? '' : `${served.botName} · `}{REACH[served.reach].short}</span></h3>
      {served.unavailable !== null && <p className="text-warning-foreground">Unavailable. {served.unavailable}</p>}
      <p className="[overflow-wrap:anywhere]">{served.description} <span className="text-muted-foreground">{served.skills.join(', ') || 'No tags on its card'}</span></p>
      <div className="flex flex-wrap items-center gap-2"><span className="min-w-0 font-mono-ui [overflow-wrap:anywhere]">{served.endpoint}</span><Copy text={served.endpoint} label="Copy address" variant="ghost" /></div>
      {served.callers.length === 0 ? <p className="text-muted-foreground">Nobody may ask it yet.</p> : (
        <ul aria-label={`Callers of ${served.name}`}>
          {served.callers.map((caller) => <CallerRow key={caller.id} caller={caller} busy={busy} onRevoke={() => void askToRevoke(caller)} />)}
        </ul>
      )}
      {issued ? <NewCredential {...issued} endpoint={served.endpoint} onClose={back} />
        : adding ? <AddCaller served={served} projects={projects} onClose={back} onCreated={(label, token) => setIssued({ label, token })} />
          : (
            <div className="flex flex-wrap gap-2">
              <Button ref={addButton} variant="ghost" className={TALL} disabled={busy} onClick={() => setAdding(true)}>Add a caller</Button>
              <Button variant="ghost" className={TALL} disabled={busy} onClick={() => void askToUnpublish()}>Unpublish</Button>
            </div>
          )}
      {failed && <p role="alert" className="text-destructive-foreground">{failed.message}</p>}
    </li>
  );
}

function PublishBot({ candidates, publicOrigins, onClose, onPublished }: { candidates: readonly ServeCandidate[]; publicOrigins: readonly string[]; onClose: () => void; onPublished: (name: string) => void }) {
  const [target, setTarget] = useState(candidates[0]!.botId);
  const [description, setDescription] = useState('');
  const [skills, setSkills] = useState<readonly string[]>([]);
  const [reach, setReach] = useState<ServedReach>('loopback');
  const [origin, setOrigin] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const first = useRef<HTMLSelectElement>(null);
  useEffect(() => first.current?.focus(), []);
  const bot = candidates.find(({ botId }) => botId === target);
  const publish = useServingChange((body: Record<string, unknown>) => change<Changed>('POST', SERVING, body), () => onPublished(bot?.name ?? 'The bot'));
  const address = reach === 'public' ? publicOrigins.find((open) => open === origin) ?? publicOrigins[0] : origin.trim();
  const ready = bot !== undefined && description.trim() !== '' && (reach === 'loopback' || Boolean(address)) && (reach !== 'public' || confirmed);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    publish.mutate({ target, description, skills, reach, ...(reach === 'loopback' ? {} : { origin: address }), ...(reach === 'public' ? { confirmPublic: confirmed } : {}) });
  };
  return (
    <form onSubmit={submit} aria-label="Publish a bot" className="grid max-w-[460px] gap-2 border-t border-border pt-3">
      <label className={LABEL}>
        Bot
        <select ref={first} value={target} onChange={(event) => { setTarget(event.target.value); setSkills([]); }} className={FIELD}>
          {candidates.map(({ botId, name }) => <option key={botId} value={botId}>{name}</option>)}
        </select>
      </label>
      <label className={LABEL}>
        Description on its card
        <input required maxLength={500} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Tests phone apps." autoComplete="off" className={FIELD} />
      </label>
      {bot !== undefined && bot.tags.length > 0 && (
        <fieldset>
          <legend className="text-muted-foreground">Tags on its card</legend>
          {bot.tags.map((tag) => (
            <label key={tag} className={CHECK}>
              <input type="checkbox" checked={skills.includes(tag)} onChange={(event) => setSkills(event.target.checked ? [...skills, tag] : skills.filter((other) => other !== tag))} className="h-4 w-4 accent-primary" />
              {tag}
            </label>
          ))}
        </fieldset>
      )}
      <fieldset>
        <legend className="text-muted-foreground">Who can reach it</legend>
        {(Object.keys(REACH) as ServedReach[]).map((choice) => (
          <label key={choice} className={CHECK}>
            <input type="radio" name="reach" checked={reach === choice} onChange={() => { setReach(choice); setConfirmed(false); }} className="h-4 w-4 accent-primary" />
            {REACH[choice].choice}
          </label>
        ))}
      </fieldset>
      {reach === 'private' && (
        <label className={LABEL}>
          Address of this computer in that network
          <input required inputMode="url" value={origin} onChange={(event) => setOrigin(event.target.value)} placeholder="http://192.168.1.20:3011" autoComplete="off" autoCapitalize="none" spellCheck={false} className={FIELD} />
        </label>
      )}
      {reach === 'public' && (publicOrigins.length === 0
        ? <p>This computer has no public address that is switched on. Turn on Public MCP in <SettingsPath to="anywhere" /> first.</p>
        : (
          <>
            <label className={LABEL}>
              Public address
              <select value={address} onChange={(event) => setOrigin(event.target.value)} className={FIELD}>{publicOrigins.map((open) => <option key={open}>{open}</option>)}</select>
            </label>
            <label className={CHECK}>
              <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} className="h-4 w-4 accent-primary" />
              Everybody on the internet may find this bot and read its card
            </label>
          </>
        ))}
      {publish.isError && <p role="alert" className="text-destructive-foreground">{publish.error.message}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className={TALL} disabled={!ready || publish.isPending}>Publish</Button>
        <Button variant="ghost" className={TALL} onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  // Links from a bot's own places come here.
  useEffect(() => {
    if (window.location.hash !== '#served-agents') return;
    heading.current?.scrollIntoView?.();
    heading.current?.focus();
  }, []);
  return (
    <section aria-labelledby="served-agents" className="mt-7 grid max-w-[760px] gap-2 text-[12px]">
      <h2 id="served-agents" ref={heading} tabIndex={-1} className="text-[14px] font-medium outline-none">Served to outside callers</h2>
      <p className="text-muted-foreground">Another agent can ask one of your bots over A2A, with a credential for that bot only. The bot reads and answers. This links no computer, and the caller sees no other bot, chat or setting here.</p>
      {children}
    </section>
  );
}

export function GrantsServe() {
  const serving = useQuery({ ...POLITE, queryKey: [SERVING], queryFn: () => call<ServingView>(SERVING), refetchInterval: 30_000 });
  const [publishing, setPublishing] = useState(false);
  const [said, setSaid] = useState('');
  const say = (text: string) => {
    setSaid(text);
    toast.success(text);
  };
  // For everybody but the operator it is not there.
  if (serving.error instanceof TagsError && (serving.error.status === 401 || serving.error.status === 403)) return null;
  const again = <Button variant="ghost" className={TALL} onClick={() => void serving.refetch()}>Try again</Button>;
  const { data } = serving;
  if (data === undefined) return <Shell>{serving.isFetched ? <p role="alert">The published bots could not be loaded. {again}</p> : <p className="text-muted-foreground">Loading…</p>}</Shell>;
  const { served, candidates, projects, publicOrigins } = data;
  return (
    <Shell>
      <p role="status" className="empty:hidden">{said}</p>
      {serving.isError && <p role="alert">The published bots could not be loaded again. This is how they were before. {again}</p>}
      {served.length === 0 ? <p className="text-muted-foreground">Nothing is published.</p> : (
        <ul aria-label="Published bots">{served.map((agent) => <ServedRow key={agent.id} served={agent} projects={projects[agent.botId] ?? []} onSaid={say} />)}</ul>
      )}
      {publishing && candidates.length > 0
        ? <PublishBot candidates={candidates} publicOrigins={publicOrigins} onClose={() => setPublishing(false)} onPublished={(name) => { setPublishing(false); say(`${name} is published. Nobody may ask it before you add a caller.`); }} />
        : candidates.length > 0 ? <div><Button variant="ghost" className={TALL} onClick={() => setPublishing(true)}>Publish a bot</Button></div>
          : served.length === 0 && <p>Only a managed bot of this computer can be published. Create one on the <AppLink href="/bots" className="text-primary underline-offset-2 hover:underline">Bots page</AppLink>.</p>}
    </Shell>
  );
}

/** In the directory, at a conversation whose bot is published. */
export const ServedNote = () => (
  <p data-component="served-note" className="mt-1 text-[12px] text-foreground">
    Outside callers can ask the bot of this conversation. They cannot read this conversation. <AppLink href={SERVED_HREF} className="text-primary underline-offset-2 hover:underline">Who may ask it</AppLink>
  </p>
);
