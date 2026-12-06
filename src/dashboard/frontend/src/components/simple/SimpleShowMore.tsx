/** PAN-6033 — Show more for a Simple Home group: SIMPLE_GROUP_LIMIT rows, Simple copy. */
import type { ReactNode } from 'react';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { ShowMore } from '../home/sheet/ShowMore';
import { SIMPLE_GROUP_LIMIT } from '../home/sheet/sheetLimits';

function moreLabel(n: number): string {
  return SIMPLE_STRINGS.home.showMore.replace('{n}', String(n));
}

export function SimpleShowMore({ rows }: { rows: ReactNode[] }) {
  return <ShowMore rows={rows} limit={SIMPLE_GROUP_LIMIT} moreLabel={moreLabel} fewerLabel={SIMPLE_STRINGS.home.showFewer} />;
}
