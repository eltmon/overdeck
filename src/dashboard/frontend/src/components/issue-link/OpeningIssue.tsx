/** PAN-8168: the line that stands where an issue will appear, while nothing of the issue can be shown yet. */
import { useEffect, useRef } from 'react';

export function OpeningIssue({ issueId, takeFocus = false }: {
  issueId: string;
  /** On a page load, a screen reader may not read a region that is there from the start. It reads what gets the focus. */
  takeFocus?: boolean;
}) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (takeFocus) line.current?.focus();
  }, [takeFocus]);
  return (
    <p ref={line} role="status" tabIndex={takeFocus ? -1 : undefined} className="flex min-h-0 min-w-0 flex-1 items-center justify-center break-words bg-background px-[16px] text-center text-[13px] text-muted-foreground outline-none">
      Opening {issueId}…
    </p>
  );
}
