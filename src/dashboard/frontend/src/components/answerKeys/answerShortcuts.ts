/**
 * PAN-8037 (FR-1, FR-3) — the keys that answer, approve and start, the same on Home and in the
 * issue drawer. Each place registers them with the shortcut registry while it is mounted, and
 * says itself when they are off (`disabled`). All are `not-editing` and none uses Ctrl or Alt.
 * A held key does nothing again, except moving (D-5).
 */
import { focusElementOf, type ShortcutDef, type ShortcutGroup } from '../../lib/shortcuts/registry';

export interface AnswerKeyHandlers {
  /** The keys of this place are off, for example while a dialog is above it. */
  disabled: boolean;
  /** Home only: the drawer has no rows, so there the arrows scroll. */
  rowDown?(): void;
  rowUp?(): void;
  /** Enter: sends a complete answer; Home opens the row when there is none. */
  open(): void;
  canStart(): boolean;
  start(): void;
  /** Approve a plan, allow a permission request once, or confirm a careful answer. */
  canApprove(): boolean;
  approve(): void;
  canReply(): boolean;
  reply(): void;
  /** Option `index` (0-based) of the question exists. */
  canPick(index: number): boolean;
  pick(index: number): void;
  /** True when the focused button or link acts on Enter itself. */
  keepsEnter(event: KeyboardEvent): boolean;
}

const PLACES = {
  home: { name: 'Home', enter: 'send the answer, or open' },
  drawer: { name: 'Issue drawer', enter: 'send the answer' },
} as const;

/** J and K are letters: without a selected row they are typed into the message box. */
const onSelectedRow = (event: KeyboardEvent): boolean => focusElementOf(event)?.closest('[data-selected]') != null;

export function answerShortcutDefs(place: 'home' | 'drawer', handlers: () => AnswerKeyHandlers): ShortcutDef[] {
  const { name, enter } = PLACES[place];
  const def = (
    id: string,
    key: string,
    label: string,
    group: ShortcutGroup,
    run: () => void,
    { when, hidden, repeats }: { when?: (event: KeyboardEvent) => boolean; hidden?: boolean; repeats?: boolean } = {},
  ): ShortcutDef => ({
    id: `${place}.${id}`,
    keys: { mac: key, other: key },
    scope: 'not-editing',
    label: `${name}: ${label}`,
    group,
    hidden,
    when: (event) => !handlers().disabled && (when ? when(event) : true),
    // A held key is taken all the same, so that nothing else acts on it.
    run: (event) => {
      if (repeats || !event.repeat) run();
    },
  });

  const moves = place === 'home' ? [
    def('row-down', 'ArrowDown', 'next item', 'Navigation', () => handlers().rowDown?.(), { repeats: true }),
    def('row-down-j', 'J', 'next item', 'Navigation', () => handlers().rowDown?.(), { when: onSelectedRow, hidden: true, repeats: true }),
    def('row-up', 'ArrowUp', 'previous item', 'Navigation', () => handlers().rowUp?.(), { repeats: true }),
    def('row-up-k', 'K', 'previous item', 'Navigation', () => handlers().rowUp?.(), { when: onSelectedRow, hidden: true, repeats: true }),
  ] : [];

  return [
    ...moves,
    def('open', 'Enter', enter, 'Navigation', () => handlers().open(), { when: (event) => !handlers().keepsEnter(event) }),
    def('start', 'S', 'start the issue', 'General', () => handlers().start(), { when: () => handlers().canStart() }),
    def('approve', 'A', 'approve plan, allow once or confirm', 'General', () => handlers().approve(), { when: () => handlers().canApprove() }),
    def('reply', 'R', 'type a reply', 'General', () => handlers().reply(), { when: () => handlers().canReply() }),
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) =>
      def(`pick-${n}`, String(n), 'pick answer 1–9', 'General', () => handlers().pick(n - 1), { when: () => handlers().canPick(n - 1), hidden: n > 1 })),
  ];
}
