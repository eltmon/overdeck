/**
 * PAN-8195 WI-3: the chat apps that the operator connected on this computer, on `/bots?view=accounts`, and the setup of one of them at
 * `&messenger=<provider>:<id>`. See docs/managed-bots/messengers.md. Where Feishu, Lark and Messages run is in `localchat-health.tsx` (PAN-8196).
 *
 * - Who can write to it is a list that people join with a link that counts once. Being on it gives access to no bot, and no right here is a
 *   right to approve: the page says so beside the people.
 * - The test goes to the operator alone.
 * - Disconnect ends the receiver. What waits for the operator or waits to be sent is deleted.
 *
 * Names come from the services and are shown as text (`plain`).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { type ManagedBotMessengerCode, managedBotMessengerKey, type ManagedBotMessengerProvider, type ManagedBotMessengerView } from '@overdeck/contracts';

import { copyPath } from '../../lib/copyPath';
import { useConfirm } from '../DialogProvider';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { Fact, sentence } from './automation-form';
import { touchable } from './chats-thread';
import { HealthManagedBotLocalchat, isLocalchat, messengerProblem } from './localchat-health';
import { goToBots, useBotsAddress } from './managedBotChatsApi';
import { changeMessenger, MANAGED_BOT_MESSENGERS_QUERY_KEY, makeMessengerCode, SERVICE_NAMES, testMessenger, useManagedBotMessengers } from './managedBotMessengersApi';
import { MANAGED_BOT_ROUTES_QUERY_KEY, useManagedBotRoutes } from './managedBotRoutesApi';
import type { ManagedBotAnswer } from './managedBotsApi';
import { CREDENTIAL, MessengerChecks, MessengerTokenForm } from './messengers-form';
import { takesText } from './routes-form';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const BADGE = 'inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 text-xs font-medium badge-bg-warning badge-border-warning text-warning-foreground';
const HINT = 'text-xs text-muted-foreground';
const LIST = 'mt-2 divide-y divide-border rounded-lg border border-border';

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** In Messages there is only the account of the Mac. */
const titleOf = ({ name, username, provider }: ManagedBotMessengerView): string => `${plain(provider === 'imessage' ? username : name)} in ${SERVICE_NAMES[provider]}`;

const WHERE_TO_END: Record<ManagedBotMessengerProvider, string> = {
  telegram: 'Its token was deleted here. To make it useless everywhere, send /revoke to @BotFather.', discord: 'Its token was deleted here. To make it useless everywhere, reset it in the Discord Developer Portal.',
  feishu: 'Its app secret was deleted here. To make it useless everywhere, reset it in the Feishu developer console.', lark: 'Its app secret was deleted here. To make it useless everywhere, reset it in the Lark developer console.',
  imessage: 'Overdeck reads nothing in Messages any more. To take the permissions back, open System Settings on that Mac, then Privacy & Security, and look under Full Disk Access and Automation.',
};

/** What happens to the thing that connects it, in the question before the disconnect. */
const LETS_GO: Record<ManagedBotMessengerProvider, string> = {
  telegram: 'The token is deleted here.', discord: 'The token is deleted here.', feishu: 'The app secret is deleted here.', lark: 'The app secret is deleted here.', imessage: 'Your yes ends with it, so you have to allow it again after that.',
};

/** Where the bot works besides direct messages, and how it comes there. Null: nowhere. */
function groupStep({ provider, binding, username }: ManagedBotMessengerView): readonly [title: string, hint: string, button: string | null] | null {
  switch (provider) {
    case 'telegram': return ['Add it to a group, if it should work there', 'Open it in Telegram and choose the group. It works in direct messages without that.', 'Open it in Telegram'];
    case 'discord': return ['Add it to a server, if it should work there', 'It asks only for what it needs to read and answer messages that mention it.', 'Add it to a server'];
    case 'feishu': case 'lark': return ['Add it to a group, if it should work there', 'Open the settings of the group, choose Bots and add it. It hears there only messages that mention it.', `Open it in ${SERVICE_NAMES[provider]}`];
    case 'imessage': return binding?.mode === 'self' ? null : ['Use it in a group, if it should work there', `Somebody adds ${plain(username)} to the group, and a person whom you invited sends their code there. If somebody joins later, the group has to be linked again.`, null];
  }
}

