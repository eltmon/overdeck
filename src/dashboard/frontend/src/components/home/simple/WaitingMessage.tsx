/**
 * WaitingMessage (PAN-8316): the first screen between Send and the moment the message goes out. The saved
 * sentence stands above what is missing. The line of the server, the message of an install job and the error
 * of a start name programs and commands, so none of them shows here. `SignInScreen` has the sign-in (PAN-8317).
 * Mockup: screens `account`, `none` and `parts` of `docs/design/pan-8158`.
 */
import type { ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { isSignInProgram, type SignInProgram, type StartWaitAction, type WaitingStart } from '@overdeck/contracts';
import { HOME_VIEW_FAILED } from '../../../lib/homeView';
import { useSignIn } from '../../../lib/signIn';
import { useChooseAccount, WAITING_START_QUERY_KEY } from '../../../lib/waitingStart';
import { resumeConversation } from '../../chat/conversationResumeApi';
import { toolAction } from '../setUpActions';
import { useSetupInstalls, type SetupInstallTarget } from '../useSetupInstalls';
import { useSetupTerminals, type SetupTerminal } from '../useSetupTerminals';
import { AccountQuestion } from './AccountQuestion';
import { partsToGet } from './helpSteps';
import { SIMPLE_BUTTON, SIMPLE_PRIMARY_BUTTON } from './simpleButtons';
import { SimpleHeading } from './SimpleHeading';
import { SignInScreen } from './SignInScreen';
import { SimpleTrouble } from './SimpleTrouble';
import { waitingScreen } from './waitingScreen';

interface PrimaryButton {
  label: string;
  busy?: boolean;
  failed?: boolean;
  onClick: () => void;
}

/** One primary button at most, and the way to another account while the message has not gone out. */
function Buttons({ waiting, primary }: { waiting: WaitingStart; primary?: PrimaryButton }) {
  const choose = useChooseAccount();
  return (
    <>
      <div className="flex flex-wrap items-center gap-2.5 empty:hidden">
        {primary && <button type="button" className={SIMPLE_PRIMARY_BUTTON} disabled={primary.busy} onClick={primary.onClick}>{primary.label}</button>}
        {waiting.canChangeAccount && (
          <button type="button" className={SIMPLE_BUTTON} disabled={choose.isPending} onClick={() => choose.mutate({ account: null, conversation: waiting.name })}>
            Use another account
          </button>
        )}
      </div>
      {(primary?.failed || choose.isError) && <p role="alert">{HOME_VIEW_FAILED}</p>}
    </>
  );
}

const PARTS_TITLE = 'Overdeck is still getting its parts';

function Parts({ waiting }: { waiting: WaitingStart }) {
  const { targets } = useSetupInstalls();
  const offline = Object.values(targets ?? {}).some(({ job }) => job.state === 'waiting' && job.reason === 'offline');
  return (
    <>
      <SimpleHeading key="parts">{PARTS_TITLE}</SimpleHeading>
      <p>Your message is safe. You don&apos;t have to do anything. Overdeck goes on by itself.</p>
      {offline && <p role="status">There is no internet connection right now.</p>}
      <div aria-hidden className="h-1 overflow-hidden rounded-sm bg-border">
        <div className="h-full w-2/5 bg-activity motion-safe:animate-[simple-bar_2.4s_ease-in-out_infinite]" />
      </div>
      <Buttons waiting={waiting} />
    </>
  );
}

function GetParts({ waiting, target }: { waiting: WaitingStart; target: SetupInstallTarget }) {
  const { targets, requestErrors, install } = useSetupInstalls();
  const wanted = [...new Set([target, ...partsToGet(targets)])];
  const costs = Object.values(targets ?? {}).some(({ job }) => job.state === 'waiting' && job.reason === 'low-data');
  return (
    <>
      <SimpleHeading key="get-parts">{PARTS_TITLE}</SimpleHeading>
      <p>{costs ? 'Your message is safe. This connection may cost money, so Overdeck waits.' : 'Your message is safe. Overdeck needs your OK to get them.'}</p>
      <Buttons
        waiting={waiting}
        primary={{
          label: 'Get them now',
          busy: targets?.[target]?.job.state === 'running',
          failed: wanted.some((part) => requestErrors[part]),
          onClick: () => wanted.forEach(install),
        }}
      />
    </>
  );
}

function SignIn({ waiting, program }: { waiting: WaitingStart; program: SignInProgram }) {
  const signIn = useSignIn({ program, conversation: waiting.name });
  const choose = useChooseAccount();
  const another = { busy: choose.isPending, failed: choose.isError, onClick: () => choose.mutate({ account: null, conversation: waiting.name }) };
  return <SignInScreen program={program} signIn={signIn} saved another={waiting.canChangeAccount ? another : undefined} />;
}

/** A program without one of the three accounts has only its window. */
function SignInWindow({ waiting, terminal }: { waiting: WaitingStart; terminal: SetupTerminal }) {
  const { errors, open } = useSetupTerminals();
  return (
    <>
      <SimpleHeading key="sign-in">Now sign in</SimpleHeading>
      <p>Your message goes out by itself when you are signed in.</p>
      <Buttons waiting={waiting} primary={{ label: 'Sign in', failed: errors[terminal] !== undefined, onClick: () => open(terminal, 'Sign in') }} />
    </>
  );
}

function Failed({ waiting }: { waiting: WaitingStart }) {
  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: () => resumeConversation(waiting.name),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: WAITING_START_QUERY_KEY }),
  });
  return (
    <>
      <SimpleHeading key="failed">This did not work, and it is not your fault</SimpleHeading>
      <p>{waiting.canChangeAccount
        ? 'Your message is saved.'
        : 'Overdeck cannot tell whether your message arrived. If you try again, it may arrive twice.'}</p>
      <Buttons waiting={waiting} primary={{ label: 'Try again', busy: retry.isPending, failed: retry.isError, onClick: () => retry.mutate() }} />
    </>
  );
}

