/**
 * Tokens and cost of an agent on a custom gateway (PAN-8204). The word after the
 * amount says what it rests on, and an unknown cost never reads as zero.
 */
import { settingsPathText, type CostBasis, type DirectoryGatewayUsage } from '@overdeck/contracts';

import { cn } from '../../../lib/utils';
import { Money } from '../../shared/Money';
import { formatTokenCount } from '../../usage/format';

const PRICES = settingsPathText('custom-gateways');
const BASIS_TITLE: Record<CostBasis, string> = {
  reported: 'The gateway reported this amount.',
  estimated: `Computed from the tokens and the prices in ${PRICES}.`,
  unknown: `The gateway reported no amount, and a price or the token count is missing. Prices are set in ${PRICES} and apply to later replies.`,
};

export function UsageGateway({ usage, className }: { usage: DirectoryGatewayUsage; className?: string }) {
  const { tokens, costUsd, basis } = usage;
  return (
    <span data-component="gateway-usage" data-basis={basis} className={cn('font-mono-ui tabular-nums', className)}>
      {tokens ? `${formatTokenCount(tokens.input)} in · ${formatTokenCount(tokens.output)} out` : 'tokens unknown'}
      {' · '}
      <span title={BASIS_TITLE[basis]} className="whitespace-nowrap">
        {costUsd === null || basis === 'unknown' ? 'cost unknown' : <><Money usd={costUsd} className="text-signal-cost" /> {basis}</>}
      </span>
    </span>
  );
}
