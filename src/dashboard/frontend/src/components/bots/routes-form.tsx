/**
 * PAN-8194 WI-4: the form that puts a managed bot behind a connected account, at `/bots?view=accounts&route=new` or `&route=<id>`.
 *
 * It keeps no rule of its own: the server checks every field and who may be named. "Show what would happen" sends no message and
 * saves nothing. An edit sends the version that was opened, so a change that somebody made meanwhile is not lost.
 */
import { useEffect, useRef, useState } from 'react';
import {
  isManagedBotChatRoute,
  MANAGED_BOT_ROUTE_DIRECT,
  type ManagedBotEntry,
  type ManagedBotRouteConnection,
  type ManagedBotRouteInput,
  type ManagedBotRoutePlace,
  type ManagedBotRoutePreview,
  type ManagedBotRouteRequester,
  type ManagedBotRouteView,
} from '@overdeck/contracts';

import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { Boxes, Field, sentence } from './automation-form';
import { touchable } from './chats-thread';
import { isMessenger } from './managedBotMessengersApi';
import { changeManagedBotRoute, connectManagedBotRoute, previewManagedBotRoute, useManagedBotRoutePlaces } from './managedBotRoutesApi';
import type { ManagedBotAnswer } from './managedBotsApi';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const INPUT = `${formStyles.input} ${touchable}`;
const SELECT = `${formStyles.select} ${touchable}`;
const directOf = ({ provider, postsAs }: ManagedBotRouteConnection): ManagedBotRoutePlace => ({ id: MANAGED_BOT_ROUTE_DIRECT, label: `Direct messages with ${isMessenger(provider) ? postsAs : 'Overdeck'}` });
const PLACES_WORD = { slack: 'channels', 'google-chat': 'spaces', telegram: 'groups', discord: 'servers and channels', feishu: 'groups', lark: 'groups', imessage: 'groups' } as const;

export const accountOf = ({ connection, provider }: Pick<ManagedBotRouteView, 'connection' | 'provider'>): string => plain(connection?.label ?? { slack: 'Slack', 'google-chat': 'Google Chat', github: 'GitHub', linear: 'Linear', telegram: 'Telegram', discord: 'Discord', feishu: 'Feishu', lark: 'Lark', imessage: 'Messages' }[provider]);

/** Where a bot takes messages, in words. */
export function takesText({ provider, places, anywhere }: Pick<ManagedBotRouteView, 'provider' | 'places' | 'anywhere'>): string {
  const names = places.map(({ id, label }) => (id === MANAGED_BOT_ROUTE_DIRECT ? 'direct messages' : plain(label))).join(', ');
  if (!isManagedBotChatRoute(provider)) return `Messages with its name, in ${names}`;
  const named = anywhere ? `messages with its name everywhere${names === '' ? '' : ' else'}` : 'nothing else';
  return names === '' ? `M${named.slice(1)}` : `Messages without a bot name in ${names}, and ${named}`;
}

export const keyOf = ({ provider, installationId }: Pick<ManagedBotRouteConnection, 'provider' | 'installationId'>): string => `${provider}/${installationId}`;
const namesIn = (text: string): string[] => [...new Set(text.split(/[\s,]+/).map((name) => name.replace(/^@/, '')).filter(Boolean))];

interface Form {
  readonly bot: string;
  /** `keyOf` the account. */
  readonly account: string;
  readonly places: readonly ManagedBotRoutePlace[];
  /** The repositories or teams of a tracker, as written. */
  readonly placeNames: string;
  readonly anywhere: boolean;
  readonly requesters: readonly ManagedBotRouteRequester[];
  /** The logins of GitHub, as written. */
  readonly logins: string;
  /** Empty for no project. */
  readonly project: string;
  readonly identity: string;
}

/** What an account begins with. The first of its people is who connected it. */
function startOf(connection: ManagedBotRouteConnection | undefined): Pick<Form, 'places' | 'placeNames' | 'anywhere' | 'requesters' | 'logins' | 'identity'> {
  return { places: [], placeNames: '', anywhere: connection !== undefined && isManagedBotChatRoute(connection.provider), requesters: connection?.people?.slice(0, 1) ?? [], logins: '', identity: '' };
}

const formOf = (route: ManagedBotRouteView): Form => ({
  bot: route.botId, account: keyOf(route), places: route.places, placeNames: route.places.map(({ id }) => id).join(', '), anywhere: route.anywhere,
  requesters: route.requesters.map(({ id, label }) => ({ id, label })), logins: route.requesters.map(({ label }) => label).join(', '), project: route.projectKey ?? '', identity: route.identity ?? '',
});

