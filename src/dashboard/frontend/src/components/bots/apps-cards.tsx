/**
 * PAN-8197 WI-3: `/bots?bot=<id>&view=apps`: the accounts that the operator has connected for one bot. See docs/managed-bots/apps.md.
 *
 * - What the bot asks for, with the way to connect it. A card comes from a stored step (`apps-ask.tsx`), and a message can make none.
 * - Each connection: whose account it is, where the data goes, which access, what it is kept to, which tools are allowed and how often they
 *   were used. Each can be tested, changed and disconnected here.
 * - Connecting: the page of the service opens in a tab of its own, and this page asks Overdeck whether the sign-in is done. Cancel ends
 *   the connection, so that nothing usable stays.
 * - The client and the keys of the operator, for all bots of this computer. They are written and never read back.
 */
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MANAGED_BOT_APP_LEAD_MINUTES, MANAGED_BOT_GOOGLE_ACCESS, type ManagedBotApp, type ManagedBotAppAnswer, type ManagedBotAppKind, type ManagedBotAppLimits, type ManagedBotAppProviderInput, type ManagedBotAppsView, type ManagedBotGoogleAccess,
  type ManagedBotOperationOffer, type ManagedBotWaitingEffect,
} from '@overdeck/contracts';

import { useConfirm } from '../DialogProvider';
import formStyles from '../shared/ModalForm.module.css';
import { AskFacts, askTitle, isAsk, useSayNo } from './apps-ask';
import { Fact, Field, sentence } from './automation-form';
import { plain, touchable } from './bot-text';
import { appsKey, appWords, askedFor, changeApp, connectApp, limitsText, saveProvider, useManagedBotApps } from './managedBotAppsApi';
import { decideEffect, MANAGED_BOT_AUTHORITY_QUERY_KEY, useManagedBotAuthority } from './managedBotAuthorityApi';
import { goToBots } from './managedBotChatsApi';
import { allowTool, loadAbilities, memoryKey, takeToolAway } from './managedBotMemoryApi';
import { loadBotDirectory, type ManagedBotAnswer, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';
import { Actions, rowProps, Section } from './memory-section';
import { ToolChoice } from './memory-tools';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const INPUT = `${formStyles.input} ${touchable}`;
const SELECT = `${formStyles.select} ${touchable}`;
const PANEL = `${formStyles.form} mt-3 max-w-xl rounded-lg border border-border !p-4`;
const LOOK_MS = 2_000;
/** Answers after which the same sign-in can still be finished. */
const GOES_ON: ReadonlySet<string> = new Set(['unreachable', 'service-offline', 'service-busy']);

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** Sends one change, unless another one is on its way, loads the page again and says what came of it. */
type Run = <T>(change: () => Promise<ManagedBotAnswer<T>>, done: string | ((value: T) => string)) => Promise<T | null>;

const CHECKS: Readonly<Record<'none' | 'sensitive' | 'restricted', string>> = {
  none: 'Google asks for no check of your client for this.',
  sensitive: 'Google warns on its page while it has not checked your client. As its owner you can go on.',
  restricted: 'Google warns on its page while it has not checked your client, and for this access its check is the largest one. As its owner you can go on.',
};
const SERVICE_WORDS: Readonly<Record<ManagedBotAppKind, string>> = { google: 'Google', composio: 'An app through Composio', host: 'An MCP server of this computer' };

// ---- the client and the keys of the operator ----

function ProviderForm({ provider, onRun, onDone, onClose }: { provider: 'google' | 'composio'; onRun: Run; onDone: () => void; onClose: () => void }) {
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const isGoogle = provider === 'google';
  async function save() {
    const input: ManagedBotAppProviderInput = isGoogle ? { provider, clientId: id.trim(), clientSecret: secret.trim() } : { provider: 'composio', apiKey: secret.trim() };
    if (await onRun(() => saveProvider(input), isGoogle ? 'Your Google client is saved.' : 'Composio accepts the key, and it is saved.') !== null) onDone();
  }
  const link = (href: string, text: string) => <a href={href} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2">{text}</a>;
  return (
    <form aria-label={isGoogle ? 'Your Google client' : 'Your Composio key'} className={PANEL} onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {isGoogle ? (
        <ol className="list-decimal space-y-1 pl-5 text-sm text-foreground">
          <li>Make a project in the {link('https://console.cloud.google.com/', 'Google Cloud console')}, and turn on the APIs for what you want to connect: Gmail, Google Calendar, or Google Drive with Docs and Sheets.</li>
          <li>Set up its consent screen with your own address as a test user. While the client is in testing, Google ends each sign-in after 7 days.</li>
          <li>Create an OAuth client of the type Desktop app, and copy its ID and secret here.</li>
        </ol>
      ) : <p className="text-sm text-foreground">Open the settings of your project at {link('https://platform.composio.dev/', 'Composio')} and copy its API key. Composio keeps the sign-ins to the apps, and it sees what the bots send to them.</p>}
      {isGoogle && <Field label="Client ID"><input required autoFocus className={INPUT} autoComplete="off" value={id} onChange={(event) => setId(event.target.value)} /></Field>}
      <Field label={isGoogle ? 'Client secret' : 'API key'} hint="It stays on this computer and is never shown again.">
        <input required type="password" autoFocus={!isGoogle} className={INPUT} autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY}>Save</button>
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

function Services({ view, onRun }: { view: ManagedBotAppsView; onRun: Run }) {
  const confirm = useConfirm();
  const [open, setOpen] = useState<'google' | 'composio' | null>(null);
  const { google, composio } = view.providers;
  async function remove(provider: 'google' | 'composio', name: string) {
    const yes = await confirm({ title: `Remove what you saved for ${name}?`, message: `It is deleted on this computer. Each account that was connected with it, for all bots, stands still until you save it again.`, confirmLabel: 'Remove', variant: 'destructive' });
    if (yes) await onRun(() => saveProvider({ provider, remove: true }), `What you saved for ${name} is deleted.`);
  }
  const row = (provider: 'google' | 'composio', name: string, isSaved: boolean, more: ReactNode) => (
    <li className="px-4 py-3">
      <p className="text-sm text-foreground"><span className="font-medium">{name}</span>: {isSaved ? 'saved' : 'nothing is saved'}</p>
      {more}
      <Actions busy={false} actions={[
        { label: isSaved ? 'Replace' : 'Set up', name: `${isSaved ? 'Replace' : 'Set up'} ${name}`, run: () => setOpen(provider) },
        ...(isSaved ? [{ label: 'Remove', name: `Remove ${name}`, run: () => void remove(provider, name) }] : []),
        ...(provider === 'composio' && isSaved && (composio.events || composio.reachable) ? [{
          label: composio.events ? 'Turn events off' : 'Turn events on', name: `Turn the events of Composio ${composio.events ? 'off' : 'on'}`,
          run: () => void onRun(() => saveProvider({ provider: 'composio', events: !composio.events }), composio.events ? 'Composio sends no events any more.' : 'Composio sends its events to this Overdeck now. Choose them at each app.'),
        }] : []),
      ]} />
      {open === provider && <ProviderForm provider={provider} onRun={onRun} onDone={() => setOpen(null)} onClose={() => setOpen(null)} />}
    </li>
  );
  return (
    <Section title="Services" hint="Your own client and key, for all bots of this computer. They are never shown here." empty={null} count={2}>
      {row('google', 'Google', google.saved, null)}
      {row('composio', 'Composio', composio.saved, composio.saved && (
        <p className="text-sm text-muted-foreground">{composio.events ? 'Its events can start rules.' : composio.reachable ? 'Its events are off, so an app cannot start a rule.' : 'Its events need a public address of this Overdeck. `pan triggers` shows how to get one.'}</p>
      ))}
    </Section>
  );
}

// ---- connecting ----

interface SignIn {
  readonly app: ManagedBotApp;
  readonly url: string;
  /** Nothing was connected before, so a cancel ends the connection. */
  readonly isNew: boolean;
}

/** Waits for the sign-in on the page of the service. */
function SignInPanel({ signIn: { app, url, isNew }, onDone, onCancel, onAgain }: { signIn: SignIn; onDone: (answer: ManagedBotAppAnswer) => void; onCancel: () => void; onAgain: () => void }) {
  const linkRef = useRef<HTMLAnchorElement>(null);
  const [problem, setProblem] = useState<{ readonly text: string; readonly isOver: boolean } | null>(null);
  const [address, setAddress] = useState('');
  const [isSending, setIsSending] = useState(false);
  const { id, version, connectedAt } = app;
  const isOver = problem?.isOver === true;
  useEffect(() => linkRef.current?.focus(), []);
  /** True when nothing is left to ask. */
  function take(answer: ManagedBotAnswer<ManagedBotAppAnswer>): boolean {
    if (answer.ok) {
      const isDone = answer.value.app.connectedAt !== connectedAt;
      if (isDone) onDone(answer.value);
      return isDone;
    }
    const goesOn = GOES_ON.has(answer.failure.code) || answer.failure.code === 'wrong-address';
    setProblem({ text: sentence(answer.failure.error), isOver: !goesOn });
    return !goesOn;
  }
  const takeRef = useRef(take);
  useEffect(() => { takeRef.current = take; });
  useEffect(() => {
    if (isOver) return;
    let isGone = false;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      const answer = await changeApp(id, { action: 'finish', version, connectedAt });
      if (!isGone && !takeRef.current(answer)) timer = setTimeout(() => void look(), LOOK_MS);
    };
    timer = setTimeout(() => void look(), LOOK_MS);
    return () => {
      isGone = true;
      clearTimeout(timer);
    };
  }, [id, version, connectedAt, isOver]);

  async function send() {
    if (isSending) return;
    setIsSending(true);
    take(await changeApp(id, { action: 'finish', version, connectedAt, address }));
    setIsSending(false);
  }
  return (
    <div role="group" aria-label={`Sign in: ${plain(app.title)}`} className={PANEL}>
      <p className="text-sm text-foreground">{app.kind === 'google' && app.access === 'files' ? 'Choose the files on the page of Google. The bot reaches only those.' : 'Sign in on the page of the service, and leave each box there checked.'} This page goes on by itself afterwards.</p>
      <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        {app.account !== null && <Fact name="Account">{plain(app.account)}</Fact>}
        <Fact name="Page"><code className="font-mono text-xs">{new URL(url).host}</code></Fact>
        <Fact name="Goes to">{app.host}</Fact>
        {app.scopes.length > 0 && <Fact name="Access"><code className="font-mono text-xs">{app.scopes.join('\n')}</code></Fact>}
      </dl>
      {problem && <p role="alert" className="text-sm text-destructive">{problem.text}</p>}
      <div className="flex flex-wrap gap-2">
        {isOver ? <button type="button" className={PRIMARY} onClick={onAgain}>Start again</button>
          : <a ref={linkRef} href={url} target="_blank" rel="noreferrer" className={`${PRIMARY} inline-flex items-center`}>Open the page of the service</a>}
        <button type="button" className={BUTTON} aria-label={isNew ? 'Cancel, and connect nothing' : 'Cancel the sign-in'} onClick={onCancel}>Cancel</button>
      </div>
      {app.kind === 'google' && !isOver && (
        <details className="text-sm">
          <summary className={`cursor-pointer text-foreground ${touchable}`}>The last page did not open?</summary>
          <form className="mt-2 space-y-3" onSubmit={(event) => { event.preventDefault(); void send(); }}>
            <Field label="Address of that page" hint="With a browser on another computer, the last page cannot open there. Copy its whole address, which begins with http://127.0.0.1.">
              <input required className={INPUT} autoComplete="off" value={address} onChange={(event) => setAddress(event.target.value)} />
            </Field>
            <button type="submit" className={BUTTON}>Finish with this address</button>
          </form>
        </details>
      )}
    </div>
  );
}

function ConnectForm({ view, ask, onRun, onConnect, onClose }: { view: ManagedBotAppsView; ask: ManagedBotWaitingEffect | null; onRun: Run; onConnect: (kind: ManagedBotAppKind, access: string, project: string) => void; onClose: () => void }) {
  const wanted = ask && askedFor(ask.effect.resource);
  const [kind, setKind] = useState<ManagedBotAppKind>(wanted?.kind ?? 'google');
  const [access, setAccess] = useState(wanted?.access ?? 'calendar.read');
  const [project, setProject] = useState((ask && view.projects.includes(ask.projectKey ?? '') ? ask.projectKey : view.projects[0]) ?? '');
  const firstRef = useRef<HTMLSelectElement>(null);
  useEffect(() => firstRef.current?.focus(), []);
  const google = kind === 'google' && Object.hasOwn(MANAGED_BOT_GOOGLE_ACCESS, access) ? MANAGED_BOT_GOOGLE_ACCESS[access as ManagedBotGoogleAccess] : null;
  const isMissing = kind !== 'host' && !view.providers[kind].saved;
  const choose = (next: ManagedBotAppKind) => {
    setKind(next);
    setAccess(next === wanted?.kind ? wanted.access : next === 'google' ? 'calendar.read' : next === 'host' ? view.hostServers[0]?.name ?? '' : '');
  };
  if (view.projects.length === 0) return <p role="alert" className="mt-3 text-sm text-foreground">This bot has no project yet, and an account belongs to one. Add a project under Edit on the Bots page.</p>;
  const service = (
    <Field label="Service">
      <select ref={firstRef} className={SELECT} value={kind} onChange={(event) => choose(event.target.value as ManagedBotAppKind)}>
        {(Object.keys(SERVICE_WORDS) as ManagedBotAppKind[]).map((value) => <option key={value} value={value}>{SERVICE_WORDS[value]}</option>)}
      </select>
    </Field>
  );
  if (isMissing) return <div className="mt-3 max-w-xl">{service}<ProviderForm key={kind} provider={kind as 'google' | 'composio'} onRun={onRun} onDone={() => undefined} onClose={onClose} /></div>;
  const words = appWords(kind, access);
  return (
    <form aria-label="Connect an account" className={PANEL} onSubmit={(event) => { event.preventDefault(); onConnect(kind, access.trim(), project); }}>
      {service}
      {kind === 'google' && (
        <Field label="What the bot can do">
          <select className={SELECT} value={access} onChange={(event) => setAccess(event.target.value)}>
            {google === null && <option value={access}>{plain(access)} (Google has no such access here)</option>}
            {Object.entries(MANAGED_BOT_GOOGLE_ACCESS).map(([value, { label }]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
      )}
      {kind === 'composio' && <Field label="App" hint="Its short name at Composio, such as notion or github."><input required className={INPUT} placeholder="notion" value={access} onChange={(event) => setAccess(event.target.value)} /></Field>}
      {kind === 'host' && (view.hostServers.length === 0 && access === '' ? <p className="text-sm text-foreground">Claude Code has no MCP server for all projects on this computer. Add one with `claude mcp add --scope user`.</p> : (
        <Field label="Server" hint="The MCP servers that Claude Code has on this computer for all projects.">
          <select className={SELECT} value={access} onChange={(event) => setAccess(event.target.value)}>
            {!view.hostServers.some(({ name }) => name === access) && <option value={access}>{plain(access)} (not on this computer)</option>}
            {view.hostServers.map(({ name, target }) => <option key={name} value={name}>{plain(name)}, {plain(target)}</option>)}
          </select>
        </Field>
      ))}
      <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        {google && <Fact name="It can">{google.does}</Fact>}
        <Fact name="Goes to">{kind === 'host' ? view.hostServers.find(({ name }) => name === access)?.target ?? 'the server' : words.host}</Fact>
        {google && <Fact name="Access"><code className="font-mono text-xs">{google.scopes.join('\n')}</code></Fact>}
        {google && <Fact name="Check">{CHECKS[google.check]}</Fact>}
      </dl>
      <Field label="Project" hint="Only work of the bot on this project can use it.">
        <select className={SELECT} value={project} onChange={(event) => setProject(event.target.value)}>{view.projects.map((key) => <option key={key} value={key}>{key}</option>)}</select>
      </Field>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY}>{kind === 'host' ? 'Connect' : 'Go on to the sign-in'}</button>
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

// ---- one connection ----

const linesIn = (text: string): string[] => [...new Set(text.split('\n').map((line) => line.trim()).filter(Boolean))];

function LimitsForm({ app, onSave, onClose }: { app: ManagedBotApp; onSave: (limits: ManagedBotAppLimits, version: number) => void; onClose: () => void }) {
  const { kind, access, limits } = app;
  // What is written here was made on this version, and not on one that another tab has saved since.
  const [version] = useState(app.version);
  const field = kind === 'composio' ? 'events' : access === 'mail.read' ? 'labels' : 'calendars';
  const [text, setText] = useState(() => (limits[field] ?? []).join('\n'));
  const [lead, setLead] = useState(String(limits.leadMinutes ?? MANAGED_BOT_APP_LEAD_MINUTES.usual));
  const [files, setFiles] = useState(limits.files ?? []);
  const isFiles = access === 'files';
  const hasLead = access === 'calendar.read';
  const words = {
    labels: ['Labels', 'One on each line, as Gmail shows them, such as INBOX or For Ops. The bot can read only mail that has one of them.'],
    calendars: ['Calendars', 'One on each line: primary, or the id from the settings of a calendar that you own.'],
    events: ['Events', 'One on each line, as Composio writes them, each with the settings it needs, such as GITHUB_COMMIT_EVENT owner=acme repo=site. They start the rules of this bot for connected apps.'],
  }[field] as [string, string];
  return (
    <form aria-label={`What ${plain(app.title)} reaches`} className={PANEL} onSubmit={(event) => { event.preventDefault(); onSave(isFiles ? { files } : { [field]: linesIn(text), ...(hasLead ? { leadMinutes: Number(lead) } : {}) }, version); }}>
      {isFiles ? (
        <fieldset>
          <legend className={formStyles.label}>Files the bot reaches</legend>
          {(limits.files ?? []).map((file, index) => (
            <label key={file.id} className={`flex items-center gap-2 py-1 text-sm text-foreground ${touchable}`}>
              <input type="checkbox" autoFocus={index === 0} checked={files.includes(file)} onChange={(event) => setFiles(event.target.checked ? (limits.files ?? []).filter((known) => known === file || files.includes(known)) : files.filter((known) => known !== file))} />
              <span className="min-w-0 break-words">{plain(file.name)}</span>
            </label>
          ))}
        </fieldset>
      ) : <Field label={words[0]} hint={words[1]}><textarea autoFocus rows={4} className={formStyles.textarea} value={text} onChange={(event) => setText(event.target.value)} /></Field>}
      {hasLead && <Field label="Minutes before a meeting at which its rules start"><input type="number" required min={MANAGED_BOT_APP_LEAD_MINUTES.min} max={MANAGED_BOT_APP_LEAD_MINUTES.max} className={INPUT} value={lead} onChange={(event) => setLead(event.target.value)} /></Field>}
      {field !== 'events' && !isFiles && <p className={formStyles.hint}>When it reaches more than before, you allow its tools again.</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY}>Save</button>
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

function AppCard({ app, botName, onRun, onSignIn, isOpen, onOpen }: { app: ManagedBotApp; botName: string; onRun: Run; onSignIn: () => void; isOpen: 'limits' | 'tools' | null; onOpen: (what: 'limits' | 'tools' | null) => void }) {
  const confirm = useConfirm();
  const { id, botId, version, state, kind, access } = app;
  const title = plain(app.title);
  const isLive = state === 'connected';
  const canChoose = isLive && kind !== 'host' && access !== 'mail.draft' && (access !== 'files' || (app.limits.files ?? []).length > 0);
  const abilities = useQuery({ queryKey: memoryKey(botId, 'abilities'), queryFn: () => loadAbilities(botId), enabled: isOpen === 'tools', retry: false, networkMode: 'always' });
  const reaches = limitsText(app);

  async function disconnect() {
    const yes = await confirm({
      title: `Disconnect ${title}?`, message: `${botName} loses its tools at once, and steps that wait for you are dropped. The sign-in is deleted here. What was done before is not undone.`,
      confirmLabel: 'Disconnect', cancelLabel: 'Keep it', variant: 'destructive',
    });
    if (yes) await onRun(() => changeApp(id, { action: 'disconnect', version }), ({ said }) => [`${title} is disconnected.`, said].filter(Boolean).join(' '));
  }
  async function takeAway(tool: ManagedBotApp['tools'][number]) {
    const yes = await confirm({ title: `Take ${tool.operation} away?`, message: `${botName} cannot use ${tool.operation} any more, also not in a chat that is open now.`, confirmLabel: 'Take away', variant: 'destructive' });
    if (yes) await onRun(() => takeToolAway(tool.id), `${botName} cannot use ${plain(tool.operation)} any more.`);
  }
  const allow = (account: string, offer: ManagedBotOperationOffer, asks: boolean) => void onRun(() => allowTool(botId, { account, operation: offer.name, definition: offer.definition, asks }), `${botName} may use ${plain(offer.name)} now.`);

  return (
    <li data-testid="bot-app" data-state={state} {...rowProps(id)}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 break-words text-sm font-medium text-foreground">{title}</h3>
        {!isLive && <span className="inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 text-xs font-medium badge-bg-warning badge-border-warning text-warning-foreground">{state === 'pending' ? 'Not finished' : 'Sign in again'}</span>}
      </div>
      {state === 'pending' && <p className="mt-1 text-sm text-foreground">Nobody has finished the sign-in, so the bot can use nothing of it.</p>}
      {state === 'signed-out' && <p className="mt-1 text-sm text-foreground">The service does not accept this sign-in any more. Its tools and rules stand still. Everything else goes on.</p>}
      {app.note && <p className="mt-1 break-words text-sm text-foreground">{plain(app.note)}</p>}
      <dl className="mt-2 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        {app.account !== null && <Fact name="Account">{plain(app.account)}</Fact>}
        <Fact name="Project">{app.projectKey}</Fact>
        <Fact name="Goes to">{plain(app.host)}</Fact>
        {app.scopes.length > 0 && <Fact name="Access"><code className="font-mono text-xs">{app.scopes.join('\n')}</code></Fact>}
        {reaches && <Fact name="Kept to">{plain(reaches)}</Fact>}
      </dl>
      {state !== 'pending' && (app.tools.length === 0 ? <p className="mt-2 text-sm text-foreground">No tool is allowed yet, so the bot can use nothing of it.</p> : (
        <ul aria-label={`Tools of ${title}`} className="mt-2 divide-y divide-border rounded-md border border-border">
          {app.tools.map((tool) => (
            <li key={tool.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <div className="min-w-0 flex-1 basis-48">
                <p className="break-words font-mono text-xs text-foreground">{plain(tool.operation)}</p>
                <p className="text-xs text-muted-foreground">{tool.asks ? 'Asks you each time' : 'Without asking'} · {tool.uses === 0 ? 'not used in the last 30 days' : `used ${tool.uses} ${tool.uses === 1 ? 'time' : 'times'} in the last 30 days`}{tool.lastUsedAt && `, last ${when(tool.lastUsedAt)}`}</p>
              </div>
              <button type="button" className={BUTTON} aria-label={`Take away ${plain(tool.operation)}`} onClick={() => void takeAway(tool)}>Take away</button>
            </li>
          ))}
        </ul>
      ))}
      <Actions busy={false} actions={[
        ...(isLive ? [] : [{ label: state === 'pending' ? 'Start the sign-in' : 'Sign in again', name: `${state === 'pending' ? 'Start the sign-in' : 'Sign in again'}: ${title}`, run: onSignIn, primary: true }]),
        ...(isLive ? [{ label: 'Allow a tool', name: `Allow a tool of ${title}`, run: () => onOpen('tools') }] : []),
        ...(isLive && access === 'files' ? [{ label: 'Choose files', name: `Choose files for ${title}`, run: onSignIn }] : []),
        ...(canChoose ? [{ label: 'Change what it reaches', name: `Change what ${title} reaches`, run: () => onOpen('limits') }] : []),
        ...(state === 'pending' ? [] : [{ label: 'Test', name: `Test ${title}`, run: () => void onRun(() => changeApp(id, { action: 'test', version }), ({ said }) => said ?? 'It works.') }]),
        { label: 'Disconnect', name: `Disconnect ${title}`, run: () => void disconnect() },
      ]} />
      {isOpen === 'limits' && canChoose && <LimitsForm app={app} onClose={() => onOpen(null)} onSave={(limits, seen) => void onRun(() => changeApp(id, { action: 'limits', version: seen, limits }), ({ said }) => ['Saved.', said].filter(Boolean).join(' ')).then((saved) => { if (saved) onOpen(null); })} />}
      {isOpen === 'tools' && isLive && (abilities.data
        ? <ToolChoice botId={botId} abilities={abilities.data} again={null} app={{ id, title }} busy={false} onAllow={allow} onClose={() => onOpen(null)} />
        : <p role={abilities.isError ? 'alert' : undefined} className="mt-3 text-sm text-muted-foreground">{abilities.isError ? `Could not load the tools. ${abilities.error.message}` : 'Loading its tools…'}</p>)}
    </li>
  );
}

// ---- the page ----

/** `chatId`: the chat that led here, and where the person goes back to. */
export function CardsManagedBotApps({ botId, chatId }: { botId: string; chatId: string | null }) {
  const queryClient = useQueryClient();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openedBy = useRef<HTMLElement | null>(null);
  const pageId = useId();
  const isBusy = useRef(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  /** The form for a new one, perhaps for a request, or a part of a card. One is open at a time. */
  const [open, setOpen] = useState<{ readonly kind: 'new'; readonly ask: string | null } | { readonly kind: 'limits' | 'tools'; readonly app: string } | null>(null);
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, retry: false, networkMode: 'always' });
  const apps = useManagedBotApps(botId);
  const authority = useManagedBotAuthority();
  const { sayNo } = useSayNo();
  const botName = plain(directory.data?.bots.find((bot) => bot.kind === 'managed' && bot.id === botId)?.name ?? 'This bot');
  const asks = (authority.data?.waiting ?? []).filter((entry) => isAsk(entry) && entry.effect.botId === botId);
  const { data: view } = apps;

  useEffect(() => headingRef.current?.focus(), []);

  const onRun: Run = async (change, done) => {
    if (isBusy.current) return null;
    isBusy.current = true;
    setError(null);
    setNotice('');
    const answer = await change();
    // Also after a refusal: it often says that the page is old.
    await Promise.all([appsKey(botId), memoryKey(botId, 'abilities')].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    isBusy.current = false;
    if (!answer.ok) setError(sentence(answer.failure.error));
    else setNotice(typeof done === 'function' ? done(answer.value) : done);
    // The button that held the keyboard is often gone now.
    requestAnimationFrame(() => { if (document.activeElement === null || document.activeElement === document.body) headingRef.current?.focus(); });
    return answer.ok ? answer.value : null;
  };
  const show = (next: typeof open) => {
    if (next) openedBy.current = document.activeElement as HTMLElement | null;
    setError(null);
    setOpen(next);
    if (next === null) requestAnimationFrame(() => (openedBy.current?.isConnected ? openedBy.current : headingRef.current)?.focus());
  };
  const connectedText = ({ app }: ManagedBotAppAnswer): string => `${plain(app.title)} is connected${app.account === null ? '' : ` as ${plain(app.account)}`}. ${app.tools.length > 0 ? 'Its tools work again.' : `${botName} can use nothing of it until you allow a tool.`}`;

  /** What came back from starting: a page to open, or a connection that is ready. */
  function begun(answer: ManagedBotAppAnswer, isNew: boolean) {
    setOpen(null);
    if (answer.url !== null) {
      setNotice('');
      setSignIn({ app: answer.app, url: answer.url, isNew });
    } else setNotice(connectedText(answer));
  }
  async function start(app: ManagedBotApp) {
    const answer = await onRun(() => changeApp(app.id, { action: 'sign-in', version: app.version }), '');
    if (answer) begun(answer, app.state === 'pending');
  }
  async function connect(kind: ManagedBotAppKind, access: string, project: string) {
    const answer = await onRun(() => connectApp(botId, { kind, access, project }), '');
    if (answer) begun(answer, true);
  }
  async function cancel({ app, isNew }: SignIn) {
    if (isNew && await onRun(() => changeApp(app.id, { action: 'disconnect', version: app.version }), 'The sign-in was cancelled. Nothing was connected.') === null) return;
    if (!isNew) {
      setError(null);
      setNotice('The sign-in was cancelled. Nothing has changed.');
    }
    setSignIn(null);
    requestAnimationFrame(() => headingRef.current?.focus());
  }
  function done(answer: ManagedBotAppAnswer) {
    setSignIn(null);
    void queryClient.invalidateQueries({ queryKey: appsKey(botId) });
    setError(null);
    setNotice(connectedText(answer));
    requestAnimationFrame(() => headingRef.current?.focus());
  }
  async function tellBot(entry: ManagedBotWaitingEffect) {
    const answer = await decideEffect(entry.effect, 'approve');
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_AUTHORITY_QUERY_KEY });
    setError(null);
    if (answer.ok) setNotice(`${botName} can go on. It can use only the tools that you allowed.`);
    else setError(sentence(answer.failure.error));
    headingRef.current?.focus();
  }
  async function no(entry: ManagedBotWaitingEffect) {
    if (!await sayNo(entry)) return setError('This request is over, or Overdeck did not take your answer. Look at it again.');
    setError(null);
    setNotice(`You said no to ${askTitle(entry)}. Nothing was connected.`);
    headingRef.current?.focus();
  }

  const back = chatId === null ? 'Back to Memory and tools' : 'Back to the chat';
  // A new sign-in is no connection before it is done.
  const shownApps = (view?.apps ?? []).filter(({ id }) => id !== signIn?.app.id || !signIn.isNew);
  const openAsk = open?.kind === 'new' ? asks.find(({ effect }) => effect.id === open.ask) ?? null : null;
  return (
    <main data-testid="bot-apps" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={() => goToBots(chatId === null ? { bot: botId, view: 'memory' } : { bot: botId, chat: chatId })}>{back}</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 break-words text-xl font-medium text-foreground focus:outline-none">{botName}: accounts and apps</h1>
      <p className="mt-1 text-sm text-muted-foreground">An account that you connect belongs to this bot and one project. The bot never gets the sign-in, and it can use nothing until you allow a tool.</p>
      <div className="sticky top-0 z-10 bg-background">
        <p role="status" className="break-words py-2 text-sm text-foreground empty:hidden">{notice}</p>
        {error && <p role="alert" className="break-words py-2 text-sm text-destructive">{error}</p>}
        {apps.isError && (
          <p role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm text-destructive">
            {view ? 'This page may be old.' : 'Could not load the accounts.'} {apps.error.message}
            <button type="button" className={BUTTON} onClick={() => void apps.refetch()}>Try again</button>
          </p>
        )}
      </div>
      {apps.isPending && <p className="mt-4 text-sm text-muted-foreground">Loading the accounts…</p>}
      {view === null && <p className="mt-4 text-sm text-foreground">Only the operator, signed in here, sees and changes the accounts of a bot.</p>}
      {view && !view.mayConnect && <p className="mt-4 text-sm text-foreground">This bot runs on another computer, or it is archived. Its accounts are connected in the Overdeck where it runs.</p>}
      {view?.mayConnect && (
        <>
          {asks.length > 0 && (
            <Section title={`${botName} asks for an account`} empty={null} count={asks.length}>
              {asks.map((entry) => {
                const { kind, access } = askedFor(entry.effect.resource);
                const isThere = view.apps.some((app) => app.kind === kind && app.access === access && (entry.projectKey === null || app.projectKey === entry.projectKey) && app.state === 'connected');
                return (
                  <li key={entry.effect.id} data-testid="bot-app-ask" className="px-4 py-3">
                    <p className="text-sm font-medium text-foreground">{askTitle(entry)}</p>
                    <AskFacts entry={entry} />
                    {isThere && <p className="mt-2 text-sm text-foreground">It is connected. Allow its tools below, then tell the bot.</p>}
                    <Actions busy={false} actions={[
                      isThere ? { label: 'Tell the bot it is done', name: `Tell ${botName} that ${askTitle(entry)} is done`, run: () => void tellBot(entry), primary: true }
                        : { label: 'Connect it', name: `Connect ${askTitle(entry)}`, run: () => show({ kind: 'new', ask: entry.effect.id }), primary: true },
                      { label: 'No', name: `Say no to ${askTitle(entry)}`, run: () => void no(entry) },
                    ]} />
                  </li>
                );
              })}
            </Section>
          )}
          {signIn && <SignInPanel key={signIn.url} signIn={signIn} onDone={done} onCancel={() => void cancel(signIn)} onAgain={() => void start(signIn.app)} />}
          {!signIn && open?.kind === 'new' && <ConnectForm key={open.ask ?? pageId} view={view} ask={openAsk} onRun={onRun} onConnect={(...wish) => void connect(...wish)} onClose={() => show(null)} />}
          <Section
            title="Connected accounts" empty={shownApps.length === 0 ? 'Nothing is connected for this bot.' : null} count={shownApps.length}
            after={!signIn && open?.kind !== 'new' && <Actions busy={false} actions={[{ label: 'Connect an account', name: 'Connect an account', run: () => show({ kind: 'new', ask: null }), primary: asks.length === 0 }]} />}
          >
            {shownApps.map((app) => (
              <AppCard key={app.id} app={app} botName={botName} onRun={onRun} onSignIn={() => void start(app)} isOpen={open && open.kind !== 'new' && open.app === app.id ? open.kind : null} onOpen={(what) => show(what === null ? null : { kind: what, app: app.id })} />
            ))}
          </Section>
          <Services view={view} onRun={onRun} />
          {view.problems.length > 0 && (
            <details className="mt-3 text-sm">
              <summary className="cursor-pointer text-foreground">MCP servers of this computer that a bot cannot use ({view.problems.length})</summary>
              <ul aria-label="Servers a bot cannot use" className="mt-1 space-y-1 text-muted-foreground">{view.problems.map((problem) => <li key={problem} className="break-words">{plain(problem)}</li>)}</ul>
            </details>
          )}
        </>
      )}
    </main>
  );
}
