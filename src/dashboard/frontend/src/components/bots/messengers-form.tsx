/**
 * PAN-8195 WI-3: the form that connects a Telegram or Discord bot with its token, or gives a connected one a new token.
 *
 * It checks first: whose token it is, what the bot may do there, which computer would receive for it, and whether another program gets
 * its messages now. Nothing changes before the second button. The token stays in this form and goes only to this Overdeck.
 */
import { useEffect, useRef, useState } from 'react';
import { MANAGED_BOT_MESSENGER_PROVIDERS, type ManagedBotMessengerCheck, type ManagedBotMessengerCheckLine, type ManagedBotMessengerProvider, type ManagedBotMessengerView } from '@overdeck/contracts';

import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { Field, sentence } from './automation-form';
import { touchable } from './chats-thread';
import { checkMessengerToken, connectMessenger, SERVICE_NAMES } from './managedBotMessengersApi';

const BUTTON = `${formStyles.button} ${touchable}`;
const LINK = 'text-primary underline-offset-2 hover:underline';

const outside = (href: string, text: string) => <a className={LINK} href={href} target="_blank" rel="noreferrer">{text}</a>;

function WhereTheAppIs({ service, href }: { service: string; href: string }) {
  return <>In the {outside(href, `${service} developer console`)}, make an app of your own company and add a <strong className="font-medium">Bot</strong>. <strong className="font-medium">Credentials</strong> shows its id and secret. Use an app for Overdeck alone: {service} gives each message to only one of the programs that receive.</>;
}

const WHERE_THE_TOKEN_IS: Record<ManagedBotMessengerProvider, React.ReactNode> = {
  telegram: <>In Telegram, write <code>/newbot</code> to {outside('https://t.me/BotFather', '@BotFather')}. It gives you the token. Use a bot for Overdeck alone: only one program can receive its messages.</>,
  discord: <>In the {outside('https://discord.com/developers/applications', 'Discord Developer Portal')}, make an application, open <strong className="font-medium">Bot</strong> and press <strong className="font-medium">Reset Token</strong>. Switch off <strong className="font-medium">Public Bot</strong>, so that only you can add it to a server.</>,
  feishu: <WhereTheAppIs service="Feishu" href="https://open.feishu.cn/app" />,
  lark: <WhereTheAppIs service="Lark" href="https://open.larksuite.com/app" />,
  imessage: <>Overdeck reads and sends in Messages on the Mac that runs it. macOS asks you for both permissions.</>,
};

export function MessengerChecks({ checks }: { checks: readonly ManagedBotMessengerCheckLine[] }) {
  return (
    <ul aria-label="What it can do there" className="space-y-1 text-sm">
      {checks.map(({ label, isOk, hint }) => (
        <li key={label} className="break-words text-foreground">
          <span className={isOk ? 'text-muted-foreground' : 'font-medium text-warning-foreground'}>{isOk ? 'OK' : 'Look at this'}:</span> {plain(label)}{hint && <span className="block text-xs text-muted-foreground">{plain(hint)}</span>}
        </li>
      ))}
    </ul>
  );
}

interface MessengerTokenFormProps {
  /** The bot that gets a new token; null for a new connection. */
  messenger: ManagedBotMessengerView | null;
  onSaved: (messenger: ManagedBotMessengerView) => void;
  onClose: () => void;
}

