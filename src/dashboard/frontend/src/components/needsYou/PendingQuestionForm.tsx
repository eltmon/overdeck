/**
 * PendingQuestionForm — the one AskUserQuestion answer form shared by the
 * phone Needs-you card (`density="phone"`, PAN-2355) and the Loop page's
 * Queue column (`density="desk"`, PAN-6143 D-8).
 *
 * The answer goes through `pendingInputAnswer.ts`, the same transports the
 * desktop dialog uses, so an agent, a pi conversation, any other conversation
 * and a Codex approval each reach their own endpoint. Typed text replaces the
 * selected options; a Codex approval has no typed answer. In `desk` density a
 * `multiSelect` question takes several choices (PAN-8026).
 */
import { useEffect, useRef, useState } from 'react';
import type { Decision } from '../../lib/useDecisions';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useAnswerDrafts } from '../../lib/needsYou/answerDrafts';
import { buildPendingAnswerRequest, postPendingAnswer, type PendingAnswerTarget } from '../../lib/pendingInputAnswer';
import { RowButton } from '../home/sheet/RowButton';

export type PendingQuestion = NonNullable<Decision['pendingAskUserQuestion']>;

export interface PendingQuestionFormProps {
  target: { kind: 'agent' | 'conv'; id: string; harness?: string | null };
  pending: PendingQuestion;
  /** Held by the list: marking the question answered unmounts this form until a failure un-marks it. */
  error: string | undefined;
  onError: (toolUseId: string, message: string | undefined) => void;
  density: 'phone' | 'desk';
  /** Desk only: an option of question 0 chosen by a digit key. A new nonce applies it. */
  pick?: { optionIndex: number; nonce: number } | null;
  /** Desk only: focus the typed-answer box when this nonce changes. */
  focusReplyNonce?: number;
  /** Desk only: send when this nonce changes; calls `onCannotSend` when the answer is incomplete. */
  sendNonce?: number;
  onCannotSend?: () => void;
  /** Desk only: false drops the "(R)" key-hint from the typed-answer placeholder (e.g. the Board, which has no R shortcut). Default true. */
  keyHints?: boolean;
}

