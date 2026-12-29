/**
 * The phone's page-keys row (PAN-6051 FR-4, WI-13). While the keyboard is up in the page (the
 * stream's keyboard sentinel has focus), a row above the bar sends the keys a phone keyboard
 * lacks: Esc, Tab, the arrows, Enter and Backspace, with sticky Ctrl, Alt, Shift and ⌘ toggles
 * (modifier bits 2, 1, 8 and 4, as `browserStreamModifiers` uses) that clear after one key. Paste
 * sends the phone clipboard's text as a `paste` input; Hide keyboard lowers the keyboard. A paste
 * from the keyboard's own menu already reaches the page through the sentinel.
 *
 * The row's buttons cancel `pointerdown`, so tapping them never takes focus from the sentinel and
 * the keyboard stays up. The row sits in the viewer's column, which follows the visual viewport
 * (`useVisualViewportVars` in `MobileApp`), so it stays above the keyboard.
 */
import { BROWSER_CLIPBOARD_MAX_TEXT, type BrowserStreamInput } from '@overdeck/contracts';
import { useState, type ReactNode } from 'react';

const KEYS: ReadonlyArray<{ label: string; name: string; key: string; code: string; keyCode: number; text?: string }> = [
  { label: 'Esc', name: 'Escape', key: 'Escape', code: 'Escape', keyCode: 27 },
  { label: 'Tab', name: 'Tab', key: 'Tab', code: 'Tab', keyCode: 9 },
  { label: '←', name: 'Left arrow', key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  { label: '↑', name: 'Up arrow', key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  { label: '↓', name: 'Down arrow', key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  { label: '→', name: 'Right arrow', key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  { label: '⏎', name: 'Enter', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  { label: '⌫', name: 'Backspace', key: 'Backspace', code: 'Backspace', keyCode: 8 },
];

const MODIFIERS: ReadonlyArray<{ label: string; name: string; bit: number }> = [
  { label: 'Ctrl', name: 'Ctrl', bit: 2 },
  { label: 'Alt', name: 'Alt', bit: 1 },
  { label: 'Shift', name: 'Shift', bit: 8 },
  { label: '⌘', name: 'Command', bit: 4 },
];

export interface MobileBrowserKeysProps {
  readonly send: (input: BrowserStreamInput) => boolean;
  /** Lowers the phone keyboard (the stream's `blurKeyboard`). */
  readonly onHide: () => void;
}

function KeyButton({ name, pressed, onClick, children }: { name: string; pressed?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={name}
      aria-pressed={pressed}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={`min-h-touch min-w-touch shrink-0 rounded-md px-2 font-mono-ui text-sm ${pressed ? 'bg-foreground text-background' : 'text-foreground active:bg-muted'}`}
    >
      {children}
    </button>
  );
}

export function MobileBrowserKeys({ send, onHide }: MobileBrowserKeysProps) {
  const [modifiers, setModifiers] = useState(0);
  const press = (key: (typeof KEYS)[number]) => {
    const base = { key: key.key, code: key.code, keyCode: key.keyCode, modifiers };
    // A shortcut (Ctrl, Alt or ⌘ held) carries no text, as the desktop keyboard path does.
    const text = key.text !== undefined && (modifiers & 0b0111) === 0 ? { text: key.text } : {};
    send({ type: 'key', action: 'down', ...base, ...text });
    send({ type: 'key', action: 'up', ...base });
    setModifiers(0);
  };
  const paste = () => {
    void navigator.clipboard?.readText().then(
      (text) => {
        if (text) send({ type: 'paste', text: text.slice(0, BROWSER_CLIPBOARD_MAX_TEXT) });
      },
      () => undefined,
    );
  };
  return (
    <div data-component="mobile-browser-keys" role="toolbar" aria-label="Page keys" className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-border bg-card px-1">
      {MODIFIERS.map((modifier) => (
        <KeyButton key={modifier.name} name={modifier.name} pressed={(modifiers & modifier.bit) !== 0} onClick={() => setModifiers((bits) => bits ^ modifier.bit)}>
          {modifier.label}
        </KeyButton>
      ))}
      {KEYS.map((key) => (
        <KeyButton key={key.name} name={key.name} onClick={() => press(key)}>
          {key.label}
        </KeyButton>
      ))}
      <KeyButton name="Paste" onClick={paste}>
        Paste
      </KeyButton>
      <KeyButton name="Hide keyboard" onClick={onHide}>
        Hide
      </KeyButton>
    </div>
  );
}
