/**
 * SwitchNotice — after an account switch or a native swap, the live
 * conversations that may still use the old account (PAN-6058 FR-4). Only
 * idle ones (at a turn boundary) are restarted; busy ones keep the old
 * account until they restart on their own. Renders nothing for none.
 */
import { CircleAlert, X } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { restartSessions, type StillOnOldConversation } from './planUsageActions';

export interface SwitchNoticeProps {
  providerName: string;
  fromLabel: string;
  stillOnOld: StillOnOldConversation[];
  onDone: () => void;
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** "Restarted 2. 1 busy conversation keeps the old account until it restarts." */
export function restartSummary(restarted: number, busy: number, failed: number): string {
  let text = `Restarted ${restarted}.`;
  if (busy > 0) {
    text += ` ${busy} busy ${plural(busy, 'conversation keeps', 'conversations keep')} the old account until ${plural(busy, 'it restarts', 'they restart')}.`;
  }
  if (failed > 0) text += ` ${failed} could not restart.`;
  return text;
}

export function SwitchNotice({ providerName, fromLabel, stillOnOld, onDone }: SwitchNoticeProps) {
  const [pending, setPending] = useState(false);
  if (stillOnOld.length === 0) return null;
  const idle = stillOnOld.filter((conv) => !conv.busy).map((conv) => conv.name);
  const count = stillOnOld.length;

  const restart = async () => {
    setPending(true);
    const result = await restartSessions(idle);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    const busy = new Set([...stillOnOld.filter((conv) => conv.busy).map((conv) => conv.name), ...result.body.busy]);
    toast(restartSummary(result.body.restarted.length, busy.size, result.body.failed.length));
    onDone();
  };

  return (
    <div className="mx-3 mt-2.5 flex items-start gap-2 rounded-lg border border-border bg-background px-3 py-2 text-[12px]" data-testid="plan-usage-switch-notice">
      <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        {count} {providerName} {plural(count, 'conversation is', 'conversations are')} still on <b className="font-medium">{fromLabel}</b>.
        <span className="mt-1.5 block">
          <button
            type="button"
            className="list-row rounded-md border border-border px-2 py-0.5 text-[11.5px] disabled:opacity-50"
            disabled={idle.length === 0 || pending}
            title={idle.length === 0 ? 'All of them are busy; restart them when they finish' : undefined}
            onClick={() => void restart()}
          >
            {pending ? 'Restarting…' : `Restart ${idle.length} idle ${plural(idle.length, 'conversation', 'conversations')}`}
          </button>
        </span>
      </span>
      <button type="button" className="list-row inline-flex rounded-md p-0.5" aria-label="Dismiss" onClick={onDone}>
        <X className="h-3.5 w-3.5" aria-hidden />
      </button>
    </div>
  );
}
