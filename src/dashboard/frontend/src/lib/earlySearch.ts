/**
 * PAN-7374: the app's side of the early search box, which the boot script in
 * index.html opens when Ctrl+K comes before the app listens for shortcuts. Every
 * function is safe when the script or the box is missing.
 */
type EarlyScope = 'all' | 'conversations';
type EarlyWindow = Window & { __panEarlySearch?: { stop: () => void } };

const openBox = () => document.getElementById('pan-early-search');
/** The script stops listening; an open box stays. */
const stopScript = () => (window as EarlyWindow).__panEarlySearch?.stop();

/**
 * The app listens now. Returns the open box's scope; the box is then the app's to
 * take over. With a box open the script keeps listening until the palette adopts
 * it: a second Ctrl+K before the palette mounts closes it again, and only the
 * script can remove the box then.
 */
export function claimEarlySearch(): EarlyScope | null {
  const box = openBox();
  if (!box) {
    stopScript();
    return null;
  }
  box.dataset.claimed = 'true';
  return box.dataset.scope === 'conversations' ? 'conversations' : 'all';
}

/** The box's text, then the box is removed and the script stops. '' without a box. */
export function adoptEarlySearchText(): string {
  stopScript();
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
