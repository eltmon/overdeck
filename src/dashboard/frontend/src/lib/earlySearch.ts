/**
 * PAN-7374: the app's side of the early search box, which the boot script in
 * index.html opens when Ctrl+K comes before the app listens for shortcuts. Every
 * function is safe when the script or the box is missing.
 */
type EarlyScope = 'all' | 'conversations';
type EarlyWindow = Window & { __panEarlySearch?: { stop: () => void } };

const openBox = () => document.getElementById('pan-early-search');
/** The script stops listening; its box stays. */
const stopScript = () => (window as EarlyWindow).__panEarlySearch?.stop();

/** The app listens now. Returns the open box's scope; the box is then the app's to take over. */
export function claimEarlySearch(): EarlyScope | null {
  stopScript();
  const box = openBox();
  if (!box) return null;
  box.dataset.claimed = 'true';
  return box.dataset.scope === 'conversations' ? 'conversations' : 'all';
}

/** The box's text, then the box is removed. '' without a box. */
export function adoptEarlySearchText(): string {
  const box = openBox();
  if (!box) return '';
  const text = box.querySelector('input')?.value ?? '';
  box.remove();
  return text;
}

/** For a page without a palette: stop the script and remove the box, unless the palette claimed it. */
export function discardUnclaimedEarlySearch(): void {
  const box = openBox();
  if (box?.dataset.claimed) return;
  stopScript();
  box?.remove();
}