export function PendingQuestionForm({
  target,
  pending,
  error,
  onError,
  density,
  pick,
  focusReplyNonce,
  sendNonce,
  onCannotSend,
  keyHints = true,
}: PendingQuestionFormProps) {
  const markAnswered = useAskUserQuestionUiStore((s) => s.markAnswered);
  const unmarkAnswered = useAskUserQuestionUiStore((s) => s.unmarkAnswered);
  const answerArrived = useAskUserQuestionUiStore((s) => s.answerArrived);
  const { questions, toolUseId } = pending;
  const isCodexApproval = toolUseId.startsWith('codex-approval:');
  const draft = useAnswerDrafts((s) => s.questions[toolUseId]);
  const setQuestionDraft = useAnswerDrafts((s) => s.setQuestion);
  const clearDraft = useAnswerDrafts((s) => s.clear);
  const [chosen, setChosen] = useState<string[][]>(() => draft?.chosen ?? questions.map(() => []));
  // The last pick applied to question 0. A pick that was already there at
  // mount was meant for another row, so it counts as applied.
  const [appliedPick, setAppliedPick] = useState<number | null>(() => pick?.nonce ?? null);
  // PAN-6511 (CodeRabbit): a restored draft with typed text must show it —
  // on the phone, `typing` controls whether that text or the picker shows.
  const [typing, setTyping] = useState(() => (draft?.customText ?? '').length > 0);
  const [customText, setCustomText] = useState(() => draft?.customText ?? '');
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const handledFocus = useRef(focusReplyNonce);
  const handledSend = useRef(sendNonce);

  const several = (qIdx: number): boolean => density === 'desk' && questions[qIdx]?.multiSelect === true;
  const withChoice = (qIdx: number, label: string): string[][] => chosen.map((labels, i) => {
    if (i !== qIdx) return labels;
    if (!several(qIdx)) return [label];
    return labels.includes(label) ? labels.filter((l) => l !== label) : [...labels, label];
  });
  if (pick && pick.nonce !== appliedPick) {
    setAppliedPick(pick.nonce);
    const label = questions[0]?.options[pick.optionIndex]?.label;
    if (label !== undefined) setChosen(withChoice(0, label));
  }
  // Several labels go in the order of the options, as in the question window.
  const answers = questions.map((q, i) => q.options.map((o) => o.label).filter((label) => chosen[i]?.includes(label)).join(', '));

  const custom = customText.trim();
  const allSelected = answers.every((s) => s.length > 0);
  const canSend = !sending && (custom.length > 0 || allSelected);

  useEffect(() => {
    setQuestionDraft(toolUseId, { chosen, customText });
  }, [chosen, customText, toolUseId, setQuestionDraft]);

  const choose = (qIdx: number, label: string) => {
    setChosen(withChoice(qIdx, label));
    setCustomText('');
  };

  const send = async () => {
    if (!canSend) return;
    const answerTarget: PendingAnswerTarget = {
      kind: target.kind,
      id: target.id,
      // Typed text replaces the selection, as in the desktop dialog.
      answers: custom.length > 0 ? [custom] : answers,
      questions,
      harness: target.harness,
      toolUseId,
    };
    const request = buildPendingAnswerRequest(answerTarget);
    if ('error' in request) {
      onError(toolUseId, request.error);
      return;
    }
    onError(toolUseId, undefined);
    setSending(true);
    markAnswered(toolUseId);
    try {
      await postPendingAnswer(request, 'Failed to deliver answer');
      clearDraft(toolUseId);
      answerArrived(toolUseId);
    } catch (err) {
      onError(toolUseId, err instanceof Error ? err.message : String(err));
      setSending(false);
      unmarkAnswered(toolUseId);
    }
  };

  useEffect(() => {
    if (focusReplyNonce === undefined || handledFocus.current === focusReplyNonce) return;
    handledFocus.current = focusReplyNonce;
    inputRef.current?.focus();
  }, [focusReplyNonce]);

  useEffect(() => {
    if (sendNonce === undefined || handledSend.current === sendNonce) return;
    handledSend.current = sendNonce;
    void Promise.resolve().then(() => {
      if (canSend) return send();
      onCannotSend?.();
      return undefined;
    });
  });

  if (density === 'desk') {
    return (
      <div className="space-y-2 text-[12.5px]">
        {questions.map((q, qIdx) => (
          <fieldset key={`q-${qIdx}`} className="space-y-1">
            {q.header ? <legend className="text-xs text-muted-foreground">{q.header}</legend> : null}
            {qIdx > 0 ? <p className="font-medium text-foreground">{q.question}</p> : null}
            {q.context ? <p className="whitespace-pre-line text-muted-foreground">{q.context}</p> : null}
            {several(qIdx) ? <p className="text-xs text-muted-foreground">You can choose more than one.</p> : null}
            {q.options.map((opt, oIdx) => {
              const selected = custom.length === 0 && chosen[qIdx]?.includes(opt.label) === true;
              return (
                <button
                  key={`q-${qIdx}-opt-${oIdx}`}
                  type="button"
                  aria-pressed={selected}
                  data-key={qIdx === 0 ? 'pick' : undefined}
                  disabled={sending}
                  onClick={() => choose(qIdx, opt.label)}
                  className={`flex min-h-0 w-full items-baseline gap-2 rounded-sm border px-2.5 py-1.5 text-left disabled:opacity-60 ${
                    selected ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-foreground hover:bg-accent'
                  }`}
                >
                  {qIdx === 0 && oIdx < 9 ? (
                    <span className="font-mono text-[11px] text-muted-foreground">{oIdx + 1}</span>
                  ) : null}
                  <span className="min-w-0">
                    <span className="font-medium">{opt.label}</span>
                    {opt.description ? <span className="mt-0.5 block text-xs text-muted-foreground">{opt.description}</span> : null}
                  </span>
                </button>
              );
            })}
          </fieldset>
        ))}
        <div className="flex items-center gap-2">
          {!isCodexApproval && (
            <input
              ref={inputRef}
              aria-label="Your answer"
              data-key="reply"
              value={customText}
              onChange={(e) => setCustomText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  // Leaves the text box only: the drawer or panel around it skips a prevented Escape.
                  e.preventDefault();
                  e.currentTarget.blur();
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  void send();
                }
              }}
              disabled={sending}
              placeholder={keyHints ? 'Or type your own answer (R)' : 'Or type your own answer'}
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-[12.5px] text-foreground placeholder:text-muted-foreground"
            />
          )}
          <RowButton keyTarget="send" variant="primary" onClick={() => void send()} disabled={!canSend}>
            {sending ? 'Sending…' : 'Send'}
          </RowButton>
        </div>
        {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
      </div>
    );
  }

  return (
    <div className="space-y-4 px-4 pb-4">
      {questions.map((q, qIdx) => (
        <fieldset key={`q-${qIdx}`} className="space-y-2">
          {q.header ? <legend className="text-xs text-muted-foreground">{q.header}</legend> : null}
          <p className="text-sm font-medium text-foreground">{q.question}</p>
          {q.context ? (
            <p className="whitespace-pre-line text-sm text-muted-foreground">{q.context}</p>
          ) : null}
          {q.options.map((opt, oIdx) => {
            const selected = custom.length === 0 && chosen[qIdx]?.includes(opt.label) === true;
            return (
              <button
                key={`q-${qIdx}-opt-${oIdx}`}
                type="button"
                aria-pressed={selected}
                disabled={sending}
                onClick={() => choose(qIdx, opt.label)}
                className={`block min-h-touch w-full rounded-sm border px-3 py-2 text-left text-sm disabled:opacity-60 ${
                  selected ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-foreground'
                }`}
              >
                <span className="font-medium">{opt.label}</span>
                {opt.description ? <span className="mt-0.5 block text-xs text-muted-foreground">{opt.description}</span> : null}
              </button>
            );
          })}
        </fieldset>
      ))}
      {!isCodexApproval && (
        typing ? (
          <textarea
            aria-label="Your answer"
            value={customText}
            onChange={(e) => setCustomText(e.target.value)}
            disabled={sending}
            rows={3}
            placeholder="Typed text is sent instead of the selected options."
            className="w-full rounded-sm border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"
          />
        ) : (
          <button
            type="button"
            onClick={() => setTyping(true)}
            className="min-h-touch min-w-touch text-sm text-muted-foreground underline"
          >
            Type an answer
          </button>
        )
      )}
      <button
        type="button"
        onClick={() => void send()}
        disabled={!canSend}
        className="min-h-touch w-full rounded-sm bg-phone-action px-3 text-sm font-medium text-phone-action-ink active:bg-phone-action-pressed disabled:opacity-50"
      >
        {sending ? 'Sending…' : 'Send'}
      </button>
      {error ? <p role="alert" className="text-sm text-destructive-foreground">{error}</p> : null}
    </div>
  );
}
