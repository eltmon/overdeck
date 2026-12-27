/**
 * PAN-7429: above the composer while Codex messages wait since an expired
 * sign-in and a newer sign-in exists. The button continues them with one empty
 * turn; no message is sent again.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Conversation } from '../CommandDeck/ConversationList';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { continueAfterSignIn } from './conversationResumeApi';

const BUTTON = 'rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-[12px] hover:bg-accent';

type SignInRun = NonNullable<NonNullable<Conversation['providerError']>['signInRun']>;

function noticeText(run: SignInRun): string {
  if (run.workMayHaveBegun) return 'Codex is signed in again. The stopped turn may have done some work, so it was not continued.';
  if (run.messageCount === 1) return 'Codex is signed in again. One message has no answer yet.';
  return 'Codex is signed in again. Your last messages have no answer yet.';
}

function WaitingNotice({ name, run }: { name: string; run: SignInRun }) {
  const queryClient = useQueryClient();
  const resume = useMutation({
    mutationFn: () => continueAfterSignIn(name),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['conversations'] }); },
  });
  if (resume.isSuccess) return null;
  return (
    <div className={styles.composerBox} role="status" data-testid="sign-in-resume-notice">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 text-[13px]">
        <p className="text-muted-foreground">{noticeText(run)}</p>
        <button type="button" className={BUTTON} onClick={() => resume.mutate()} disabled={resume.isPending}>
          {resume.isPending ? 'Continuing…' : 'Continue'}
        </button>
        {resume.error && <p className="w-full text-destructive">{resume.error.message}</p>}
      </div>
    </div>
  );
}

export function SignInResumeNotice({ conversation }: { conversation: Conversation }) {
  const error = conversation.providerError;
  if (!error?.signInRun) return null;
  // A new failure is a new notice: the key drops the state of the last press.
  return <WaitingNotice key={`${conversation.name} ${error.at}`} name={conversation.name} run={error.signInRun} />;
}
