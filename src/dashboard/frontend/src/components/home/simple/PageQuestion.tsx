/** PAN-8319: what the page itself asks with a window of its own (`alert`, `confirm`, `prompt`); it waits for the answer. */
import { useState } from 'react';
import type { BrowserStreamDialog, BrowserStreamInput } from '@overdeck/contracts';
import { SIMPLE_BUTTON } from './simpleButtons';

export function PageQuestion({ dialog, send }: { dialog: BrowserStreamDialog; send: (input: BrowserStreamInput) => boolean }) {
  const [text, setText] = useState(dialog.defaultValue);
  const answer = (accept: boolean) => send({ type: 'dialog', accept, ...(accept && dialog.type === 'prompt' ? { promptText: text } : {}) });
  return (
    <form
      role="alert"
      className="flex flex-wrap items-center gap-2.5 rounded-md border border-border bg-card px-4 py-3.5"
      onSubmit={(event) => { event.preventDefault(); answer(true); }}
    >
      <p className="w-full whitespace-pre-line [overflow-wrap:anywhere]">{dialog.message}</p>
      {dialog.type === 'prompt' && (
        <input
          aria-label={dialog.message || 'Your answer'}
          value={text}
          onChange={(event) => setText(event.target.value)}
          className="min-h-10 min-w-0 flex-1 rounded-md border border-border bg-background px-3 text-foreground"
        />
      )}
      <button type="submit" className={SIMPLE_BUTTON}>OK</button>
      {dialog.type !== 'alert' && <button type="button" className={SIMPLE_BUTTON} onClick={() => answer(false)}>Cancel</button>}
    </form>
  );
}
