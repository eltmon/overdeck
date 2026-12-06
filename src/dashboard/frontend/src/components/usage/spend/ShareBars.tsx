/** "Tokens by type" and "Cost by type" (PAN-6056 WI-19, mockup `usage.js` shareBar): monochrome stacked bars with a legend. */
import { formatShare } from '../format';
import type { UsageSharePart } from '../usageTypes';

const TONES = [100, 55, 32, 16, 8];

export function ShareBar({ title, parts, format }: { title: string; parts: UsageSharePart[]; format: (value: number) => string }) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  const tone = (index: number) => `color-mix(in srgb, var(--foreground) ${TONES[index] ?? 8}%, transparent)`;
  return (
    <div className="flex flex-col gap-1.5" data-testid={`share-bar-${title}`}>
      <div className="text-xs text-muted-foreground">{title}</div>
      <div className="flex h-2.5 overflow-hidden rounded-sm bg-muted">
        {parts.map((part, index) => (
          <i key={part.key} style={{ width: `${total > 0 ? (part.value / total) * 100 : 0}%`, background: tone(index) }} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
        {parts.map((part, index) => (
          <span key={part.key} className="inline-flex items-center gap-1">
            <i className="inline-block h-2 w-2 rounded-sm" style={{ background: tone(index) }} />
            {part.label}
            <span className="font-mono-ui text-muted-foreground">{format(part.value)} · {formatShare(total > 0 ? part.value / total : 0)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}
