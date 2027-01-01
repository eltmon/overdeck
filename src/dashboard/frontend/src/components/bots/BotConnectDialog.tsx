/**
 * PAN-6218 WI-6: the one dialog the Bots page opens, from the flow store's `dialog`.
 *
 * - `consent`: what Connect turns on for a hosted bot (Public MCP, an address through
 *   overdeck.ai) and how to turn it off. Confirming runs `turnOnAndConnect`; everything after
 *   that shows in the bot's row (FR-4).
 * - `sign-in`: the machine is not signed in to overdeck.ai; leads with that and offers the
 *   account card's sign-in (FR-9, D-2). It closes itself once the machine is signed in.
 * - `get-address`: no relay add-on; leads with that, links the account page (no prices, D-6) and,
 *   except for Claude, offers Tailscale Funnel in Settings → Anywhere (D-7).
 *
 * Built on the shared Modal, which traps focus and returns it to the row's button (NFR-1).
 */
import { useEffect, useRef, type FormEvent } from 'react';

import { openSettingsSection } from '../../lib/settingsSection';
import { SignInArea } from '../Settings/anywhere/AccountCard';
import { type AccountView, plansUrl } from '../Settings/anywhere/accountApi';
import { BOT_PLATFORMS, type BotPlatform } from '../Settings/anywhere/botSnippets';
import { openInApp } from '../analytics/AppLink';
import { SERVED_HREF } from '../Agents/directory/serve-grants';
import { SettingsPath } from '../settings-path/SettingsPath';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';
import { appName, BOT_ROW_KIND, type MachineFacts } from './botModel';
import { useBotsFlowStore } from './botsFlowStore';
import { LocalchatConnectHint } from './localchat-health';
import { goToBots } from './managedBotChatsApi';

function labelOf(platform: BotPlatform): string {
  return BOT_PLATFORMS.find((entry) => entry.id === platform)?.label ?? platform;
}

export interface BotConnectDialogProps {
  facts: MachineFacts;
  account: AccountView | null;
  /** False until the machine's queries have loaded; the consent confirm waits for it. */
  ready?: boolean;
}

