/**
 * One model's usage (PAN-6056 WI-21, mockup `usage.js` modelDialog): cost,
 * tokens, cost per 1M priced tokens, cache hit, a daily cost sparkline,
 * tokens by type, and a warning with "Set price" when some tokens have no
 * known price.
 */
import { TriangleAlert } from 'lucide-react';

import { useMoneyFormat } from '../../../lib/displayCurrency';
import { Sparkline } from '../../Sparkline';
import { Modal } from '../../shared/Modal';
import { formatShare, formatTokenCount, providerColor } from '../format';
import type { UsageModelDetail } from '../usageTypes';
import { ShareBar } from './ShareBars';

export function ModelDialog({ detail, onClose, onSetPrice }: {
  detail: UsageModelDetail;
  onClose: () => void;
  onSetPrice: (model: string) => void;
}) {
  const { formatCost } = useMoneyFormat();
  const daily = detail.daily.map((point) => point.cost);
  const stat = (label: string, value: React.ReactNode) => (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="font-mono-ui text-lg">{value}</div>
    </div>
  );
  return (
    <Modal title={detail.model} onClose={onClose} size="wide">
      <div className="flex flex-col gap-4" data-testid="usage-model-dialog">
        <div className="grid grid-cols-4 gap-3">
          {stat('Cost', <span className="text-signal-cost-foreground">{formatCost(detail.cost)}</span>)}
          {stat('Tokens', formatTokenCount(detail.tokens.processed))}
          {stat('Per 1M tokens', detail.costPerMillion === null ? '—' : <span className="text-signal-cost-foreground">{formatCost(detail.costPerMillion)}</span>)}
          {stat('Cache hit', formatShare(detail.cacheHit))}
        </div>
        <Sparkline data={daily} color={providerColor(detail.provider)} height={72} maxValue={Math.max(...daily, 0) || 1} />
        <ShareBar
          title="Tokens by type"
          parts={[
            { key: 'input', label: 'Input', value: detail.tokens.input },
            { key: 'cacheRead', label: 'Cache read', value: detail.tokens.cacheRead },
            { key: 'cacheWrite', label: 'Cache write', value: detail.tokens.cacheWrite },
            { key: 'output', label: 'Output', value: detail.tokens.output },
          ]}
          format={formatTokenCount}
        />
        {detail.unpricedTokens > 0 && (
          <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm" role="status">
            <TriangleAlert className="h-3.5 w-3.5 text-warning" aria-hidden />
            <span><span className="font-mono-ui">{detail.unpricedTokens.toLocaleString('en-US')}</span> tokens have no known price</span>
            <button type="button" className="ml-auto rounded-md border border-border px-2 py-1 text-xs hover:bg-accent" onClick={() => onSetPrice(detail.model)}>
              Set price
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}
