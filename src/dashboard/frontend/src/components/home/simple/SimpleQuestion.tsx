/**
 * PAN-8319 (D-17): what the AI asks, in its place in the conversation, and no window over it. What a person allows is
 * shown in full before the buttons. A question that only the program's own window can take leads to the full view.
 */
import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { HOME_VIEW_FAILED } from '../../../lib/homeView';
import { LatePermissionNotConfirmed } from '../../../lib/latePermission';
import { useHoldPopups } from '../../../lib/loop/loopPopupHold';
import { reportAnswerError, useAnswerErrors } from '../../../lib/needsYou/answerErrors';
import { usePermissionDismissals } from '../../../lib/permissionDismissals';
import {
  permissionPromptView, terminalPermissionKey, type TerminalPendingPermission, type TerminalPermissionChoice,
} from '../../../lib/permissionPromptView';
import type { PendingInputSubject } from '../../../lib/store';
import { respondToTerminalPermission } from '../../../lib/terminalPermissionAnswer';
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { useConversationPendingInputRows, usePendingInputSubjects } from '../../../lib/useDecisions';
import type { Conversation } from '../../CommandDeck/conversation-types';
import { ChatMarkdown } from '../../chat/ChatMarkdown';
import { PermissionAnswer, PlanAnswer, queueItemKind } from '../../needsYou/DecisionAnswer';
import { PendingQuestionForm } from '../../needsYou/PendingQuestionForm';
import { SIMPLE_BUTTON, SIMPLE_PRIMARY_BUTTON } from './simpleButtons';

export type WaitingQuestion =
  | { kind: 'question' | 'plan' | 'request'; subject: PendingInputSubject }
  | { kind: 'permission'; permission: TerminalPendingPermission }
  | { kind: 'other' };

/** What waits for the person now. An answer on its way waits no more. The windows of this conversation stay closed. */
export function useWaitingQuestion({ name, needsTerminal }: Pick<Conversation, 'name' | 'needsTerminal'>): WaitingQuestion | null {
  useHoldPopups([name]);
  const subject = usePendingInputSubjects().find(({ agentId }) => agentId === name);
  const permission = useConversationPendingInputRows().find((row) => row.name === name)?.pendingPermission;
  const dismissed = usePermissionDismissals((state) => state.keys);
  const answered = useAskUserQuestionUiStore((state) => state.answeredToolUseIds);
  const resolved = useAskUserQuestionUiStore((state) => state.resolvedPlanToolUseIds);

  if (permission && !dismissed.has(terminalPermissionKey(name, permission))) {
    return permissionPromptView(permission) === 'inline' ? { kind: 'permission', permission } : { kind: 'other' };
  }
  const kind = subject && queueItemKind({ subject });
  if (subject && kind === 'question') return answered.has(subject.pendingAskUserQuestion!.toolUseId) ? null : { kind, subject };
  if (subject && kind === 'plan') return resolved.has(subject.pendingProposedPlan!.toolUseId) ? null : { kind, subject };
  if (subject && kind === 'permission') return { kind: 'request', subject };
  // The end of a turn is no question, and a dismissed request is none any more.
  const others = subject?.kinds.some((entry) => entry !== 'agentTurnEnded' && !(permission && entry === 'permissionRequest'));
  return others || needsTerminal ? { kind: 'other' } : null;
}

const CHOICES: Record<TerminalPermissionChoice, string> = {
  'allow-once': 'Allow once',
  'allow-always': 'Allow always',
  deny: 'Do not allow',
};

