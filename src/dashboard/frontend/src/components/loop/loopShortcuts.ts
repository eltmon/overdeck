/**
 * PAN-6143 (WI-8, FR-17, FR-23, D-10) — the Loop page's keys, registered with
 * the shortcut registry only while the page is mounted. All are `not-editing`
 * and none uses Ctrl or Alt. A key does nothing while the command palette or
 * search is open (`disabled`) or while a modal dialog is in the document;
 * Enter also leaves a focused button or link to its own activation.
 */
import type { ShortcutDef, ShortcutGroup } from '../../lib/shortcuts/registry';

export interface LoopKeyHandlers {
  /** `keyboardShortcutsDisabled`: the command palette or search is open. */
  disabled: boolean;
  columnLeft(): void;
  columnRight(): void;
  rowDown(): void;
  rowUp(): void;
  open(): void;
  /** Start applies only to a selected Todo or Backlog row of the Issues column. */
  canStart(): boolean;
  start(): void;
  /** Approve a plan or allow once a permission request in the Queue. */
  canApprove(): boolean;
  approve(): void;
  canReply(): boolean;
  reply(): void;
  /** Option `index` (0-based) of the selected question exists. */
  canPick(index: number): boolean;
  pick(index: number): void;
}

function modalOpen(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}

function onActivatable(event: KeyboardEvent): boolean {
  return event.target instanceof Element && event.target.closest('button, a, [role="button"]') !== null;
}

export function loopShortcutDefs(handlers: () => LoopKeyHandlers): ShortcutDef[] {
  const allowed = () => !handlers().disabled && !modalOpen();
  const def = (
    id: string,
    key: string,
    label: string,
    group: ShortcutGroup,
    run: () => void,
    extra: { when?: (event: KeyboardEvent) => boolean; hidden?: boolean } = {},
  ): ShortcutDef => ({
    id,
    keys: { mac: key, other: key },
    scope: 'not-editing',
    label,
    group,
    hidden: extra.hidden,
    when: (event) => allowed() && (extra.when ? extra.when(event) : true),
    run: () => run(),
  });

  const picks = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) =>
    def(`loop.pick-${n}`, String(n), 'Loop: pick answer 1–9', 'General', () => handlers().pick(n - 1), {
      when: () => handlers().canPick(n - 1),
      hidden: n > 1,
    }),
  );

  return [
    def('loop.column-left', 'ArrowLeft', 'Loop: previous column', 'Navigation', () => handlers().columnLeft()),
    def('loop.column-left-h', 'H', 'Loop: previous column', 'Navigation', () => handlers().columnLeft(), { hidden: true }),
    def('loop.column-right', 'ArrowRight', 'Loop: next column', 'Navigation', () => handlers().columnRight()),
    def('loop.column-right-l', 'L', 'Loop: next column', 'Navigation', () => handlers().columnRight(), { hidden: true }),
    def('loop.row-down', 'ArrowDown', 'Loop: next row', 'Navigation', () => handlers().rowDown()),
    def('loop.row-down-j', 'J', 'Loop: next row', 'Navigation', () => handlers().rowDown(), { hidden: true }),
    def('loop.row-up', 'ArrowUp', 'Loop: previous row', 'Navigation', () => handlers().rowUp()),
    def('loop.row-up-k', 'K', 'Loop: previous row', 'Navigation', () => handlers().rowUp(), { hidden: true }),
    def('loop.open', 'Enter', 'Loop: open, or send the answer', 'Navigation', () => handlers().open(), {
      when: (event) => !onActivatable(event),
    }),
    def('loop.start', 'S', 'Loop: start the issue', 'General', () => handlers().start(), { when: () => handlers().canStart() }),
    def('loop.approve', 'A', 'Loop: approve plan or allow once', 'General', () => handlers().approve(), {
      when: () => handlers().canApprove(),
    }),
    def('loop.reply', 'R', 'Loop: type a reply', 'General', () => handlers().reply(), { when: () => handlers().canReply() }),
    ...picks,
  ];
}
