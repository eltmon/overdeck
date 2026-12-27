/**
 * PAN-7576: who wants a pulse. The reader answers many askers with one, so the code that sends it cannot say it.
 */
import { callSite } from '../call-site.js';

const waiting = new Set<{ name: string }>();
const said = new Set<string>();

/** Somebody waits for a pulse until the returned function is called. Call it before anything is awaited, or the caller is gone. */
export function pulseWanted(name?: string): () => void {
  const asker = { name: name ?? (callSite()?.split('<').filter((part) => part !== 'pulseWanted' && part !== 'refresh').slice(0, 3).join('<') || 'somebody') };
  waiting.add(asker);
  return () => { waiting.delete(asker); };
}

/** An event left something open that only the pulse says. */
export function pulseWantedByEvent(what: string): void {
  said.add(`event ${what}`);
}

/** Those a pulse that leaves now is for, each once. None: the reader wanted it, by its schedule or to follow something up. */
export function takePulseAskers(): string[] {
  const names = [...new Set([...waiting].map(({ name }) => name)), ...said];
  said.clear();
  return names.length > 0 ? names : ['the reader'];
}

export function resetPulseAskersForTests(): void {
  waiting.clear();
  said.clear();
}
