/**
 * PAN-8196 WI-3: where a Feishu, Lark or Messages connection runs and how it does, and the steps with which the operator allows Messages.
 * See docs/managed-bots/localchat.md.
 *
 * - A connection belongs to one computer. On another one this says so and offers to reconnect; nothing moves by itself.
 * - It names the account that the operator confirmed, because Overdeck stops when the service names another one.
 * - It says that nobody has tried the service live, until `LIVE_EVIDENCE` names the evidence.
 */
import { type ManagedBotMac, type ManagedBotMessagesMode, type ManagedBotMessengerHealth, type ManagedBotMessengerProvider, type ManagedBotMessengerView } from '@overdeck/contracts';

import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { Fact } from './automation-form';
import { touchable } from './chats-thread';
import { SERVICE_NAMES } from './managedBotMessengersApi';

const BADGE = 'inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 text-xs font-medium badge-bg-warning badge-border-warning text-warning-foreground';

export type LocalchatProvider = Extract<ManagedBotMessengerProvider, 'feishu' | 'lark' | 'imessage'>;
export const isLocalchat = (provider: ManagedBotMessengerProvider): provider is LocalchatProvider => provider === 'feishu' || provider === 'lark' || provider === 'imessage';

/**
 * What proves that it works with the real service: a Mac whose owner agreed, or a company that is there for tests. Null: nothing does yet.
 * Put in where the evidence is, and only then.
 */
const LIVE_EVIDENCE: Record<LocalchatProvider, string | null> = { feishu: null, lark: null, imessage: null };

const REGIONS: Record<LocalchatProvider, string> = {
  feishu: 'Feishu, mainland China (open.feishu.cn)', lark: 'Lark, outside mainland China (open.larksuite.com)', imessage: 'iMessage, on a Mac only',
};

/** What keeps a connection from receiving, in a word and with what to do. Null: nothing. */
export function messengerProblem({ provider, health, hostLabel }: Pick<ManagedBotMessengerView, 'provider' | 'health' | 'hostLabel'>): readonly [word: string, what: string] | null {
  const service = SERVICE_NAMES[provider];
  const isApp = provider === 'feishu' || provider === 'lark';
  switch (health) {
    case 'offline': return ['Not reached', `${service} is not reached now. Overdeck tries again by itself.`];
    case 'token-refused': return isApp
      ? ['Needs a new app secret', `${service} does not accept the app secret any more, so nothing is received or sent. Enter it again below.`]
      : ['Needs a new token', `${service} does not accept the token any more, so nothing is received or sent. Give it a new one below.`];
    case 'other-receiver': return ['Received elsewhere', 'Another program receives the messages of this bot, so they do not arrive here. Stop that program, or give this bot a new token.'];
    case 'webhook-set': return ['Sent elsewhere', `${service} sends the messages of this bot to an address, so they do not arrive here. Enter its token again below to end that.`];
    case 'host-missing': return ['On another computer', `${plain(hostLabel)} receives for it, and this is another computer. Overdeck moves nothing by itself. If Overdeck still runs on ${plain(hostLabel)}, disconnect it there first.`];
    case 'account-changed': return ['Another account', `${service} names another account than the one you confirmed, so nothing is received or sent. Go back to that account, or disconnect this and connect it again.`];
    case 'permission-missing': return ['Permission missing', isApp
      ? `The app has lost a permission in ${service}, so nothing is received or sent. Add it in the developer console and publish a version of the app. Overdeck looks again every 5 minutes.`
      : 'macOS does not let Overdeck read or send in Messages, so nothing is received or sent. Overdeck looks again every 5 minutes.'];
    default: return null;
  }
}

const receiverWord = (health: ManagedBotMessengerHealth): string => (health === 'receiving' ? 'Receives' : 'Starting');

function readsOf({ provider, binding }: ManagedBotMessengerView): string {
  if (provider !== 'imessage') return 'Direct messages from people on your list, and in groups only messages that mention it.';
  return binding?.mode === 'self'
    ? 'Only your chat with yourself. While a code is open, Overdeck also looks for it in what you write in other chats, and keeps nothing of that.'
    : 'Only chats in which somebody sent a code of yours. While a code is open, Overdeck also looks for it in new messages of other chats, and keeps nothing of them. In a group, only what begins with the name of a bot or replies to one.';
}

function PermissionSteps() {
  return (
    <ol aria-label="What to allow on the Mac" className="list-decimal space-y-1 pl-5 text-sm text-foreground">
      <li>On that Mac, open System Settings, then Privacy &amp; Security.</li>
      <li>Under Full Disk Access, switch on the app that runs Overdeck. Overdeck needs it to read Messages.</li>
      <li>Under Automation, switch on Messages for the same app. Overdeck needs it to send. macOS can also ask you that the first time.</li>
    </ol>
  );
}

