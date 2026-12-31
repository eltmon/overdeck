/**
 * PAN-8285 — says that a held list knows more than its places show (`lib/useListHold.ts`); a press shows it. It floats
 * at the bottom of the list and takes no room, so it moves nothing. It stands first inside a `flex flex-col` element
 * around the rows, so that the keyboard reaches it before them.
 */
export function ListChanges({ count, onShow }: { count: number; onShow: () => void }) {
  if (count === 0) return null;
  return (
    <div className="pointer-events-none sticky bottom-3 z-10 order-last h-0">
      <div className="absolute inset-x-0 bottom-0 flex justify-center">
        <button
          type="button"
          data-testid="list-changes"
          onClick={onShow}
          className="pointer-events-auto h-7 rounded-md border border-border bg-popover px-2.5 text-xs font-medium tabular-nums text-foreground shadow-md hover:bg-accent"
        >
          {count} {count === 1 ? 'change' : 'changes'} · Show
        </button>
      </div>
    </div>
  );
}
