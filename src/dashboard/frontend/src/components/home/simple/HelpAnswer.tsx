/**
 * HelpAnswer (PAN-8315): what Overdeck itself answers to a call for help. No AI takes part, because
 * nobody may be signed in yet. While a sign-in runs, `SignInScreen` takes the place of the steps (PAN-8317). "Choose your account" opens the same question as a message that waits
 * (PAN-8316). The steps come from `helpSteps.ts`. The reasons that a job or a sign-in
 * window gives can hold commands, so none of them shows here.
 */
import { useState } from 'react';
import { isSignInProgram } from '@overdeck/contracts';
import { useGetSetUpReport } from '../GetSetUpCard';
import type { CodingAgentStatus } from '../setUpReport';
import { useSetupInstalls, type SetupInstallTarget } from '../useSetupInstalls';
import { useSetupTerminals, useSetupWatch, type SetupTerminal } from '../useSetupTerminals';
import { HOME_VIEW_FAILED, useSetHomeView } from '../../../lib/homeView';
import { useSignIn } from '../../../lib/signIn';
import { AccountQuestion } from './AccountQuestion';
import { helpSteps, JOB_WAITS, partsToGet } from './helpSteps';
import { accountState, signInLabel } from './simpleAccount';
import { SIMPLE_BUTTON, SIMPLE_PRIMARY_BUTTON } from './simpleButtons';
import { SimpleHeading } from './SimpleHeading';
import { SignInScreen } from './SignInScreen';
import { SimpleTrouble } from './SimpleTrouble';

/** The programs that Overdeck has a sign-in window for, and those that it can get by itself, by `prerequisiteId`. */
const WINDOWS: readonly string[] = ['claude', 'codex', 'grok', 'agy', 'pi'] satisfies SetupTerminal[];
const INSTALLS: readonly string[] = ['claude', 'codex', 'pi', 'opencode', 'agy'] satisfies SetupInstallTarget[];

const GETS_IT = 'Overdeck gets what your account needs. This takes a minute.';

interface AccountButton {
  label: string;
  busy?: boolean;
  message?: string;
  onClick: () => void;
}

export function HelpAnswer({ asked, onBack }: { asked: string; onBack: () => void }) {
  const { report } = useGetSetUpReport();
  const { targets, starting, requestErrors, install } = useSetupInstalls();
  const terminals = useSetupTerminals();
  const setHomeView = useSetHomeView();
  const { steps, next } = helpSteps({ report, targets, starting });
  const { program: first, signedIn, asks } = accountState(report);
  const [choosing, setChoosing] = useState(false);

  // What the sign-in without a window needs: a program that is here, and that has a sign-in of its own.
  const id = first?.prerequisiteId;
  const canSignIn = !signedIn && !asks && first?.installed === true && first.signInCommands.length > 0;
  const program = canSignIn && isSignInProgram(id) ? id : null;
  const signIn = useSignIn(program && { program });
  const run = signIn.state?.run;
  // The steps show again when the check has seen the sign-in.
  useSetupWatch(program && run?.state === 'ended' ? { id: program } : program && signIn.windowUntil ? { id: program, until: signIn.windowUntil } : null);

  const showEverything = () => setHomeView.mutate('everything');
  const everything: AccountButton = { label: 'Show everything', busy: setHomeView.isPending, onClick: showEverything };

  const accountButton = (agent: CodingAgentStatus | undefined): AccountButton => {
    const id = agent?.prerequisiteId ?? '';
    const label = signInLabel(agent);
    if (program) return { label, busy: signIn.busy, message: signIn.failed ? HOME_VIEW_FAILED : undefined, onClick: () => signIn.act('start') };
    if (!agent || !WINDOWS.includes(id)) return everything;
    if (agent.installed) {
      const terminal = id as SetupTerminal;
      // Without a sign-in of its own the program needs a key, and that is in the settings.
      if (agent.signInCommands.length === 0) return everything;
      return {
        label,
        message: terminals.errors[terminal] && HOME_VIEW_FAILED,
        onClick: () => terminals.open(terminal, label),
      };
    }
    const target = id as SetupInstallTarget;
    if (!INSTALLS.includes(id) || targets?.[target]?.block) return everything;
    const job = targets?.[target]?.job;
    const get = () => install(target);
    if (job?.state === 'running') return { label, busy: true, message: GETS_IT, onClick: get };
    if (job?.state === 'waiting') return { label, message: `${JOB_WAITS[job.reason]}.`, onClick: get };
    return { label, message: job?.state === 'failed' || requestErrors[target] ? HOME_VIEW_FAILED : undefined, onClick: get };
  };
  const button: AccountButton = next === 'make'
    ? { label: 'Say what you want to make', onClick: onBack }
    : asks ? { label: 'Choose your account', onClick: () => setChoosing(true) } : accountButton(first);
  const message = setHomeView.isError ? HOME_VIEW_FAILED : button.message;

  if (choosing) {
    const close = () => setChoosing(false);
    return (
      <>
        <AccountQuestion onChosen={close} onBack={close} />
        <SimpleTrouble />
      </>
    );
  }

  const said = <p className="max-w-full self-start rounded-[10px] border border-border bg-card px-3.5 py-2.5 [overflow-wrap:anywhere]">{asked}</p>;
  if (program && run) {
    const another = { busy: false, failed: false, onClick: () => { signIn.act('stop'); setChoosing(true); } };
    return (
      <>
        {said}
        <SignInScreen program={program} signIn={signIn} saved={false} another={another} />
        <SimpleTrouble />
      </>
    );
  }

  return (
    <>
      {said}
      <SimpleHeading>Yes. I am already doing it.</SimpleHeading>
      <p>You don&apos;t have to install anything. This is where we are:</p>
      <ul className="rounded-md border border-border bg-card">
        {steps.map(({ label, state, button: action }) => (
          <li key={label} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border px-4 py-[11px] first:border-t-0">
            <span>{label}</span>
            <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
              {state}
              {action && (
                <button
                  type="button"
                  className={SIMPLE_BUTTON}
                  onClick={() => {
                    if (action.does === 'everything') showEverything();
                    else for (const part of partsToGet(targets)) install(part);
                  }}
                >
                  {action.label}
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
      <SimpleTrouble stepsShown />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button type="button" className={SIMPLE_PRIMARY_BUTTON} disabled={button.busy} onClick={button.onClick}>{button.label}</button>
        {next === 'account' && report?.startAccount?.account && <button type="button" className={SIMPLE_BUTTON} onClick={() => setChoosing(true)}>Use another account</button>}
        {next === 'account' && <button type="button" className={SIMPLE_BUTTON} onClick={onBack}>Go back</button>}
        {message && <p role="status">{message}</p>}
      </div>
    </>
  );
}
