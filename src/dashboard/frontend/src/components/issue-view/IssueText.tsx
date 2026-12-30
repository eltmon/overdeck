/** The issue's own text, as its tracker has it. The Overview and an issue without a plan show it. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '../../lib/utils';
import { ChatMarkdown } from '../chat/ChatMarkdown';
import { useIssueRecord } from './useIssueRecord';

/** A longer text folds. */
export const FOLD_HEIGHT_PX = 480;
const NOTE = 'text-[12px] text-muted-foreground';

export function IssueText({ issueId, fold = false }: { issueId: string; fold?: boolean }) {
  const { issue, status } = useIssueRecord(issueId);
  const text = issue?.description?.trim();
  if (!text) {
    return <p className={NOTE}>{status === 'loading' ? 'Loading the description…' : status === 'ready' ? 'The issue has no description.' : 'The description could not be loaded.'}</p>;
  }
  const body = <ChatMarkdown text={text} issueId={issueId} variant="document" />;
  return (
    <>
      {fold ? <Folded>{body}</Folded> : body}
      {issue?.descriptionTruncated ? <p className={NOTE}>The description is longer than what is shown here.</p> : null}
    </>
  );
}

function Folded({ children }: { children: ReactNode }) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(false);
  // The height changes with the width, and when a picture in the text has loaded.
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setTall(content.scrollHeight > FOLD_HEIGHT_PX));
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  const folded = tall && !open;
  return (
    <div>
      <div
        data-testid="issue-text"
        data-folded={folded || undefined}
        className={cn(folded && 'overflow-hidden [mask-image:linear-gradient(to_bottom,black_85%,transparent)]')}
        style={folded ? { maxHeight: FOLD_HEIGHT_PX } : undefined}
      >
        <div ref={contentRef}>{children}</div>
      </div>
      {tall ? (
        <button type="button" aria-expanded={open} className="mt-[6px] text-[12px] text-primary-ink hover:underline" onClick={() => setOpen((value) => !value)}>
          {open ? 'Show less' : 'Show all'}
        </button>
      ) : null}
    </div>
  );
}
