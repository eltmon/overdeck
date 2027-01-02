/**
 * What a conversation that has not started yet waits for (PAN-8169): the server's line and at most
 * one button, or one for each account (PAN-8316). It stands above the composer, under the kept messages. The start itself needs no
 * click: the server goes on as soon as nothing is missing. `StartWaitSignIn` has the sign-in of the three accounts (PAN-8317).
 * Under a failed start stands what Overdeck saw and what the tool wrote last, as `spawn_error` has it (PAN-8476).
 */
import { useId, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { isSignInProgram, START_ACCOUNTS, type ConversationStartWait, type StartAccount, type StartWaitAction } from '@overdeck/contracts';

import { HOME_VIEW_FAILED } from '../../lib/homeView';
import { isNativeShell } from '../../lib/nativeShell';
import { useChooseAccount } from '../../lib/waitingStart';
import type { Conversation } from '../CommandDeck/ConversationList';
import { ACCOUNT_NAMES } from '../home/simple/simpleAccount';
import { toolAction } from '../home/setUpActions';
import { usePrerequisitesReport } from '../home/usePrerequisitesReport';
import { useSetupInstalls, type SetupInstallTarget } from '../home/useSetupInstalls';
import { useSetupTerminals, type SetupTerminal } from '../home/useSetupTerminals';
import { SettingsPathText } from '../settings-path/SettingsPathText';
import { ActionButton, ACTION_BUTTON } from './ActionButton';
import { resumeConversation } from './conversationResumeApi';
import { StartWaitSignIn } from './StartWaitSignIn';

function InstallButton({ target, label }: { target: SetupInstallTarget; label: string }) {
  const { targets, requestErrors, install } = useSetupInstalls();
  const running = targets?.[target]?.job.state === 'running';
  return <ActionButton label={running ? 'Installing…' : label} disabled={running} error={requestErrors[target]} onClick={() => install(target)} />;
}

function SignInButton({ terminal, label }: { terminal: SetupTerminal; label: string }) {
  const { errors, open } = useSetupTerminals();
  const error = errors[terminal];
  return <ActionButton label={label} error={error && `The sign-in could not be opened: ${error}`} onClick={() => open(terminal, label)} />;
}

function RetryButton({ conversation }: { conversation: Conversation }) {
  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: () => resumeConversation(conversation.name),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['conversations'] }),
    onError: (error: Error) => { toast.error(error.message, { duration: 8000 }); },
  });
  return <ActionButton label="Try again" disabled={retry.isPending} onClick={() => retry.mutate()} />;
}

/** PAN-8316: the accounts that work on this computer. Without an answer about them the server decides. */
function AccountButtons({ conversation }: { conversation: Conversation }) {
  const queryClient = useQueryClient();
  const report = usePrerequisitesReport();
  const choose = useChooseAccount();
  if (report.isPending) return null;
  const pick = (account: StartAccount) =>
    choose.mutate({ account, conversation: conversation.name }, { onSuccess: () => queryClient.invalidateQueries({ queryKey: ['conversations'] }) });
  return (
    <>
      {(report.data?.startAccount?.offered ?? START_ACCOUNTS).map((account) => (
        <ActionButton key={account} label={`Continue with ${ACCOUNT_NAMES[account]}`} disabled={choose.isPending} onClick={() => pick(account)} />
      ))}
      {choose.isError && <span className="basis-full break-words text-foreground">{HOME_VIEW_FAILED}</span>}
    </>
  );
}

function WaitAction({ conversation, action }: { conversation: Conversation; action: StartWaitAction }): ReactNode {
  if (action.kind === 'retry') return <RetryButton conversation={conversation} />;
  // The rest happens on the machine that runs the conversation, and in its desktop dashboard.
  if (conversation.origin === 'linked' || isNativeShell()) return null;
  if (action.kind === 'account') return <AccountButtons conversation={conversation} />;
  if (action.kind === 'settings') return <SettingsPathText text={action.path} />;
  if (action.kind === 'sign-in') return <SignInButton terminal={action.terminal as SetupTerminal} label={action.label} />;
  const step = toolAction(action.id);
  if (step?.kind === 'install') return <InstallButton target={step.target} label={step.button === 'setUp' ? 'Set up' : 'Install'} />;
  if (step?.kind === 'page') return <a className={ACTION_BUTTON} href={step.url} target="_blank" rel="noreferrer">Open the page</a>;
  return null;
}

function FailureDetails({ text }: { text: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = () => void Promise.resolve().then(() => navigator.clipboard.writeText(text))
    .then(() => setCopied(true), () => { toast.error('The details could not be copied. Select the text and copy it.'); });
  return (
    <>
      <button type="button" className={ACTION_BUTTON} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {open ? 'Hide details' : 'Show details'}
      </button>
      {open && <ActionButton label={copied ? 'Copied' : 'Copy details'} onClick={copy} />}
      <pre
        id={id}
        hidden={!open}
        tabIndex={0}
        aria-label="Details of the failed start"
        className="max-h-[240px] min-w-0 basis-full overflow-auto whitespace-pre-wrap rounded-sm border border-border bg-card p-[10px] font-mono text-xs text-foreground [overflow-wrap:anywhere]"
      >
        {text}
      </pre>
    </>
  );
}

export function StartWaitNotice({ conversation, wait }: { conversation: Conversation; wait: ConversationStartWait }) {
  const busy = wait.state === 'starting' || wait.state === 'working';
  const { action } = wait;
  const failed = wait.state === 'failed';
  const details = failed && conversation.spawnError !== wait.line ? conversation.spawnError : null;
  const program = action?.kind === 'sign-in' && isSignInProgram(action.terminal) && !isNativeShell() ? action.terminal : null;
  return (
    <div className="shrink-0 px-[16px] py-[4px]" role="status" data-testid="start-wait-notice" data-state={wait.state}>
      <div className="mx-auto flex max-w-[760px] flex-wrap items-center gap-x-[10px] gap-y-[4px] text-xs text-muted-foreground">
        {busy && <Loader2 size={12} className="shrink-0 animate-spin" aria-hidden />}
        {program && action?.kind === 'sign-in'
          ? <StartWaitSignIn conversation={conversation} program={program} label={action.label} line={wait.line} />
          : (
            <>
              <span className={`min-w-0 break-words ${failed ? 'text-foreground' : ''}`}>{wait.line}</span>
              {action && <WaitAction conversation={conversation} action={action} />}
              {details && <FailureDetails key={details} text={details} />}
            </>
          )}
      </div>
    </div>
  );
}
