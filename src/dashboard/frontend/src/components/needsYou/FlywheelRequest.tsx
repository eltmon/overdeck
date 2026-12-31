/**
 * PAN-7710: a request of the Flywheel, the same on every Needs-you surface.
 *
 * `FlywheelRequestText` renders the paragraph that asks. It is Markdown from a
 * message, so `planRichText` renders it: no raw HTML, no image, web links only.
 * `FlywheelRequestAnswer` is the line to answer it, and what became of the answer.
 * `FlywheelRequest` is both, for a row of a list.
 */
import { useState, type KeyboardEvent, type MouseEvent } from 'react';

import type { FlywheelNeedsYouRow } from '@overdeck/contracts';

import { sendFlywheelAnswer, useFlywheelAnswer, type AnswerableRow } from '../../lib/needsYou/flywheelAnswers';
import { cn } from '../../lib/utils';
import { RowButton } from '../home/sheet/RowButton';
import { planRichText } from '../xbrief/planRichText';

export function FlywheelRequestText({ text }: { text: string }) {
  return (
    <div
      data-testid="flywheel-request-text"
      className="break-words text-muted-foreground [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-2 [&_strong]:font-medium [&_strong]:text-foreground"
      // The card around the text jumps on a click; a link must only open its page.
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('a')) event.stopPropagation();
      }}
    >
      {planRichText.text(text)}
    </div>
  );
}

const LABEL = 'Your answer to the Flywheel';

/** The card's own click, and the shortcuts of the page, must not act on this line. */
const stopClick = (event: MouseEvent): void => event.stopPropagation();
const stopKeys = (event: KeyboardEvent): void => {
  // Escape and Tab belong to the dialog or the page around it.
  if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
};

export function FlywheelRequestAnswer({ row }: { row: AnswerableRow }) {
  const answer = useFlywheelAnswer(row);
  // A failed send keeps the text, also when the card was away in the meantime.
  const [typed, setTyped] = useState(answer.text ?? '');

  if (answer.state === 'sent') {
    return (
      <div data-testid="flywheel-request-sent" className="mt-1.5 text-xs" onClick={stopClick}>
        <p role="status" className="font-medium text-foreground">Sent, the Flywheel answers in its next look</p>
        <p className="whitespace-pre-line break-words text-muted-foreground">{`Your answer: ${answer.text ?? ''}`}</p>
      </div>
    );
  }

  const text = typed.trim();
  const sending = answer.state === 'sending';
  const send = (): void => {
    if (text && !sending) void sendFlywheelAnswer(row, text);
  };
  return (
    // `RowButton` is 28 px high; a finger needs 44.
    <div data-testid="flywheel-request-answer" className="mt-1.5 text-xs max-sm:[&_button]:min-h-touch" onClick={stopClick} onKeyDown={stopKeys}>
      <div className="flex items-center gap-2">
        <input
          aria-label={LABEL}
          data-key="reply"
          placeholder={LABEL}
          value={typed}
          maxLength={2000}
          disabled={sending}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            // Enter that ends an IME composition chooses a word; it does not send.
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) send();
          }}
          // 16 px on a phone, so iOS does not zoom into the page.
          className={cn(
            'h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-foreground placeholder:text-muted-foreground max-sm:h-touch max-sm:text-base',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          )}
        />
        <RowButton keyTarget="send" disabled={sending || !text} onClick={send}>{sending ? 'Sending…' : 'Send'}</RowButton>
      </div>
      {answer.error ? <p role="alert" className="mt-1 break-words text-destructive-foreground">{answer.error}</p> : null}
    </div>
  );
}

export function FlywheelRequest({ row }: { row: FlywheelNeedsYouRow }) {
  // PAN-8037: from the send on, a key goes to the next question; a failed send makes it `open` again.
  const answered = useFlywheelAnswer(row).state !== 'open';
  return (
    <div data-testid="flywheel-request" data-key-block="" data-answered={answered ? '' : undefined} className="text-xs max-sm:text-sm">
      {row.context && <FlywheelRequestText text={row.context} />}
      <FlywheelRequestAnswer row={row} />
    </div>
  );
}
