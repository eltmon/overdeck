/**
 * PAN-8194 WI-4: the accounts that managed bots answer in, at `/bots?view=accounts`. See docs/managed-bots/routes.md.
 *
 * - For each connection: what somebody writes to reach the bot, who can, which bot does the work and which account posts the answer.
 * - The last answers, with what became of each and the chat it comes from. Their words are only in the chat.
 * - Give to another bot: new messages go there. Earlier chats stay with the earlier bot, and the other one does not read them.
 * - Disconnect: nothing that waits is sent any more, and a connection that is made again begins anew.
 *
 * Names come from the connected services and are shown as text (`plain`).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_ROUTE_DIRECT, isManagedBotChatRoute, type ManagedBotEntry, type ManagedBotRouteDeliveryView, type ManagedBotRoutesOverview, type ManagedBotRouteView } from '@overdeck/contracts';

import { useConfirm } from '../DialogProvider';
import { SettingsPath } from '../settings-path/SettingsPath';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { Fact, Field, sentence } from './automation-form';
import { touchable } from './chats-thread';
import { goToBots, useBotsAddress } from './managedBotChatsApi';
import { changeManagedBotRoute, MANAGED_BOT_ROUTES_QUERY_KEY, useManagedBotRouteDeliveries, useManagedBotRoutes } from './managedBotRoutesApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY, type ManagedBotAnswer } from './managedBotsApi';
import { RouteForm } from './routes-form';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const BADGE = 'inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 text-xs font-medium badge-bg-warning badge-border-warning text-warning-foreground';
const HINT = 'text-xs text-muted-foreground';

const WHAT_WORDS: Record<ManagedBotRouteDeliveryView['what'], string> = { answer: 'Answer', file: 'File', notes: 'Notes on the change', line: 'Short note' };
const STATE_WORDS: Record<ManagedBotRouteDeliveryView['state'], string> = {
  waiting: 'Waits to be sent', delivered: 'Delivered', unknown: 'Nobody knows whether it arrived', failed: 'Could not be sent', blocked: 'Not sent', held: 'Waits for you in To approve',
};

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const accountOf = ({ connection, provider }: ManagedBotRouteView): string => plain(connection?.label ?? { slack: 'Slack', 'google-chat': 'Google Chat', github: 'GitHub', linear: 'Linear' }[provider]);

function takesText({ provider, places, anywhere }: ManagedBotRouteView): string {
  const names = places.map(({ id, label }) => (id === MANAGED_BOT_ROUTE_DIRECT ? 'direct messages' : plain(label))).join(', ');
  if (!isManagedBotChatRoute(provider)) return `Messages with its name, in ${names}`;
  const named = anywhere ? `messages with its name everywhere${names === '' ? '' : ' else'}` : 'nothing else';
  return names === '' ? `M${named.slice(1)}` : `Messages without a bot name in ${names}, and ${named}`;
}

/** Sends a change, unless another one is still on its way. True when it was made. */
type Run = (change: () => Promise<ManagedBotAnswer<unknown>>, done: string) => Promise<boolean>;

function Deliveries({ route }: { route: ManagedBotRouteView }) {
  const { data, isError, error } = useManagedBotRouteDeliveries(route.id);
  if (!data) return isError ? <p role="alert" className="text-sm text-destructive">Could not load the answers. {error.message}</p> : <p className="text-sm text-muted-foreground">Loading…</p>;
  if (data.deliveries.length === 0) return <p className="text-sm text-muted-foreground">It has not answered here yet.</p>;
  return (
    <ul aria-label={`Answers of ${plain(route.botName)}`} className="divide-y divide-border rounded-lg border border-border">
      {data.deliveries.map(({ id, what, state, reason, asker, place, at, nextAt, chat }) => (
        <li key={id} data-testid="bot-route-delivery" data-state={state} className="px-3 py-2 text-sm text-foreground">
          <p><span className="font-medium">{STATE_WORDS[state]}</span> <time dateTime={at} className={HINT}>{when(at)}</time></p>
          <p className={`break-words ${HINT}`}>{WHAT_WORDS[what]} for {plain(asker)} · {plain(place)}</p>
          {state !== 'delivered' && reason && <p className="break-words">{reason}{nextAt && ` Overdeck looks again at ${when(nextAt)}.`}</p>}
          {chat && <button type="button" className={`${BUTTON} mt-2`} aria-label={`Open the chat of ${plain(asker)}, ${when(at)}`} onClick={() => goToBots({ bot: route.botId, chat })}>Open the chat</button>}
        </li>
      ))}
    </ul>
  );
}