export function BotConnectDialog({ facts, account, ready = true }: BotConnectDialogProps) {
  const dialog = useBotsFlowStore((state) => state.dialog);
  const closeDialog = useBotsFlowStore((state) => state.closeDialog);
  const turnOnAndConnect = useBotsFlowStore((state) => state.turnOnAndConnect);
  const primaryRef = useRef<HTMLButtonElement & HTMLAnchorElement>(null);

  // The primary action takes focus after the Modal has placed its own. One frame later, because
  // under StrictMode the Modal's focus effect runs, cleans up and runs again after this one.
  useEffect(() => {
    const frame = requestAnimationFrame(() => primaryRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [dialog?.platform, dialog?.kind]);

  // A sign-in finished while the dialog was open: nothing is left to ask.
  useEffect(() => {
    if (dialog?.kind === 'sign-in' && facts.signedIn) closeDialog();
  }, [dialog, facts.signedIn, closeDialog]);

  if (!dialog) return null;
  const { platform, kind } = dialog;
  const label = labelOf(platform);

  if (kind === 'consent') {
    const publicMcpOn = facts.publicMcp?.enabled === true;
    const relayOn = facts.relay?.enabled === true;
    const submit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!ready) return;
      void turnOnAndConnect(platform, facts);
    };
    return (
      <Modal
        title={`Connect ${label}`}
        size="narrow"
        onClose={closeDialog}
        onSubmit={submit}
        footer={
          <>
            <button type="button" className={formStyles.button} onClick={closeDialog}>
              Cancel
            </button>
            <button ref={primaryRef} type="submit" className={formStyles.primaryButton} disabled={!ready}>
              Turn on and connect
            </button>
          </>
        }
      >
        <div className={formStyles.content} data-testid="bot-connect-consent">
          <p className={formStyles.text}>
            {label} runs on its vendor&apos;s servers, so it needs a public address for this machine. Overdeck will do this for you:
          </p>
          <ol className="mt-3 space-y-3">
            <ConsentStep n={1} title="Turn on Public MCP" alreadyOn={publicMcpOn}>
              Opens this machine&apos;s MCP address to the internet. Only a sign-in that you approve can use it.
            </ConsentStep>
            <ConsentStep n={2} title="Get this machine an address through overdeck.ai" alreadyOn={relayOn}>
              At this machine&apos;s own address the relay passes encrypted traffic and cannot read it.
            </ConsentStep>
          </ol>
          <p className={`${formStyles.hint} mt-3`}>You can turn both off at any time, on the Bots page or in <SettingsPath to="anywhere" onNavigate={closeDialog} />.</p>
          <p className={`${formStyles.hint} mt-3`}>
            This lets {label} work with this machine. To let another agent only ask one of your bots, <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => { closeDialog(); openInApp(SERVED_HREF); }}>publish that bot</button> instead.
          </p>
          <p className={`${formStyles.hint} mt-3`}>
            To let people ask one of your bots from Slack, Google Chat, GitHub, Linear, Telegram or Discord, <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => { closeDialog(); goToBots({ view: 'accounts' }); }}>connect it to that account</button>. That needs no public address.
          </p>
          <p className={`${formStyles.hint} mt-3`}>
            To let one of your bots work with Google, an app of Composio or an MCP server, <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => { closeDialog(); goToBots({}); }}>choose the bot</button>, then Memory and tools, Accounts and apps.
          </p>
          <LocalchatConnectHint onOpen={() => { closeDialog(); goToBots({ view: 'accounts', messenger: 'new' }); }} />
        </div>
      </Modal>
    );
  }

  if (kind === 'sign-in') {
    const reason =
      BOT_ROW_KIND[platform] === 'shell'
        ? `${label} reaches this machine through your overdeck.ai account.`
        : `The public address that ${appName(platform)} needs comes from your overdeck.ai account.`;
    return (
      <Modal
        title={`Sign in to connect ${label}`}
        size="narrow"
        onClose={closeDialog}
        footer={
          <button type="button" className={formStyles.button} onClick={closeDialog}>
            Cancel
          </button>
        }
      >
        <div className={`${formStyles.content} space-y-3`} data-testid="bot-connect-sign-in">
          <p className={formStyles.text}>
            <span className="font-medium">This machine is not signed in to overdeck.ai.</span> {reason}
          </p>
          {account && <SignInArea account={account} />}
        </div>
      </Modal>
    );
  }

  const offerFunnel = platform !== 'claude';
  return (
    <Modal
      title={`${label} needs a public address`}
      size="narrow"
      onClose={closeDialog}
      footer={
        <>
          <button type="button" className={formStyles.button} onClick={closeDialog}>
            Cancel
          </button>
          {offerFunnel && (
            <button
              type="button"
              className={formStyles.button}
              onClick={() => {
                closeDialog();
                openSettingsSection('anywhere');
              }}
            >
              Use Tailscale Funnel
            </button>
          )}
          {facts.manageUrl && (
            <a ref={primaryRef} href={plansUrl(facts.manageUrl)} target="_blank" rel="noreferrer" className={formStyles.primaryButton}>
              See the add-on
            </a>
          )}
        </>
      }
    >
      <div className={formStyles.content} data-testid="bot-connect-get-address">
        <p className={formStyles.text}>
          <span className="font-medium">This machine has no public address yet.</span> The overdeck.ai relay add-on gives it one.
          {offerFunnel && ' If you use Tailscale, Tailscale Funnel does the same.'}
        </p>
      </div>
    </Modal>
  );
}

function ConsentStep({ n, title, alreadyOn, children }: { n: number; title: string; alreadyOn: boolean; children: string }) {
  return (
    <li className="flex items-start gap-3">
      <span aria-hidden="true" className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border text-xs text-muted-foreground">
        {n}
      </span>
      <span>
        <span className={formStyles.choiceTitle}>
          {title}
          {alreadyOn && <span className="text-muted-foreground"> (already on)</span>}
        </span>
        <span className={`${formStyles.hint} block`}>{children}</span>
      </span>
    </li>
  );
}
