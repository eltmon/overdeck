/**
 * The context envelope of a sent user message (PAN-6041, SPEC `send.sent`, PRD §5.7): one
 * collapsed block per entry, "3 notes from the browser" with the page host and path, or
 * "2 review notes" with the scope. Expanding shows the exact entry text the agent received.
 * Nothing here is colored (SPEC "Color rules").
 */
import { contextEntrySummary, type ContextEntry } from '@overdeck/contracts';
import { ChevronDown, MessageSquareText, StickyNote } from 'lucide-react';

export function ContextEnvelopeBlock({ entries }: { entries: readonly ContextEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-1.5" data-context-envelope>
      {entries.map((entry, index) => {
        const { label, detail } = contextEntrySummary(entry);
        const Icon = entry.kind === 'browser-notes' ? StickyNote : MessageSquareText;
        return (
          <details key={index} className="group rounded border border-border bg-background/40">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2 py-1 text-xs text-foreground">
              <Icon size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
              <span className="shrink-0">{label}</span>
              {detail ? <span className="min-w-0 truncate font-mono text-[11.5px] text-muted-foreground">{detail}</span> : null}
              <ChevronDown size={12} aria-hidden="true" className="ml-auto shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
            </summary>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap border-t border-border px-2 py-1.5 font-mono text-[11.5px] text-foreground">
              {entry.body}
            </pre>
          </details>
        );
      })}
    </div>
  );
}
