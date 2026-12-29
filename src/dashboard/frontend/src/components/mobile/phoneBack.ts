/**
 * Back closes the open phone sheet (PAN-7942): the browser's Back on `/m`, and Android's Back, which the
 * phone app turns into the same step.
 *
 * All open sheets share one history entry, so a sheet that opens another one never leaves an entry
 * behind. The entry is added and removed after the current task: React's StrictMode mounts a sheet twice,
 * and a menu closes in the same task in which its next sheet opens.
 */
import { isPhonePage } from '../../lib/phonePage';

interface OpenSheet {
  /** Null: the sheet must be answered, so Back does not close it. */
  close: (() => void) | null;
}

const sheets: OpenSheet[] = [];
let held: { token: number; href: string } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function ownsEntry(token: number): boolean {
  return (window.history.state as { phoneSheet?: number } | null)?.phoneSheet === token;
}

function onPopState(): void {
  if (held === null || ownsEntry(held.token)) return;
  // A step to another page ends the entry too, but there the page decides what happens to the sheet.
  const back = window.location.href === held.href;
  held = null;
  const top = sheets.at(-1);
  if (back && top?.close) {
    // Taken off at once, so a second Back before the next render cannot close it again.
    sheets.pop();
    top.close();
  }
  settle();
}

function settle(): void {
  timer ??= setTimeout(() => {
    timer = null;
    const wanted = isPhonePage() && sheets.some((sheet) => sheet.close !== null);
    if (wanted && held === null) {
      held = { token: Date.now(), href: window.location.href };
      window.addEventListener('popstate', onPopState);
      window.history.pushState({ ...window.history.state, phoneSheet: held.token }, '');
    } else if (!wanted && held !== null) {
      const { token } = held;
      held = null;
      if (ownsEntry(token)) window.history.back();
    }
    if (held === null) window.removeEventListener('popstate', onPopState);
  }, 0);
}

/** Registers an open sheet; returns the function for its end. */
export function openPhoneSheet(sheet: OpenSheet): () => void {
  sheets.push(sheet);
  settle();
  return () => {
    const index = sheets.indexOf(sheet);
    if (index >= 0) sheets.splice(index, 1);
    settle();
  };
}

/** Only the sheet on top answers the keyboard. */
export function isTopPhoneSheet(sheet: OpenSheet): boolean {
  return sheets.at(-1) === sheet;
}