/** How a code gets to the bot, for the operator and for somebody else. */
function codeWords({ provider, binding, username }: ManagedBotMessengerView, isOwn: boolean): string {
  if (provider === 'telegram') return isOwn ? 'Open this link and press Start.' : 'Send this link to one person. They open it and press Start.';
  if (provider !== 'imessage') return isOwn ? 'Send this to the bot as a direct message.' : 'Give this to one person. They send it to the bot as a direct message.';
  if (binding?.mode === 'self') return `In Messages, send this to your own address, ${plain(username)}.`;
  return isOwn ? `Send this from your own phone to ${plain(username)}, with iMessage.` : `Give this to one person. They send it to ${plain(username)}, with iMessage. An SMS does not count.`;
}

/** Sends a change, unless another one is still on its way. `done` gives the words for the answer. */
type Run = <T>(change: () => Promise<ManagedBotAnswer<T>>, done: (value: T) => string | null) => Promise<boolean>;

function CodeBox({ messenger, code, isOwn }: { messenger: ManagedBotMessengerView; code: ManagedBotMessengerCode; isOwn: boolean }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const service = SERVICE_NAMES[messenger.provider];
  // In Telegram the link sends the code. In Discord it only opens the bot.
  const text = messenger.provider === 'telegram' && code.link ? code.link : `link ${code.code}`;
  useEffect(() => boxRef.current?.focus(), []);
  return (
    <div ref={boxRef} tabIndex={-1} role="group" aria-label={isOwn ? 'Link for you' : 'Link for somebody else'} data-testid="bot-messenger-code" className="mt-2 space-y-2 rounded-lg border border-border p-3 text-sm text-foreground">
      <p>{codeWords(messenger, isOwn)} Whoever uses it first is that person. It works once, until {when(code.expiresAt)}.</p>
      <p><code className="break-all font-mono text-xs">{text}</code></p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={BUTTON} onClick={() => void copyPath(text, 'link')}>Copy</button>
        {code.link && isOwn && <a className={BUTTON} href={code.link} target="_blank" rel="noreferrer">Open {service}</a>}
      </div>
      {messenger.provider === 'discord' && <p className={HINT}>Discord takes a direct message only from somebody who shares a server with the bot, or opened it.</p>}
    </div>
  );
}

