/** Small pieces that the epic page's files share (PAN-7139). */
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

import { SIGNAL_DOT_CLASSES, type TicketSignalTone } from '../frame/ticketWorkspaces';
import { cn } from '../../lib/utils';
import { shortPr } from './epicModel';

export const BUTTON = 'inline-flex min-h-[34px] shrink-0 items-center justify-center gap-[6px] whitespace-nowrap rounded-md border border-border px-2.5 text-[12px] font-medium text-body-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:text-muted-foreground @[560px]:min-h-[28px]';
/** The button that ends a panel. The page's one primary button is "Open next". */
export const STRONG_BUTTON = cn(BUTTON, 'border-foreground text-foreground');
export const QUIET_BUTTON = 'inline-flex min-h-[28px] items-center gap-[4px] whitespace-nowrap text-[12px] text-muted-foreground hover:text-foreground hover:underline disabled:pointer-events-none @[560px]:min-h-[22px]';
export const ICON_BUTTON = 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none @[560px]:h-[26px] @[560px]:w-[26px]';
export const FIELD = 'h-8 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground';

export function StateDot({ tone, hollow = false }: { tone: TicketSignalTone; hollow?: boolean }) {
  return <span aria-hidden className={cn('inline-block h-[7px] w-[7px] shrink-0 rounded-full', hollow ? 'border border-muted-foreground' : SIGNAL_DOT_CLASSES[tone])} />;
}

export function Tag({ children }: { children: ReactNode }) {
  return <span className="shrink-0 whitespace-nowrap rounded-sm border border-border px-[5px] text-[11px] font-normal text-muted-foreground">{children}</span>;
}

export function PrLink({ pr }: { pr: { url: string; repository: string; number: number } }) {
  return (
    <a href={pr.url} target="_blank" rel="noopener noreferrer" title={`${pr.repository} ${pr.number}`} className="min-w-0 break-words font-mono-ui text-[12px] text-body-foreground hover:underline">
      {shortPr(pr)}
    </a>
  );
}

/** A panel that opens inside the page. Never a dialog. */
export function EpicPanel({ title, lead, label, onClose, children, className, testId }: {
  title: string; lead?: ReactNode; label: string; onClose: () => void; children: ReactNode; className?: string; testId?: string;
}) {
  return (
    <section aria-label={label} data-testid={testId} className={cn('min-w-0 rounded-md border border-border bg-card px-3.5 py-3', className)}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="break-words text-[14px] font-medium text-foreground">{title}</h3>
          {lead ? <p className="mt-[2px] max-w-[64ch] text-[12px] text-muted-foreground">{lead}</p> : null}
        </div>
        <button type="button" onClick={onClose} aria-label="Close" className={ICON_BUTTON}><X aria-hidden className="h-3.5 w-3.5" /></button>
      </div>
      {children}
    </section>
  );
}
