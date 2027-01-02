/**
 * PAN-8285: a page of a dashboard whose answers each wait for their own promise, so that any of them can come last,
 * and the tops of its rows, read in one frame. `/ws/rpc` is answered here: `getSnapshot` is one of the answers, and
 * `news` sends an event of the live stream. Add the routes that never wait before `holdAnswers`.
 */
import { WS_METHODS } from '@overdeck/contracts';
import { expect, type Page, type Route } from '@playwright/test';

/** A URL and its body, or the snapshot that `getSnapshot` gives. */
export type Answer = { url: RegExp; body: unknown } | { snapshot: object };

interface Gate { lift: () => void; lifted: Promise<void> }
const newGate = (): Gate => {
  let lift = () => {};
  const lifted = new Promise<void>((resolve) => { lift = resolve; });
  return { lift, lifted };
};

export interface HeldPage<Name extends string> {
  /**
   * Loads the address with the answers in `held` held back. After a load that held none, it first waits until that visit
   * has written the places of its rows: they are drawn from the cache before everything is read, and a page that is left
   * then remembers nothing, so the next visit would be a first one again.
   */
  load: (address: string, held: readonly Name[]) => Promise<void>;
  /** Lets one answer go, and returns when the page has it and has painted. */
  release: (name: Name) => Promise<void>;
  /** Another answer from now on. */
  say: (name: Name, body: unknown) => void;
  /** An event of the live stream. */
  news: (type: string, payload: object) => Promise<void>;
}

const painted = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

export async function holdAnswers<Name extends string>(page: Page, answers: Record<Name, Answer>): Promise<HeldPage<Name>> {
  const names = Object.keys(answers) as Name[];
  const bodies = new Map<Name, unknown>(names.map((name) => { const answer = answers[name]; return [name, 'url' in answer ? answer.body : answer.snapshot]; }));
  const gates = new Map<Name, Gate>();
  let sent = new Map<Name, Gate>();
  let events: ((event: object) => void) | null = null;
  let finishes = false;

  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.onMessage(async (raw) => {
    for (const frame of [JSON.parse(raw.toString()) as { _tag: string; id?: string; tag?: string }].flat()) {
      const reply = (message: object) => { try { ws.send(JSON.stringify({ requestId: String(frame.id), ...message })); } catch { /* The page was loaded again. */ } };
      const answer = (value: unknown) => reply({ _tag: 'Exit', exit: { _tag: 'Success', value } });
      if (frame._tag === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
      if (frame._tag !== 'Request') continue;
      if (frame.tag === WS_METHODS.subscribeDomainEvents) events = (event) => reply({ _tag: 'Chunk', values: [event] });
      if (frame.tag === WS_METHODS.replayEvents) answer([]);
      if (frame.tag !== WS_METHODS.getSnapshot) continue;
      const name = names.find((entry) => 'snapshot' in answers[entry])!;
      const [gate, done] = [gates.get(name)!, sent.get(name)!];
      void gate.lifted.then(() => { answer(bodies.get(name)); done.lift(); });
    }
  }));
  for (const name of names) {
    const answer = answers[name];
    if (!('url' in answer)) continue;
    await page.route(answer.url, async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const [gate, done] = [gates.get(name)!, sent.get(name)!];
      await gate.lifted;
      await route.fulfill({ json: bodies.get(name) }).catch(() => {}); // The page was loaded again.
      done.lift();
    });
  }

  return {
    load: async (address, held) => {
      if (finishes) await expect.poll(() => page.evaluate(() => localStorage.getItem('overdeck.list-places')), 'the visit before has written its places').not.toBeNull();
      finishes = held.length === 0;
      for (const name of names) {
        gates.set(name, newGate());
        if (!held.includes(name)) gates.get(name)!.lift();
      }
      sent = new Map(names.map((name) => [name, newGate()]));
      await page.goto(address, { waitUntil: 'domcontentloaded' });
      await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());
    },
    release: async (name) => {
      const done = sent.get(name)!.lifted;
      gates.get(name)!.lift();
      await done;
      await painted(page);
    },
    say: (name, body) => { bodies.set(name, body); },
    news: async (type, payload) => {
      // Sequence -1 is live only, so no replay misses it.
      events!({ type, sequence: -1, timestamp: new Date().toISOString(), payload });
      await painted(page);
    },
  };
}

export type Tops = Record<string, number>;
/** The tops of the rows that are on the screen, by `attribute`. */
export const topsOf = (page: Page, rows: string, attribute: string): Promise<Tops> => page.evaluate(([selector, name]) => {
  const tops: Record<string, number> = {};
  for (const row of document.querySelectorAll(selector!)) {
    const { top, bottom, height } = row.getBoundingClientRect();
    if (height > 0 && bottom > 0 && top < window.innerHeight) tops[row.getAttribute(name!)!] = top;
  }
  return tops;
}, [rows, attribute] as const);

/** The largest move in px of a row that was on the screen; a row that is gone counts as the height of the window. */
export function largestMove(before: Tops, after: Tops): number {
  return Math.max(0, ...Object.entries(before).map(([key, top]) => (key in after ? Math.abs(after[key]! - top) : 1000)));
}

/** At most half a pixel. With PAN8285_NUMBERS=1 it only prints the move, to compare with a build of main. */
export function expectStill(before: Tops, after: Tops, what: string): void {
  const move = largestMove(before, after);
  if (process.env.PAN8285_NUMBERS) {
    console.log(`PAN-8285 ${what}: ${Math.round(move * 10) / 10} px`);
    return;
  }
  expect(Object.keys(before).length, `${what}: rows on the screen`).toBeGreaterThan(0);
  expect(move, `${what}: ${JSON.stringify({ before, after })}`).toBeLessThanOrEqual(0.5);
}