function SwitchForm({ route, bots, onRun, onClose }: { route: ManagedBotRouteView; bots: readonly ManagedBotEntry[] | null; onRun: Run; onClose: () => void }) {
  const others = (bots ?? []).filter(({ id, status }) => id !== route.botId && status !== 'archived');
  const [chosen, setChosen] = useState('');
  const selectRef = useRef<HTMLSelectElement>(null);
  // The bots can come after this form.
  const next = others.find(({ id }) => id === chosen) ?? others[0];
  const isReady = next !== undefined;
  useEffect(() => { if (isReady) selectRef.current?.focus(); }, [isReady]);

  if (bots === null) return <p className="mt-3 text-sm text-muted-foreground">Loading the bots…</p>;
  if (!next) return <p className="mt-3 text-sm text-muted-foreground">There is no other bot. Make one on the Bots page first.</p>;
  const done = `${plain(next.name)} gets new messages from ${accountOf(route)}. The chats of ${plain(route.botName)} stay with ${plain(route.botName)}.`;
  const give = async () => { if (await onRun(() => changeManagedBotRoute(route.id, { action: 'switch', version: route.version, botId: next.id }), done)) onClose(); };
  return (
    <form aria-label={`Another bot for ${accountOf(route)}`} className={`${formStyles.form} mt-3 max-w-xl`} onSubmit={(event) => { event.preventDefault(); void give(); }}>
      <Field label="Bot for new messages" hint={`It gets the same places and people. Earlier chats stay with the earlier bot, and the other one does not read them. What the earlier one works on for these people stops.${route.identity === null ? '' : ' The Slack app of the earlier bot does not go along.'}`}>
        <select ref={selectRef} className={`${formStyles.select} ${touchable}`} value={next.id} onChange={(event) => setChosen(event.target.value)}>
          {others.map(({ id, name, handle }) => <option key={id} value={id}>{plain(name)} (@{handle})</option>)}
        </select>
      </Field>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY}>Give it over</button>
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

function RouteRow({ route, bots, isUnread, onRun }: { route: ManagedBotRouteView; bots: readonly ManagedBotEntry[] | null; isUnread: boolean; onRun: Run }) {
  const confirm = useConfirm();
  const moreId = useId();
  const [isOpen, setIsOpen] = useState(false);
  const [isSwitching, setIsSwitching] = useState(false);
  const { id, version, botHandle, botStatus, hostLabel, projectKey, connection, requesters, example } = route;
  const bot = plain(route.botName);
  const account = accountOf(route);
  const title = `${bot} in ${account}`;
  const problem = botStatus !== 'active' ? `The bot is ${botStatus}` : connection === null && !isUnread ? 'Not connected' : null;
  const button = (label: string, name: string, act: () => void) => <button type="button" className={BUTTON} aria-label={name} onClick={act}>{label}</button>;

  async function disconnect() {
    const yes = await confirm({
      title: `Disconnect ${title}?`, message: `What ${bot} has not sent there yet is not sent any more, and its work for these people stops. Its chats stay here. Connecting it again sends nothing of today.`,
      confirmLabel: 'Disconnect', cancelLabel: 'Keep it', variant: 'destructive',
    });
    if (yes) await onRun(() => changeManagedBotRoute(id, { action: 'disconnect', version }), `${bot} gets nothing from ${account} any more.`);
  }

  return (
    <li data-testid="bot-route" data-provider={route.provider} className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 break-words text-sm font-medium text-foreground">{title}</h2>
        {problem && <span className={BADGE}>{problem}</span>}
      </div>
      {connection === null && !isUnread && <p className="mt-1 text-sm text-foreground">Nobody gets an answer from there until the account is connected again in <SettingsPath to="anywhere-integrations" />.</p>}
      <dl data-testid="bot-route-facts" className="mt-2 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <Fact name="Name there"><code className="font-mono text-xs">{isManagedBotChatRoute(route.provider) ? `@${botHandle}` : `bot:${botHandle}`}</code></Fact>
        <Fact name="Write"><code className="font-mono text-xs">{plain(example)}</code></Fact>
        <Fact name="Takes">{takesText(route)}</Fact>
        <Fact name="Can ask">{requesters.length === 0 ? 'Nobody yet' : requesters.map(({ label }) => plain(label)).join(', ')}</Fact>
        <Fact name="Works">{bot} on {plain(hostLabel)}{projectKey === null ? ', without a project' : `, in the project ${projectKey}`}</Fact>
        {connection && <Fact name="Answers as">{plain(connection.postsAs)}, in the same thread</Fact>}
        <Fact name="Approves">Only you, in Overdeck. Nobody can approve there.</Fact>
      </dl>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={BUTTON} aria-expanded={isOpen} aria-controls={moreId} aria-label={`Answers of ${title}`} onClick={() => setIsOpen(!isOpen)}>{isOpen ? 'Hide answers' : 'Show answers'}</button>
        {button('Edit', `Edit ${title}`, () => goToBots({ view: 'accounts', route: id }))}
        {button('Give to another bot', `Give ${account} to another bot than ${bot}`, () => setIsSwitching(!isSwitching))}
        {button('Disconnect', `Disconnect ${title}`, () => void disconnect())}
      </div>
      {isSwitching && <SwitchForm route={route} bots={bots} onRun={onRun} onClose={() => setIsSwitching(false)} />}
      {isOpen && <div id={moreId} className="mt-3"><Deliveries route={route} /></div>}
    </li>
  );
}

const NO_ACCOUNT = <p className="mt-4 text-sm text-muted-foreground">No account is connected to this Overdeck yet. Connect Slack, Google Chat or Linear in <SettingsPath to="anywhere-integrations" />, and GitHub with <SettingsPath to="tracker-keys" />.</p>;

function RoutePage({ routeId, overview, problem, bots, onSaved }: { routeId: string; overview: ManagedBotRoutesOverview | undefined; problem: Error | null; bots: readonly ManagedBotEntry[] | null; onSaved: (route: ManagedBotRouteView) => void }) {
  const close = () => goToBots({ view: 'accounts' });
  const isNew = routeId === 'new';
  const route = overview?.routes.find(({ id }) => id === routeId) ?? null;
  return (
    <main data-testid="bot-route-form" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={close}>Back to Connected accounts</button>
      <h1 className="mt-4 break-words text-xl font-medium text-foreground">{route ? `${plain(route.botName)} in ${accountOf(route)}` : 'Connect a bot to an account'}</h1>
      <p className="mt-1 text-sm text-muted-foreground">People write to Overdeck there as before. What is for this bot goes to it.</p>
      {overview === undefined || bots === null
        ? problem ? <p role="alert" className="mt-4 text-sm text-destructive">Could not load the connected accounts. {problem.message}</p> : <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
        : !isNew && route === null ? <p role="alert" className="mt-4 text-sm text-destructive">This bot is not connected there any more.</p>
          : isNew && overview.connections.length === 0 ? NO_ACCOUNT
            : <RouteForm route={route} bots={bots} connections={overview.connections} onSaved={onSaved} onClose={close} />}
    </main>
  );
}

export function ConnectionsManagedBotRoutes() {
  const queryClient = useQueryClient();
  const { route: address } = useBotsAddress();
  const overview = useManagedBotRoutes();
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, refetchInterval: 5000, retry: false, networkMode: 'always' });
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const isBusy = useRef(false);
  const bots = directory.data ? directory.data.bots.filter((bot): bot is ManagedBotEntry => bot.kind === 'managed') : directory.isError ? [] : null;

  // The button that led here, or the form, is gone with its page.
  useEffect(() => { if (address === null) headingRef.current?.focus(); }, [address]);

  const onRun: Run = async (change, done) => {
    if (isBusy.current) return false;
    isBusy.current = true;
    setError(null);
    setNotice('');
    const answer = await change();
    // Also after a refusal: often somebody changed the connection meanwhile.
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_ROUTES_QUERY_KEY });
    isBusy.current = false;
    if (answer.ok) setNotice(done);
    else setError(sentence(answer.failure.error));
    // The button that held the keyboard is often gone now.
    requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) headingRef.current?.focus();
    });
    return answer.ok;
  };

  function saved(route: ManagedBotRouteView) {
    void queryClient.invalidateQueries({ queryKey: MANAGED_BOT_ROUTES_QUERY_KEY });
    setError(null);
    setNotice(`${plain(route.botName)} gets messages from ${accountOf(route)}.`);
    goToBots({ view: 'accounts' }, { replace: true });
  }

  if (address !== null) return <RoutePage key={address} routeId={address} overview={overview.data} problem={overview.error} bots={bots} onSaved={saved} />;

  const { data } = overview;
  const isUnread = data?.connectionsUnread === true;
  return (
    <main data-testid="bot-routes" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={() => goToBots({})}>Back to Bots</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 text-xl font-medium text-foreground">Connected accounts</h1>
      <p className="mt-1 text-sm text-muted-foreground">Which bot gets the messages of your Slack, Google Chat, GitHub and Linear. Only people you choose can ask it.</p>
      {/* The row that was changed can be far down the page, so this stays at the edge of the screen. */}
      <div className="sticky top-0 z-10 bg-background">
        <p role="status" className="py-2 text-sm text-foreground empty:hidden">{notice}</p>
        {error && <p role="alert" className="py-2 text-sm text-destructive">{error}</p>}
        {overview.isError && (
          <p role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm text-destructive">
            {data ? 'This page may be old.' : 'Could not load the connected accounts.'} {overview.error.message}
            <button type="button" className={BUTTON} onClick={() => void overview.refetch()}>Try again</button>
          </p>
        )}
        {isUnread && <p role="alert" className="py-2 text-sm text-foreground">Overdeck could not read all connected accounts. What is set up here still works once they are reached.</p>}
      </div>
      {overview.isPending && <p className="mt-4 text-sm text-muted-foreground">Loading the connected accounts…</p>}
      {data && data.connections.length > 0 && <button type="button" className={`${PRIMARY} mt-3`} onClick={() => goToBots({ view: 'accounts', route: 'new' })}>Connect a bot</button>}
      {data && !isUnread && data.connections.length === 0 && NO_ACCOUNT}
      {data && data.connections.length > 0 && data.routes.length === 0 && <p className="mt-4 text-sm text-muted-foreground">No bot is connected yet. What people write to Overdeck there goes on as before.</p>}
      {data && data.routes.length > 0 && (
        <ul aria-label="Connected bots" className="mt-4 divide-y divide-border rounded-lg border border-border">
          {data.routes.map((route) => <RouteRow key={route.id} route={route} bots={bots} isUnread={isUnread} onRun={onRun} />)}
        </ul>
      )}
    </main>
  );
}

/** On the Bots page: how many there are, and the way to them. Only the operator may see them. */
export function ManagedBotRoutesEntry() {
  const { data, error } = useManagedBotRoutes();
  if (!data && error) return null;
  return (
    <section aria-labelledby="bot-routes-heading" className="mt-6">
      <h2 id="bot-routes-heading" className="text-base font-medium text-foreground">Connected accounts</h2>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 flex-1 basis-64 text-sm text-muted-foreground">
          Let people ask your bots from Slack, Google Chat, GitHub and Linear.{data ? ` ${data.routes.length === 0 ? 'None is' : data.routes.length === 1 ? 'One is' : `${data.routes.length} are`} connected.` : ''}
        </p>
        <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'accounts' })}>Show accounts</button>
      </div>
    </section>
  );
}
