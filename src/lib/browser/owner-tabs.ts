/**
 * The owner's tabs for a viewer's tab strip (PAN-6039 WI-7, D-3, D-18). `ownerTabsOutput` lists
 * the non-hidden tabs whose owner is the shown tab's, in open order, and always the shown tab
 * itself; a floating tab with no group (a pane from before P3) is alone. `watchOwnerTabs` sends
 * it once and again 100 ms after the last `opened`, `closed`, `navigated`, `failed`, `lifecycle`
 * or `chrome` event of a listed tab or of a new tab with the same owner, so a burst of events
 * makes one output. Read-model state is not involved, and nothing polls.
 */
import { sameBrowserTabOwner, type BrowserTabEvent, type BrowserTabListResult, type BrowserTabOwner, type BrowserTabSnapshot, type BrowserViewerOutput } from '@overdeck/contracts';
import { Effect, PubSub, type Scope } from 'effect';

import type { BrowserTabFilter, BrowserTabManager } from './tab-manager.js';

export const OWNER_TABS_DEBOUNCE_MS = 100;

export type OwnerTabsOutput = Extract<BrowserViewerOutput, { readonly type: 'tabs' }>;

type ListTabs = (filter?: BrowserTabFilter) => Effect.Effect<BrowserTabListResult>;

const RELEVANT: ReadonlySet<BrowserTabEvent['type']> = new Set(['opened', 'closed', 'navigated', 'failed', 'lifecycle', 'chrome']);

/** Whether a tab of `owner` belongs in the strip of a tab of `shown`. */
const inStripOf = (shown: BrowserTabOwner, owner: BrowserTabOwner): boolean =>
  !(shown.kind === 'floating' && shown.group === undefined) && sameBrowserTabOwner(shown, owner);

export const ownerTabsOutput = (shown: BrowserTabSnapshot, list: ListTabs): Effect.Effect<OwnerTabsOutput> =>
  Effect.gen(function* () {
    const listed = inStripOf(shown.owner, shown.owner) ? (yield* list({ owner: shown.owner })).tabs : [];
    const tabs = listed.some((tab) => tab.tabId === shown.tabId) ? [...listed] : [...listed, shown];
    // Stable: tabs opened in the same millisecond keep the manager's open order.
    tabs.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    return { type: 'tabs', tabs };
  });

/** Sends the owner's tabs to `push` now and after owner events, until the scope closes. */
export const watchOwnerTabs = (
  manager: BrowserTabManager['Service'],
  tabId: string,
  push: (output: OwnerTabsOutput) => void,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    // Subscribe before the first read, so no event between them is missed.
    const subscription = yield* manager.subscribeEvents;
    let listedIds = new Set<string>([tabId]);
    let owner: BrowserTabOwner | null = null;
    const send = manager.getCommitted(tabId).pipe(
      Effect.flatMap((shown) => {
        owner = shown.owner;
        return ownerTabsOutput(shown, manager.list);
      }),
      Effect.tap((output) =>
        Effect.sync(() => {
          listedIds = new Set(output.tabs.map((tab) => tab.tabId));
          push(output);
        }),
      ),
      Effect.ignore,
    );
    yield* send;

    let timer: ReturnType<typeof setTimeout> | undefined;
    yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(timer)));
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        Effect.runFork(send);
      }, OWNER_TABS_DEBOUNCE_MS);
    };
    const onEvent = (event: BrowserTabEvent) => {
      if (!RELEVANT.has(event.type)) return;
      const joins = event.type === 'opened' && owner !== null && inStripOf(owner, event.snapshot.owner);
      if (joins || listedIds.has(event.tabId)) schedule();
    };
    yield* PubSub.take(subscription).pipe(
      Effect.tap((event) => Effect.sync(() => onEvent(event))),
      Effect.forever,
      Effect.forkScoped,
    );
  });
