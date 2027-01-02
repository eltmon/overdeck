/** PAN-8319 (D-18, D-19): "What should be different?", a box for text only, with two ideas that send their own words. */
import { useState, type KeyboardEvent, type Ref } from 'react';
import { SIMPLE_BUTTON } from './simpleButtons';

const QUESTION = 'What should be different?';

interface ChangeBoxProps {
  boxRef: Ref<HTMLTextAreaElement>;
  /** Empty: "Change something" was not pressed. */
  ideas: readonly string[];
  disabled: boolean;
  onSend: (text: string) => void;
}

export function ChangeBox({ boxRef, ideas, disabled, onSend }: ChangeBoxProps) {
  const [text, setText] = useState('');
  const send = () => {
    if (disabled || !text.trim()) return;
    onSend(text.trim());
    setText('');
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    send();
  };
  return (
    <div className="flex flex-col gap-[18px]">
      {ideas.length > 0 && !disabled && (
        <div className="flex flex-wrap gap-2.5">
          {ideas.map((idea) => <button key={idea} type="button" className={SIMPLE_BUTTON} onClick={() => onSend(idea)}>{idea}</button>)}
        </div>
      )}
      <form
        className="field-frame flex items-end gap-2 rounded-[10px] border border-field-border bg-muted p-2.5 focus-within:border-primary"
        onSubmit={(event) => { event.preventDefault(); send(); }}
      >
        <textarea
          ref={boxRef}
          rows={1}
          aria-label={QUESTION}
          placeholder={QUESTION}
          value={text}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          className="max-h-40 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-[7px] text-base leading-normal text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground"
        />
        <button type="submit" className={SIMPLE_BUTTON} disabled={disabled || !text.trim()}>Send</button>
      </form>
    </div>
  );
}