export function MessengerTokenForm({ messenger, onSaved, onClose }: MessengerTokenFormProps) {
  const [provider, setProvider] = useState<ManagedBotMessengerProvider>(messenger?.provider ?? 'telegram');
  const [token, setToken] = useState('');
  const [found, setFound] = useState<ManagedBotMessengerCheck | null>(null);
  const [isLetGo, setIsLetGo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  /** The same for a second try, so that an answer that got lost connects nothing twice. */
  const operation = useRef(crypto.randomUUID());
  const service = SERVICE_NAMES[provider];
  const isOther = found !== null && messenger !== null && found.installationId !== messenger.installationId;
  const isTaken = found !== null && messenger === null && found.isConnected;

  useEffect(() => formRef.current?.querySelector<HTMLElement>('select, input')?.focus(), []);

  function begin(change: () => void) {
    change();
    setFound(null);
    setIsLetGo(false);
    setError(null);
    operation.current = crypto.randomUUID();
  }

  async function check() {
    if (isBusy) return;
    setIsBusy(true);
    begin(() => undefined);
    const answer = await checkMessengerToken(provider, token.trim());
    setIsBusy(false);
    if (!answer.ok) return setError(sentence(answer.failure.error));
    setFound(answer.value);
    requestAnimationFrame(() => resultRef.current?.focus());
  }

  async function connect() {
    if (isBusy || found === null) return;
    if (found.webhook !== null && !isLetGo) return setError(`Choose first whether ${service} stops sending its messages to ${found.webhook.host}.`);
    setIsBusy(true);
    setError(null);
    const answer = await connectMessenger({ provider, token: token.trim(), replaceWebhook: found.webhook?.host ?? null, version: messenger?.version ?? null, operationId: operation.current });
    setIsBusy(false);
    if (answer.ok) return onSaved(answer.value);
    // Somebody set or changed the address meanwhile, so what was read does not hold any more.
    if (answer.failure.code === 'webhook-set') {
      setFound(null);
      setIsLetGo(false);
    }
    setError(sentence(answer.failure.error));
  }

  return (
    <form ref={formRef} aria-label={messenger ? `New token for ${plain(messenger.username)}` : 'Connect a Telegram or Discord bot'} className={`${formStyles.form} max-w-xl`} onSubmit={(event) => { event.preventDefault(); void (found ? connect() : check()); }}>
      {messenger === null && (
        <Field label="Service">
          <select className={`${formStyles.select} ${touchable}`} value={provider} disabled={isBusy} onChange={(event) => begin(() => { setProvider(event.target.value as ManagedBotMessengerProvider); setToken(''); })}>
            {MANAGED_BOT_MESSENGER_PROVIDERS.map((id) => <option key={id} value={id}>{SERVICE_NAMES[id]}</option>)}
          </select>
        </Field>
      )}
      <p className={formStyles.hint}>{WHERE_THE_TOKEN_IS[provider]}</p>
      <Field label="Token" hint="It is stored on this computer and never shown again.">
        <input required type="password" autoComplete="off" spellCheck={false} className={`${formStyles.input} ${formStyles.mono} ${touchable}`} value={token} readOnly={isBusy} onChange={(event) => begin(() => setToken(event.target.value))} />
      </Field>
      {found && (
        <div ref={resultRef} tabIndex={-1} role="group" aria-label="Whose token this is" data-testid="bot-messenger-check" className="space-y-2 rounded-lg border border-border p-3 text-sm text-foreground">
          <p className="text-xs text-muted-foreground">Nothing was changed yet. This token belongs to:</p>
          <p className="break-words font-medium">{plain(found.name)} ({plain(found.username)}) in {service}</p>
          <MessengerChecks checks={found.checks} />
          <p>{plain(found.hostLabel)} receives its messages. Only people whom you link can write to it, and only you approve what a bot wants to change.</p>
          {found.webhook && !isOther && !isTaken && (
            <>
              <p className="break-words text-warning-foreground">{service} sends the messages of this bot to {plain(found.webhook.host)} now. That program gets none any more when you connect it here.</p>
              <label className={`flex items-center gap-2 ${touchable}`}>
                <input type="checkbox" checked={isLetGo} onChange={(event) => { setIsLetGo(event.target.checked); setError(null); }} />
                Stop sending them to {plain(found.webhook.host)}
              </label>
            </>
          )}
          {isOther && <p role="alert" className="text-destructive">This is another bot than {plain(messenger.username)}. Connect it as a new one instead.</p>}
          {isTaken && <p role="alert" className="text-destructive">This bot is connected already. Open it under Connected accounts to give it a new token.</p>}
        </div>
      )}
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={`${formStyles.primaryButton} ${touchable}`} disabled={isBusy || isOther || isTaken}>{found === null ? (isBusy ? 'Checking…' : 'Check the token') : messenger ? 'Use this token' : 'Connect'}</button>
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
