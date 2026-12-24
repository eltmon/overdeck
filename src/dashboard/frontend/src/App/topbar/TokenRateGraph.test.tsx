import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { TokenRateView } from '../../lib/tokenRate';
import { TokenRateGraph } from './TokenRateGraph';

function draw(view: TokenRateView): { svg: HTMLElement; path: string } {
  render(<TokenRateGraph view={view} width={48} height={16} />);
  const svg = screen.getByTestId('token-rate-graph');
  return { svg, path: svg.querySelector('path')!.getAttribute('d')! };
}

const active = (points: Array<number | null>): TokenRateView => ({ kind: 'active', perMinute: 1, points });

describe('TokenRateGraph (PAN-7208)', () => {
  it('draws output from zero at the bottom to the highest minute at the top, in the running colour', () => {
    const { svg, path } = draw(active([0, 50, 100]));
    expect(svg).toHaveAttribute('data-state', 'active');
    expect(svg).toHaveClass('text-state-live');
    expect(svg).toHaveAttribute('width', '48');
    expect(svg).toHaveAttribute('height', '16');
    expect(path).toBe('M1 15h0L24 8L47 1');
  });

  it('starts a new segment after a gap', () => {
    const { path } = draw(active([100, 100, null, 100, null]));
    expect(path).toBe('M1 1h0L12.5 1M35.5 1h0');
  });

  it('draws equal minutes as one line at the top', () => {
    expect(draw(active([7, 7, 7])).path).toBe('M1 1h0L24 1L47 1');
  });

  it('draws one flat grey line when idle', () => {
    const { svg, path } = draw({ kind: 'idle' });
    expect(svg).toHaveAttribute('data-state', 'idle');
    expect(svg).toHaveClass('text-state-waiting');
    expect(svg).not.toHaveAttribute('stroke-dasharray');
    expect(path).toBe('M1 15H47');
  });

  it('draws the same line dashed when the rate is missing', () => {
    const { svg, path } = draw({ kind: 'missing' });
    expect(svg).toHaveAttribute('data-state', 'missing');
    expect(svg).toHaveClass('text-state-waiting');
    expect(svg).toHaveAttribute('stroke-dasharray', '2 2');
    expect(path).toBe('M1 15H47');
  });
});