function Setup({ messenger, onRun }: { messenger: ManagedBotMessengerView; onRun: Run }) {
  const confirm = useConfirm();
  const routes = useManagedBotRoutes();
  const [code, setCode] = useState<{ readonly value: ManagedBotMessengerCode; readonly for: 'owner' | 'person'; readonly before: string } | null>(null);
  const [isRenewing, setIsRenewing] = useState(false);
  const { provider, owner, people, roles, username, skipped, version } = messenger;
  const service = SERVICE_NAMES[provider];
  const key = managedBotMessengerKey(messenger);
  const isLocal = isLocalchat(provider);
  const problem = isLocal ? null : messengerProblem(messenger);
  const isElsewhere = messenger.health === 'host-missing';
  const groups = groupStep(messenger);
  const mayInvite = !(provider === 'imessage' && messenger.binding?.mode === 'self');
  const words = CREDENTIAL[provider];
  const behind = (routes.data?.routes ?? []).filter((route) => route.provider === provider && route.installationId === messenger.installationId);
  // Somebody used it, so it is worth nothing any more.
  const linked = JSON.stringify([owner?.id, people.map(({ id }) => id)]);
  const shown = code !== null && code.before === linked ? code : null;

  const invite = (purpose: 'owner' | 'person') => void onRun(() => makeMessengerCode(messenger, { for: purpose }), (value) => {
    setCode({ value, for: purpose, before: linked });
    return null;
  });

  async function takeOff(id: string, label: string) {
    const yes = await confirm({
      title: `Take ${label} off the list?`, message: `${label} cannot write to ${plain(username)} any more and loses the bots they could ask from there.${roles.length > 0 ? ' Somebody who has a role that a bot was given to can still ask that bot.' : ''}`,
      confirmLabel: 'Take off', cancelLabel: 'Keep them', variant: 'destructive',
    });
    if (yes) await onRun(() => changeMessenger(messenger, { action: 'remove-person', person: id, version }), () => `${label} is not on the list any more.`);
  }

  async function disconnect() {
    const yes = await confirm({
      title: `Disconnect ${titleOf(messenger)}?`, message: `Overdeck receives nothing from it any more, and what waits to be sent is not sent. Messages that wait for you in To approve are deleted, and only who wrote them and when is kept. The bots behind it stop what they do for its people. ${LETS_GO[provider]} The chats stay.`,
      confirmLabel: 'Disconnect', cancelLabel: 'Keep it', variant: 'destructive',
    });
    if (yes) await onRun(() => changeMessenger(messenger, { action: 'disconnect', version }), () => `${titleOf(messenger)} is disconnected. ${WHERE_TO_END[provider]}`);
  }

  const step = (title: string, hint: string | null, children: ReactNode) => (
    <li className="px-4 py-3">
      <p className="text-sm font-medium text-foreground">{title}</p>
      {hint && <p className={`mt-1 ${HINT}`}>{hint}</p>}
      {children && <div className="mt-2">{children}</div>}
    </li>
  );

  /** On another computer it stands under the button that opened it. */
  const renewal = (
    <div className="mt-2">
      <MessengerTokenForm messenger={messenger} onClose={() => setIsRenewing(false)} onSaved={({ hostLabel }) => { setIsRenewing(false); void onRun(async () => ({ ok: true, value: null }), () => (isElsewhere ? `${plain(hostLabel)} receives for it now.` : words.renewed)); }} />
    </div>
  );

  return (
    <>
      {problem && <p role="alert" className="mt-2 text-sm text-foreground"><span className={BADGE}>{problem[0]}</span> {problem[1]}</p>}
      {skipped > 0 && <p className="mt-2 text-sm text-foreground">{skipped === 1 ? 'One message was' : `${skipped} messages were`} not read, because {provider === 'imessage' ? 'Overdeck was off for more than half an hour, or could not tell who wrote' : 'Overdeck was off for more than half an hour'}. {skipped === 1 ? 'Its writer has' : 'Their writers have'} to send {skipped === 1 ? 'it' : 'them'} again.</p>}
      <HealthManagedBotLocalchat messenger={messenger} when={when} onReconnect={isRenewing ? null : () => setIsRenewing(true)} />
      {isRenewing && isElsewhere && renewal}
      <dl data-testid="bot-messenger-facts" className="mt-3 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <Fact name="There">{provider === 'imessage' ? plain(username) : `${plain(messenger.name)} (${plain(username)})`}</Fact>
        {!isLocal && <Fact name="Receives">{plain(messenger.hostLabel)}{messenger.lastReceivedAt && `, last ${when(messenger.lastReceivedAt)}`}</Fact>}
        <Fact name="You">{owner ? `Linked as ${plain(owner.label)}` : 'Not linked yet'}</Fact>
        <Fact name="Can write">{people.length === 0 ? (owner ? 'Nobody but you' : 'Nobody yet') : people.map(({ label }) => plain(label)).join(', ')}</Fact>
        <Fact name="Bots">{behind.length === 0 ? 'None answers there yet' : behind.map((route) => `${plain(route.botName)}: ${takesText(route)}. Can be asked by ${route.requesters.map(({ label }) => plain(label)).join(', ') || 'nobody yet'}.`).join('\n')}</Fact>
        <Fact name="Approves">Only you, in Overdeck. The people there can ask and read answers, and that is all. Nothing written in {service} approves a step, and a group is told only that one waits.</Fact>
      </dl>
      <div className="mt-3"><MessengerChecks checks={messenger.checks} /></div>

      <h2 className="mt-6 text-base font-medium text-foreground">Set it up</h2>
      <ol className={LIST}>
        {step('1. Link your own account', owner ? null : `Until then nobody can write to it, and the test has nowhere to go.`, (
          <>
            <button type="button" className={owner ? BUTTON : PRIMARY} onClick={() => invite('owner')}>{owner ? 'Link another account of mine' : 'Link my account'}</button>
            {shown?.for === 'owner' && <CodeBox key={shown.value.code} messenger={messenger} code={shown.value} isOwn />}
          </>
        ))}
        {step('2. Send a test to yourself', isElsewhere ? 'Reconnect it on this computer first.' : owner ? `One sentence in your direct chat with ${plain(username)}. Nobody else gets it.` : 'Link your account first.', (
          <button type="button" className={BUTTON} disabled={owner === null || isElsewhere} onClick={() => void onRun(() => testMessenger(messenger), ({ sentTo, from }) => `The test was sent to ${plain(sentTo)} from ${plain(from)}, and to nobody else.`)}>Send me a test</button>
        ))}
        {groups && step(`3. ${groups[0]}`, groups[1], groups[2] && <a className={BUTTON} href={messenger.link} target="_blank" rel="noreferrer">{groups[2]}</a>)}
        {step(`${groups ? 4 : 3}. Say which bot answers`, 'You choose the people, the places and the project, and can look at what would happen first.', (
          <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'accounts', route: 'new', account: `${provider}/${messenger.installationId}` })}>Connect a bot to it</button>
        ))}
      </ol>

      <h2 className="mt-6 text-base font-medium text-foreground">People</h2>
      <p className={`mt-1 ${HINT}`}>{mayInvite ? 'What they write waits for you in To approve. They can ask only the bots that you gave them.' : 'Nobody but you can write in your chat with yourself. For other people, use an Apple account for the bot alone.'}</p>
      {people.length > 0 && (
        <ul aria-label="People who can write to it" className={LIST}>
          {people.map(({ id, label }) => (
            <li key={id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm text-foreground">
              <span className="min-w-0 break-words">{plain(label)}</span>
              <button type="button" className={BUTTON} aria-label={`Take ${plain(label)} off the list`} onClick={() => void takeOff(id, plain(label))}>Take off</button>
            </li>
          ))}
        </ul>
      )}
      {mayInvite && <button type="button" className={`${BUTTON} mt-2`} onClick={() => invite('person')}>Invite somebody</button>}
      {shown?.for === 'person' && <CodeBox key={shown.value.code} messenger={messenger} code={shown.value} isOwn={false} />}
      {provider === 'discord' && <p className={`mt-2 break-words ${HINT}`}>{roles.length === 0 ? 'Once it is in a server, you can also give a bot to a role of that server.' : `You can also give a bot to a role: ${roles.map(({ label }) => plain(label)).join(', ')}. Discord is asked about the role before every request, so somebody who loses it cannot ask any more.`}</p>}

      <h2 className="mt-6 text-base font-medium text-foreground">Connection</h2>
      {isRenewing && !isElsewhere
        ? renewal
        : (
          <div className="mt-2 flex flex-wrap gap-2">
            {!isElsewhere && <button type="button" className={BUTTON} aria-label={`${words.renew} for ${plain(username)}`} onClick={() => setIsRenewing(true)}>{words.renew}</button>}
            <button type="button" className={BUTTON} aria-label={`Disconnect ${titleOf(messenger)}`} onClick={() => void disconnect()}>Disconnect</button>
          </div>
        )}
      <p className={`mt-2 ${HINT}`}>Connected since {when(messenger.connectedAt)} · <code className="font-mono">{key}</code></p>
    </>
  );
}