function inputOf({ places, placeNames, anywhere, requesters, logins, project, identity }: Form, { provider, installationId, people }: ManagedBotRouteConnection): Omit<ManagedBotRouteInput, 'operationId'> {
  const isChat = isManagedBotChatRoute(provider);
  const named = namesIn(placeNames).map((name) => (provider === 'linear' ? name.toUpperCase() : name));
  return {
    provider, installationId, anywhere: isChat && anywhere, projectKey: project === '' ? null : project, identity: provider === 'slack' && identity.trim() !== '' ? identity.trim() : null,
    places: isChat ? places : named.map((id) => places.find((place) => place.id === id) ?? { id, label: id }),
    // Somebody who has access already keeps the id that GitHub gave them.
    requesters: people !== null ? requesters : namesIn(logins).map((login) => requesters.find(({ label }) => label.toLowerCase() === login.toLowerCase()) ?? { id: login, label: login }),
  };
}

interface PartProps {
  form: Form;
  set: (change: Partial<Form>) => void;
  connection: ManagedBotRouteConnection;
}

const withAll = <T extends { readonly id: string }>(listed: readonly T[], chosen: readonly T[]): T[] => [...listed, ...chosen.filter(({ id }) => !listed.some((known) => known.id === id))];

function ChatPlaces({ form, set, connection }: PartProps) {
  const listed = useManagedBotRoutePlaces(connection);
  const word = PLACES_WORD[connection.provider as keyof typeof PLACES_WORD];
  const places = withAll([directOf(connection), ...(listed.data?.places ?? []).map(({ place, placeLabel }) => ({ id: place, label: placeLabel }))], form.places);
  return (
    <>
      <div className="max-h-64 overflow-y-auto">
        <Boxes legend="Takes messages that name no bot in" options={places.map(({ id, label }) => [id, plain(label)] as const)} chosen={form.places.map(({ id }) => id)} onChange={(ids) => set({ places: places.filter(({ id }) => ids.includes(id)) })} />
      </div>
      {listed.isPending && <p className={formStyles.hint}>Loading the {word}…</p>}
      {listed.isError && <p role="status" className={formStyles.hint}>Could not load the {word}. {listed.error.message}</p>}
      {isMessenger(connection.provider) && listed.data?.places.length === 0 && <p className={formStyles.hint}>It is in no {connection.provider === 'discord' ? 'server' : 'group'} yet. Add it there first.</p>}
      {listed.data?.truncated && <p className={formStyles.hint}>Showing only some of them.</p>}
      <label className={`flex items-center gap-2 text-sm text-foreground ${touchable}`}>
        <input type="checkbox" checked={form.anywhere} onChange={(event) => set({ anywhere: event.target.checked })} />
        People can also name it everywhere else in this account
      </label>
    </>
  );
}

function AccountFields({ form, set, connection }: PartProps) {
  const { provider, people } = connection;
  const isGitHub = provider === 'github';
  return (
    <>
      {isManagedBotChatRoute(provider)
        ? <ChatPlaces form={form} set={set} connection={connection} />
        : (
          <Field label={isGitHub ? 'Repositories' : 'Teams'} hint={isGitHub ? 'Such as owner/name, with commas between them. It works for no other repository.' : 'The short keys of the teams, such as ENG, with commas between them.'}>
            <input required className={INPUT} placeholder={isGitHub ? 'owner/name' : 'ENG, OPS'} value={form.placeNames} onChange={(event) => set({ placeNames: event.target.value })} />
          </Field>
        )}
      {people === null
        ? (
          <Field label="Who can ask it" hint="GitHub logins, with commas between them. Each of them needs write access to the repository.">
            <input className={INPUT} placeholder="ada, grace" value={form.logins} onChange={(event) => set({ logins: event.target.value })} />
          </Field>
        )
        : (
          <Boxes
            legend="Who can ask it" options={withAll(people, form.requesters).map(({ id, label }) => [id, plain(label)] as const)}
            chosen={form.requesters.map(({ id }) => id)} onChange={(ids) => set({ requesters: withAll(people, form.requesters).filter(({ id }) => ids.includes(id)).map(({ id, label }) => ({ id, label })) })}
          />
        )}
      {isMessenger(provider) && people?.length === 0 && <p className={formStyles.hint}>Nobody has linked their account yet. Do that in the setup of {plain(connection.postsAs)} first.</p>}
      {provider === 'discord' && <p className={formStyles.hint}>A role stands for everybody who has it. Who loses the role cannot ask any more.</p>}
      <p className={formStyles.hint}>They can ask and read its answers. What it wants to change waits for you, here in Overdeck.</p>
      {provider === 'slack' && (
        <Field label="User id of its own Slack app (optional)" hint="Only when this bot has a Slack app of its own. A mention of that app then means this bot. The answers still come from @Overdeck.">
          <input className={`${INPUT} ${formStyles.mono}`} placeholder="U0123ABCD" value={form.identity} onChange={(event) => set({ identity: event.target.value })} />
        </Field>
      )}
    </>
  );
}

export function RoutePreview({ preview }: { preview: ManagedBotRoutePreview }) {
  return (
    <section aria-label="What would happen" data-testid="bot-route-preview" className="space-y-1 rounded-lg border border-border p-3 text-sm text-foreground">
      <p className="text-xs text-muted-foreground">Nothing was sent and nothing was saved. Somebody would write:</p>
      <p><code className="break-words font-mono text-xs">{plain(preview.example)}</code></p>
      {preview.lines.map((line) => <p key={line} className="break-words">{plain(line)}</p>)}
    </section>
  );
}