function Stuck({ waiting, onShowEverything }: { waiting: WaitingStart; onShowEverything: () => void }) {
  return (
    <>
      <SimpleHeading key="stuck">Overdeck needs one more thing</SimpleHeading>
      <p>Your message is saved. Press Show everything to see what is missing.</p>
      <Buttons waiting={waiting} primary={{ label: 'Show everything', onClick: onShowEverything }} />
    </>
  );
}

/** Undefined: Overdeck does not install this program. */
function installTarget(action: StartWaitAction | null): SetupInstallTarget | undefined {
  const step = action?.kind === 'tool' ? toolAction(action.id) : undefined;
  return step?.kind === 'install' ? step.target : undefined;
}

export function WaitingMessage({ waiting, onShowEverything }: { waiting: WaitingStart; onShowEverything: () => void }) {
  const { targets } = useSetupInstalls();
  const { action } = waiting.wait;
  const stuck = <Stuck waiting={waiting} onShowEverything={onShowEverything} />;

  const state = (): ReactNode => {
    switch (waitingScreen(waiting.wait)) {
      case 'account': return <AccountQuestion conversation={waiting.name} />;
      case 'parts': return <Parts waiting={waiting} />;
      case 'get-parts': {
        const target = installTarget(action);
        return target && !targets?.[target]?.block ? <GetParts waiting={waiting} target={target} /> : stuck;
      }
      case 'sign-in': {
        if (action?.kind !== 'sign-in') return stuck;
        const { terminal } = action;
        return isSignInProgram(terminal) ? <SignIn waiting={waiting} program={terminal} /> : <SignInWindow waiting={waiting} terminal={terminal as SetupTerminal} />;
      }
      case 'failed': return <Failed waiting={waiting} />;
      case 'stuck': return stuck;
      case 'on-its-way': return <p role="status" className="text-muted-foreground">One moment. Overdeck is getting ready.</p>;
    }
  };

  return (
    <>
      <p className="max-w-full self-start rounded-[10px] border border-border bg-card px-3.5 py-2.5 [overflow-wrap:anywhere]">
        <span className="line-clamp-6 whitespace-pre-line">{waiting.text}</span>
        <span className="block text-sm text-muted-foreground">Your message is saved</span>
      </p>
      {state()}
      <SimpleTrouble />
    </>
  );
}
