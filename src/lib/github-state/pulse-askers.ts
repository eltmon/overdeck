/**
 * PAN-7576: who wants a pulse. The reader answers many askers with one, so the code that sends it cannot say it.
 */
import { callSite } from '../call-site.js';

/** `repository` in lower case; undefined for one who wants to know about all. */
interface Asker { name: string; repository: string | undefined }

const waiting = new Set<Asker>();
/** By repository and name, so that each is there once. */
const events = new Map<string, Asker>();

/** Somebody waits for a pulse until the returned function is called. Call it before anything is awaited, or the caller is gone. */
export function pulseWanted(repository?: string, name?: string): () => void {
  const caller = () => callSite()?.split('<').filter((part) => part !== 'pulseWanted' && part !== 'refresh' && part !== 'caller').slice(0, 3).join('<') || 'somebody';
  const asker: Asker = { name: name ?? caller(), repository: repository?.toLowerCase() };
  waiting.add(asker);
  return () => { waiting.delete(asker); };
}

/** An event left something open that only the pulse says. */
export function pulseWantedByEvent(repository: string, what: string): void {
  const asker: Asker = { name: `event ${what}`, repository: repository.toLowerCase() };
  events.set(`${asker.repository} ${what}`, asker);
}

/**
 * Those a pulse about these repositories is for, each once. None: the reader wanted it, by its schedule or to follow
 * something up. An event is forgotten with `sent`, so one that was refused before it left keeps its reason.
 */
export function pulseAskers(repositories: readonly string[]): { names: string[]; sent: () => void } {
  const about = new Set(repositories.map((repository) => repository.toLowerCase()));
  const isMeant = ({ repository }: Asker): boolean => repository === undefined || about.has(repository);
  const said = [...events].filter(([, asker]) => isMeant(asker));
  const names = [...new Set([...waiting].filter(isMeant).concat(said.map(([, asker]) => asker)).map(({ name }) => name))];
  return {
    names: names.length > 0 ? names : ['the reader'],
    // One that came in again meanwhile is another reason.
    sent: () => { for (const [key, asker] of said) if (events.get(key) === asker) events.delete(key); },
  };
}

export function resetPulseAskersForTests(): void {
  waiting.clear();
  events.clear();
}