interface RouteFormProps {
  /** Null for a new connection. */
  route: ManagedBotRouteView | null;
  bots: readonly ManagedBotEntry[];
  connections: readonly ManagedBotRouteConnection[];
  /** `keyOf` the account that a new connection begins with. */
  account: string | null;
  onSaved: (route: ManagedBotRouteView) => void;
  onClose: () => void;
}

export function RouteForm({ route, bots, connections, account: wanted, onSaved, onClose }: RouteFormProps) {
  const makers = bots.filter(({ status }) => status !== 'archived');
  const [form, setForm] = useState<Form>(() => {
    if (route) return formOf(route);
    const [only] = makers.length === 1 ? makers : [];
    const account = connections.find((candidate) => keyOf(candidate) === wanted) ?? connections[0];
    return { bot: only?.id ?? '', account: account ? keyOf(account) : '', project: only?.projects.length === 1 ? only.projects[0]! : '', ...startOf(account) };
  });
  const [version] = useState(route?.version ?? 0);
  const [preview, setPreview] = useState<ManagedBotRoutePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  /** Counts the changes, so that an answer about an older form is not shown beside a newer one. */
  const changes = useRef(0);
  const bot = bots.find(({ id }) => id === form.bot) ?? null;
  const connection = connections.find((candidate) => keyOf(candidate) === form.account) ?? null;
  const projects = [...new Set([...(bot?.projects ?? []), ...(form.project === '' ? [] : [form.project])])];

  // The button that led here is gone with its page.
  useEffect(() => formRef.current?.querySelector<HTMLElement>('select, input')?.focus(), []);

  function set(change: Partial<Form>) {
    changes.current += 1;
    setPreview(null);
    setError(null);
    setForm((now) => ({ ...now, ...change }));
  }

  async function ask<T>(request: (input: Omit<ManagedBotRouteInput, 'operationId'>) => Promise<ManagedBotAnswer<T>>, then: (value: T) => void, isLook = false) {
    if (isBusy || connection === null || formRef.current?.reportValidity() === false) return;
    const input = inputOf(form, connection);
    if (!input.anywhere && input.places.length === 0) return setError('Choose at least one place in which people can ask it.');
    setIsBusy(true);
    const asked = changes.current;
    const answer = await request(input);
    setIsBusy(false);
    if (isLook && changes.current !== asked) return;
    if (answer.ok) then(answer.value);
    else setError(sentence(answer.failure.error));
  }

  const save = () => void ask(({ places, anywhere, projectKey, identity, requesters, ...account }) => (route === null
    ? connectManagedBotRoute(form.bot, { ...account, places, anywhere, projectKey, identity, requesters })
    : changeManagedBotRoute(route.id, { action: 'edit', version, fields: { places, anywhere, projectKey, identity }, requesters })), onSaved);

  return (
    <form ref={formRef} aria-label={route ? `Edit ${plain(route.botName)}` : 'Connect a bot'} className={`${formStyles.form} max-w-xl`} onSubmit={(event) => { event.preventDefault(); save(); }}>
      {route === null && (
        <>
          <Field label="Bot">
            <select required className={SELECT} value={form.bot} onChange={(event) => { const next = bots.find(({ id }) => id === event.target.value); set({ bot: event.target.value, project: next?.projects.length === 1 ? next.projects[0]! : '' }); }}>
              {form.bot === '' && <option value="" disabled>Choose a bot</option>}
              {makers.map(({ id, name, handle }) => <option key={id} value={id}>{plain(name)} (@{handle})</option>)}
            </select>
          </Field>
          <Field label="Account">
            <select required className={SELECT} value={form.account} onChange={(event) => set({ account: event.target.value, ...startOf(connections.find((candidate) => keyOf(candidate) === event.target.value)) })}>
              {connections.map((candidate) => <option key={keyOf(candidate)} value={keyOf(candidate)}>{plain(candidate.label)}</option>)}
            </select>
          </Field>
        </>
      )}
      {connection === null
        ? <p role="alert" className="text-sm text-destructive">This account is not connected to Overdeck now.</p>
        : <AccountFields key={form.account} form={form} set={set} connection={connection} />}
      <Field label="Project" hint="Its conversations from this account work in this project.">
        <select className={SELECT} value={form.project} onChange={(event) => set({ project: event.target.value })}>
          <option value="">No project</option>
          {projects.map((project) => <option key={project} value={project}>{project}</option>)}
        </select>
      </Field>
      {preview && <RoutePreview preview={preview} />}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY} disabled={isBusy || connection === null}>{route === null ? 'Connect' : 'Save'}</button>
        <button type="button" className={BUTTON} disabled={isBusy || connection === null} onClick={() => void ask((input) => previewManagedBotRoute(form.bot, input), setPreview, true)}>Show what would happen</button>
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
