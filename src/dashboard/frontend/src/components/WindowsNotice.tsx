import { Info } from 'lucide-react';

/**
 * The line a Windows server's dashboard shows in place of the setup checklist (PAN-8129): agents
 * can't start there, so it names what works instead. It has no Dismiss and no Connect button; the
 * desktop app's menu is where a machine is connected (PAN-4402 D-8).
 */
export function WindowsNotice() {
  return (
    <div
      role="note"
      data-component="windows-notice"
      className="flex min-w-[22rem] flex-1 items-center gap-2 bg-card px-4 py-1.5 text-xs text-foreground max-sm:min-w-full"
    >
      <Info className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <span>
        Overdeck can't start agents on Windows yet. To work with agents, open the dashboard of a computer that runs
        Overdeck on Linux or macOS: in the desktop app, choose Connect to a Machine… in the Overdeck menu.
      </span>
    </div>
  );
}
