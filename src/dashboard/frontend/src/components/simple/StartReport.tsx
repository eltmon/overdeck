/** PAN-7978, PAN-8025: what the server or the agent said about a start that failed, on the issue's page in both modes. */
import { SIMPLE_STRINGS } from '../../lib/simple/strings';

export function StartReport({ raw }: { raw: string | null }) {
  if (!raw) return null;
  return (
    <details className="w-full text-xs text-muted-foreground">
      <summary className="cursor-pointer">{SIMPLE_STRINGS.issue.readReport}</summary>
      <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-accent p-3 font-mono text-[11.5px]">{raw}</pre>
    </details>
  );
}
