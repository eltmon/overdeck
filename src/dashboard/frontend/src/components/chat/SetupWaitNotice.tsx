/**
 * PAN-8132: what a conversation waits for before it starts, and the button that moves it on. The
 * server looks again every few seconds and sends the kept message by itself, so nothing here sends.
 */
import { useMutation } from '@tanstack/react-query';
import { useSetupInstalls, type SetupInstallTarget } from '../home/useSetupInstalls';
import { useSetupTerminals } from '../home/useSetupTerminals';
import type { SetupWait } from '../CommandDeck/conversation-types';
import { startWithoutSignIn } from './conversationResumeApi';

const BUTTON = 'ml-[8px] rounded-sm border border-border bg-card px-[8px] py-[2px] text-xs font-medium text-foreground hover:bg-card-2';
const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi', opencode: 'OpenCode' } as const;

function InstallLine({ text, button, targets }: { text: string; button: string; targets: readonly SetupInstallTarget[] }) {
  const { targets: statuses, requestErrors, install } = useSetupInstalls();
  const jobs = targets.map((target) => statuses?.[target]?.job);
  const running = jobs.find((job) => job?.state === 'running');
  const failed = jobs.find((job) => job?.state === 'failed');
  const offline = jobs.some((job) => job?.state === 'waiting' && job.reason === 'offline');
  const problem = targets.map((target) => requestErrors[target]).find(Boolean)
    ?? (failed?.state === 'failed' ? failed.message : offline ? 'There is no network.' : null);
  return (
    <>
      <span>{text}</span>
      {running
        ? <span className="ml-[8px]">Installing…</span>
        : <button type="button" className={BUTTON} onClick={() => targets.forEach(install)}>{button}</button>}
      {!running && problem && <div role="alert" className="mt-[4px] break-words text-foreground">{problem}</div>}
    </>
  );
}

/** Start anyway is for a sign-in that Overdeck cannot see, such as a token that only the user's shell file sets. */
function SignInLine({ name, conversationName }: { name: string; conversationName: string }) {
  const { errors, open } = useSetupTerminals();
  const start = useMutation({ mutationFn: () => startWithoutSignIn(conversationName) });
  const problem = errors.claude ?? start.error?.message;
  return (
    <>
      <span>Sign in to {name} to go on. Your message is kept and sent after that.</span>
      <button type="button" className={BUTTON} onClick={() => open('claude', name)}>Sign in</button>
      <button type="button" className={BUTTON} disabled={start.isPending || start.isSuccess} onClick={() => start.mutate()}>
        {start.isPending || start.isSuccess ? 'Starting…' : 'Start anyway'}
      </button>
      {problem && <div role="alert" className="mt-[4px] break-words text-foreground">{problem}</div>}
    </>
  );
}

export function SetupWaitNotice({ wait: { blocker, agent }, conversationName }: { wait: SetupWait; conversationName: string }) {
  if (blocker === 'tools' || !agent) {
    return (
      <InstallLine
        text="Overdeck is still setting up. Your message is kept and sent when that is done."
        button="Try again"
        targets={['tools', 'herdr']}
      />
    );
  }
  const name = AGENT_NAME[agent];
  if (blocker === 'sign-in') return <SignInLine name={name} conversationName={conversationName} />;
  return <InstallLine text={`${name} is not installed yet. Your message is kept and sent when it is.`} button={`Install ${name}`} targets={[agent]} />;
}