export interface HealthManagedBotLocalchatProps {
  messenger: ManagedBotMessengerView;
  /** Opens the form that connects it on this computer. Null while that form is open. */
  onReconnect: (() => void) | null;
  when: (iso: string) => string;
}

export function HealthManagedBotLocalchat({ messenger, onReconnect, when }: HealthManagedBotLocalchatProps) {
  const { provider, health, hostLabel, lastReceivedAt, binding } = messenger;
  if (!isLocalchat(provider)) return null;
  const problem = messengerProblem(messenger);
  const evidence = LIVE_EVIDENCE[provider];
  return (
    <section aria-label="Where it runs" data-testid="bot-localchat-health" className="mt-2 space-y-3">
      {problem && <p role="alert" className="text-sm text-foreground"><span className={BADGE}>{problem[0]}</span> {problem[1]}</p>}
      {health === 'permission-missing' && provider === 'imessage' && <PermissionSteps />}
      {health === 'host-missing' && onReconnect && <button type="button" className={`${formStyles.primaryButton} ${touchable}`} onClick={onReconnect}>Reconnect on this computer</button>}
      <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <Fact name="Region">{REGIONS[provider]}</Fact>
        <Fact name="Runs on">{plain(hostLabel)}</Fact>
        <Fact name="Receiver">{problem ? problem[0] : receiverWord(health)}{lastReceivedAt ? `, last message ${when(lastReceivedAt)}` : ', no message yet'}</Fact>
        <Fact name="Account">{binding ? plain(binding.account.label) : 'Unknown'}</Fact>
        <Fact name="Reads">{readsOf(messenger)}</Fact>
        <Fact name="Live check">{evidence ?? `Not verified: nobody has tried this with a real ${provider === 'imessage' ? 'Mac' : 'company'} yet. Send yourself a test before you rely on it.`}</Fact>
      </dl>
    </section>
  );
}

const MODES: readonly (readonly [mode: ManagedBotMessagesMode, label: string, hint: string])[] = [
  ['self', 'My own account', 'You write to your own address. Nobody else can ask your bots there.'],
  ['separate', 'An account for the bot alone', 'This Mac is signed in to an Apple account that only the bot uses. People write to it.'],
];

interface MessagesConsentProps {
  mode: ManagedBotMessagesMode;
  /** A connection keeps its way until it is disconnected. */
  isModeFixed: boolean;
  isAllowed: boolean;
  isBusy: boolean;
  onMode: (mode: ManagedBotMessagesMode) => void;
  onAllowed: (isAllowed: boolean) => void;
}

/** The yes of the operator, which stands where another service has a token. */
export function MessagesConsent({ mode, isModeFixed, isAllowed, isBusy, onMode, onAllowed }: MessagesConsentProps) {
  return (
    <>
      <fieldset disabled={isBusy || isModeFixed}>
        <legend className={formStyles.label}>Whose account does this Mac use in Messages?</legend>
        {MODES.map(([value, label, hint]) => (
          <label key={value} className={`flex items-start gap-2 py-1 text-sm text-foreground ${touchable}`}>
            <input type="radio" name="messages-mode" className="mt-1" checked={mode === value} onChange={() => onMode(value)} />
            <span>{label}<span className="block text-xs text-muted-foreground">{hint}</span></span>
          </label>
        ))}
      </fieldset>
      <PermissionSteps />
      <label className={`flex items-center gap-2 text-sm text-foreground ${touchable}`}>
        <input required type="checkbox" disabled={isBusy} checked={isAllowed} onChange={(event) => onAllowed(event.target.checked)} />
        Overdeck may read and send in Messages on this Mac
      </label>
    </>
  );
}

/** What to do after a computer said that it is no Mac. */
export function MacsInstead({ macs }: { macs: readonly ManagedBotMac[] }) {
  if (macs.length === 0) return <p className="text-sm text-foreground">No linked computer is a Mac that answers now. Link one that runs Overdeck, and connect Messages there.</p>;
  return (
    <div className="text-sm text-foreground">
      <p>Open Overdeck on one of your linked Macs, and connect Messages there:</p>
      <ul aria-label="Linked Macs" className="mt-1 list-disc pl-5">{macs.map(({ environmentId, label }) => <li key={environmentId} className="break-words">{plain(label)}</li>)}</ul>
    </div>
  );
}

/** In the dialog that connects a hosted bot: these services need no public address, so they are not connected there. */
export function LocalchatConnectHint({ onOpen }: { onOpen: () => void }) {
  return (
    <p className={`${formStyles.hint} mt-3`}>
      Feishu, Lark and Messages run on this computer and need no public address either. <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={onOpen}>Connect a chat app</button>. Messages needs a Mac.
    </p>
  );
}