function PermissionQuestion({ name, permission }: { name: string; permission: TerminalPendingPermission }) {
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useId();
  const always = permission.options.find(({ choice }) => choice === 'allow-always');

  const answer = async (choice: TerminalPermissionChoice) => {
    setSending(true);
    setFailed(false);
    try {
      const { ok, code } = await respondToTerminalPermission(name, permission.signature!, choice);
      setSent(ok);
      // A request that has changed is shown anew below.
      setFailed(!ok && code !== 'prompt-changed' && code !== 'prompt-gone');
    } catch (error) {
      setFailed(!(error instanceof LatePermissionNotConfirmed));
    }
    setSending(false);
    void queryClient.invalidateQueries({ queryKey: ['conv-ask-user-question'] });
  };

  return (
    <>
      <p>The AI asks if it may do this:</p>
      <div id={request} className="flex flex-col gap-2.5">
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background px-3 py-2 font-mono text-sm [overflow-wrap:anywhere]">
          {permission.detailLines.join('\n')}
        </pre>
        {permission.reason && <p className="text-warning-foreground">{permission.reason}</p>}
      </div>
      {always && <p className="text-sm text-muted-foreground">“Allow always” means: {always.label}</p>}
      <div className="flex flex-wrap gap-2.5">
        {permission.options.map(({ choice }) => (
          <button
            key={choice}
            type="button"
            aria-describedby={request}
            className={choice === 'allow-once' ? SIMPLE_PRIMARY_BUTTON : SIMPLE_BUTTON}
            disabled={sending || sent}
            onClick={() => void answer(choice)}
          >
            {CHOICES[choice]}
          </button>
        ))}
      </div>
      {failed && <p role="alert">{HOME_VIEW_FAILED}</p>}
    </>
  );
}

/** The shared forms are made for dense cards: here their text and buttons have the size of this page. */
const ROOMY = '[&_button]:min-h-10 max-[820px]:[&_button]:min-h-11 [&_button]:text-[15px] [&_input]:min-h-10 max-[820px]:[&_input]:min-h-11 [&_input]:text-[15px] [&_p]:text-[15px]';

interface SimpleQuestionProps {
  conversation: Conversation;
  question: WaitingQuestion;
  everything: { show: () => void; isPending: boolean };
}

export function SimpleQuestion({ conversation: { name, cwd, harness }, question, everything }: SimpleQuestionProps) {
  const asked = question.kind === 'question' ? question.subject.pendingAskUserQuestion : undefined;
  const failed = useAnswerErrors((state) => asked !== undefined && state.errors[asked.toolUseId] !== undefined);
  return (
    <section
      role="group"
      aria-label="The AI asks you something"
      data-component="simple-question"
      className="flex flex-col gap-3 rounded-[10px] border border-border bg-card px-4 py-3.5"
    >
      {asked && question.kind === 'question' && (
        <>
          <p className="font-medium [overflow-wrap:anywhere]">{asked.questions[0]?.question}</p>
          <div className={ROOMY}>
            <PendingQuestionForm
              key={asked.toolUseId}
              target={{ kind: question.subject.source === 'agent' ? 'agent' : 'conv', id: name, harness: harness ?? null }}
              pending={asked}
              error={failed ? HOME_VIEW_FAILED : undefined}
              onError={reportAnswerError}
              density="desk"
              keyHints={false}
            />
          </div>
        </>
      )}
      {question.kind === 'plan' && (
        <>
          <p className="font-medium">The AI wants to do this:</p>
          <div className="[overflow-wrap:anywhere]">
            <ChatMarkdown text={question.subject.pendingProposedPlan!.plan} cwd={cwd} ownerConversation={name} />
          </div>
          <div className={ROOMY}>
            <PlanAnswer key={question.subject.pendingProposedPlan!.toolUseId} subject={question.subject} keyHints={false} />
          </div>
        </>
      )}
      {question.kind === 'request' && (
        <>
          <p>The AI asks if it may do this:</p>
          <div className={ROOMY}><PermissionAnswer key={question.subject.permissionRequestIds[0]} subject={question.subject} keyHints={false} /></div>
        </>
      )}
      {question.kind === 'permission' && <PermissionQuestion key={terminalPermissionKey(name, question.permission)} name={name} permission={question.permission} />}
      {question.kind === 'other' && (
        <>
          <p>The AI needs an answer that this page cannot show.</p>
          <div><button type="button" className={SIMPLE_BUTTON} disabled={everything.isPending} onClick={everything.show}>Show everything</button></div>
        </>
      )}
    </section>
  );
}
