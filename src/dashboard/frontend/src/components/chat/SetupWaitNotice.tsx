/**
 * PAN-8132: what a conversation waits for before it starts, and the button that moves it on. The
 * server looks again every few seconds and sends the kept message by itself, so nothing here sends.
 */
import { useSetupInstalls, type SetupInstallTarget } from '../home/useSetupInstalls';
import { useSetupTerminals } from '../home/useSetupTerminals';
import type { SetupWait } from '../CommandDeck/conversation-types';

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

function SignInLine({ name }: { name: string }) {
  const { errors, open } = useSetupTerminals();
  return (
    <>
      <span>Sign in to {name} to go on. Your message is kept and sent after that.</span>
      <button type="button" className={BUTTON} onClick={() => open('claude', name)}>Sign in</button>
      {errors.claude && <div role="alert" className="mt-[4px] break-words text-foreground">{errors.claude}</div>}
    </>
  );
}

export function SetupWaitNotice({ wait: { blocker, agent } }: { wait: SetupWait }) {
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
  if (blocker === 'sign-in') return <SignInLine name={name} />;
  return <InstallLine text={`${name} is not installed yet. Your message is kept and sent when it is.`} button={`Install ${name}`} targets={[agent]} />;
}