function MessengerPage({ address }: { address: string }) {
  const queryClient = useQueryClient();
  const { data, error: problem, refetch } = useManagedBotMessengers();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const isBusy = useRef(false);
  const isNew = address === 'new';
  const messenger = data?.find((candidate) => managedBotMessengerKey(candidate) === address) ?? null;

  // The button that led here is gone with its page. The form for a new one takes the keyboard itself.
  useEffect(() => { if (!isNew) headingRef.current?.focus(); }, [isNew]);

  const onRun: Run = async (change, done) => {
    if (isBusy.current) return false;
    isBusy.current = true;
    setError(null);
    setNotice('');
    const answer = await change();
    // Also after a refusal: often somebody changed it meanwhile. The connections of the named bots end with it.
    await Promise.all([MANAGED_BOT_MESSENGERS_QUERY_KEY, MANAGED_BOT_ROUTES_QUERY_KEY].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    isBusy.current = false;
    if (answer.ok) setNotice(done(answer.value) ?? '');
    else setError(sentence(answer.failure.error));
    requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) headingRef.current?.focus();
    });
    return answer.ok;
  };

  function connected(made: ManagedBotMessengerView) {
    queryClient.setQueryData<readonly ManagedBotMessengerView[]>(MANAGED_BOT_MESSENGERS_QUERY_KEY, (known = []) => [...known.filter((other) => managedBotMessengerKey(other) !== managedBotMessengerKey(made)), made]);
    void queryClient.invalidateQueries({ queryKey: MANAGED_BOT_ROUTES_QUERY_KEY });
    goToBots({ view: 'accounts', messenger: managedBotMessengerKey(made) }, { replace: true });
  }

  return (
    <main data-testid="bot-messenger" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'accounts' })}>Back to Connected accounts</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 break-words text-xl font-medium text-foreground">{isNew ? 'Connect a chat app' : messenger ? titleOf(messenger) : 'Chat app'}</h1>
      <div className="sticky top-0 z-10 bg-background">
        <p role="status" className="py-2 text-sm text-foreground empty:hidden">{notice}</p>
        {error && <p role="alert" className="py-2 text-sm text-destructive">{error}</p>}
        {!isNew && problem && <p role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm text-destructive">{data ? 'This page may be old.' : 'Could not load this bot.'} {problem.message} <button type="button" className={BUTTON} onClick={() => void refetch()}>Try again</button></p>}
      </div>
      {isNew
        ? (
          <>
            <p className="mb-4 mt-1 text-sm text-muted-foreground">Overdeck talks to the service from this computer, so it needs no public address. Your bots answer there under the name of this one.</p>
            <MessengerTokenForm messenger={null} onSaved={connected} onClose={() => goToBots({ view: 'accounts' })} />
          </>
        )
        : messenger ? <Setup messenger={messenger} onRun={onRun} />
          : data ? !notice && <p className="mt-2 text-sm text-foreground">This bot is not connected any more.</p>
            : !problem && <p className="mt-2 text-sm text-muted-foreground">Loading…</p>}
    </main>
  );
}

