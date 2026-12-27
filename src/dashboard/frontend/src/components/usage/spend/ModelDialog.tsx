/**
 * One model's usage (PAN-6056 WI-21, mockup `usage.js` modelDialog): cost,
 * tokens, cost per 1M priced tokens, cache hit, a daily cost chart,
 * tokens by type, and a warning with "Set price" when some tokens have no
 * known price.
 */
import { TriangleAlert } from 'lucide-react';

import { useMoneyFormat } from '../../../lib/displayCurrency';
import { Modal } from '../../shared/Modal';
import { formatShare, formatTokenCount } from '../format';
import type { UsageModelDetail } from '../usageTypes';
import { PlanCost } from './PlanBadge';
import { ShareBar } from './ShareBars';
import { UsageChart } from './UsageChart';

export function ModelDialog({ detail, planShare = 0, onClose, onSetPrice }: {
  detail: UsageModelDetail;
  /** Share of this model's cost served by plan accounts (its breakdown row's planShare). */
  planShare?: number;
  onClose: () => void;
  onSetPrice: (model: string) => void;
}) {
  const { formatCost } = useMoneyFormat();
  // One bucket per point of the model's series, so the dialog reuses the page chart at full width.
  const series = detail.daily.map((point) => ({
    start: point.start,
    byProvider: { [detail.provider]: { cost: point.cost, tokens: point.tokens } },
    total: { cost: point.cost, tokens: point.tokens, unknownCacheWrite: 0 },
  }));
  const hourly = detail.daily.length > 1 && detail.daily[1]!.start - detail.daily[0]!.start < 24 * 60 * 60 * 1000;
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
          {stat('Cost', <PlanCost planShare={planShare}>{formatCost(detail.cost)}</PlanCost>)}
          {stat('Tokens', formatTokenCount(detail.tokens.processed))}
          {stat('Per 1M tokens', detail.costPerMillion === null ? '—' : <span className="text-signal-cost-foreground">{formatCost(detail.costPerMillion)}</span>)}
          {stat('Cache hit', formatShare(detail.cacheHit))}
        </div>
        <UsageChart series={series} metric="cost" hourly={hourly} formatCost={formatCost} />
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