function MessengerList() {
  const { data, isPending, error, refetch } = useManagedBotMessengers();
  return (
    <section aria-labelledby="bot-messengers-heading" data-testid="bot-messengers" className="mt-8">
      <h2 id="bot-messengers-heading" className="text-base font-medium text-foreground">Chat apps on this computer</h2>
      <p className="mt-1 text-sm text-muted-foreground">Telegram, Discord, Feishu, Lark and Messages. A bot or an account of your own there brings the messages to Overdeck. Then you say above which of your bots answers.</p>
      {/* The page above says already that Overdeck does not answer. */}
      {error && <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">{data ? 'This list may be old.' : 'Could not load these bots.'} {error.message} <button type="button" className={BUTTON} aria-label="Load these bots again" onClick={() => void refetch()}>Try again</button></p>}
      {isPending && <p className="mt-2 text-sm text-muted-foreground">Loading these bots…</p>}
      {data && data.length > 0 && (
        <ul aria-label="Chat apps on this computer" className={LIST}>
          {data.map((messenger) => {
            const badge = messengerProblem(messenger)?.[0] ?? (messenger.owner ? null : 'Link your account');
            return (
              <li key={managedBotMessengerKey(messenger)} data-testid="bot-messenger-row" className="flex flex-wrap items-center gap-2 px-4 py-3">
                <div className="min-w-0 flex-1 basis-48">
                  <h3 className="break-words text-sm font-medium text-foreground">{titleOf(messenger)}</h3>
                  <p className={`break-words ${HINT}`}>{messenger.provider !== 'imessage' && `${plain(messenger.username)} · `}received on {plain(messenger.hostLabel)}</p>
                </div>
                {badge && <span className={BADGE}>{badge}</span>}
                <button type="button" className={BUTTON} aria-label={`Set up ${titleOf(messenger)}`} onClick={() => goToBots({ view: 'accounts', messenger: managedBotMessengerKey(messenger) })}>Set up</button>
              </li>
            );
          })}
        </ul>
      )}
      <button type="button" className={`${BUTTON} mt-3`} onClick={() => goToBots({ view: 'accounts', messenger: 'new' })}>Connect a chat app</button>
    </section>
  );
}

export function ManageManagedBotMessengers() {
  const { messenger } = useBotsAddress();
  return messenger === null ? <MessengerList /> : <MessengerPage key={messenger} address={messenger} />;
}
