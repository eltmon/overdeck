import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('chart.js', () => {
  class Chart {
    static register() {}
    data: { labels: unknown[]; datasets: Array<{ data: unknown[] }> };
    constructor(_canvas: unknown, config: { data: { labels: unknown[]; datasets: Array<{ data: unknown[] }> } }) {
      this.data = config.data;
    }
    update() {}
    destroy() {}
  }
  return { Chart, CategoryScale: {}, Filler: {}, LinearScale: {}, LineController: {}, LineElement: {}, PointElement: {}, Tooltip: {} };
});

import type { UsageModelDetail } from '../../usageTypes';
import { ModelDialog } from '../ModelDialog';

// PAN-6056 WI-21: one model's usage.

afterEach(cleanup);

function detail(over: Partial<UsageModelDetail> = {}): UsageModelDetail {
  return {
    model: 'future-model-x', provider: 'custom', cost: 12.5,
    tokens: { input: 4000, output: 1000, cacheRead: 3000, cacheWrite: 0, processed: 8000 },
    cacheHit: 3000 / 7000, costPerMillion: 1785.71, unpricedTokens: 1000,
    daily: [{ start: 0, cost: 1, tokens: 10 }, { start: 1, cost: 2, tokens: 20 }],
    ...over,
  };
}

describe('ModelDialog', () => {
  it('shows the model stats and the unpriced warning, and Set price asks for its prices', () => {
    const onSetPrice = vi.fn();
    render(<ModelDialog detail={detail()} onClose={vi.fn()} onSetPrice={onSetPrice} />);
    const dialog = screen.getByTestId('usage-model-dialog');
    expect(dialog.textContent).toContain('Per 1M tokens');
    expect(dialog.textContent).toContain('Cache hit');
    expect(dialog.textContent).toContain('43%');
    expect(screen.getByRole('status').textContent).toContain('1,000 tokens have no known price');
    fireEvent.click(screen.getByRole('button', { name: 'Set price' }));
    expect(onSetPrice).toHaveBeenCalledWith('future-model-x');
  });

  it('has no warning when every token is priced', () => {
    render(<ModelDialog detail={detail({ unpricedTokens: 0 })} onClose={vi.fn()} onSetPrice={vi.fn()} />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('marks plan-served cost with the PLAN badge', () => {
    render(<ModelDialog detail={detail()} planShare={1} onClose={vi.fn()} onSetPrice={vi.fn()} />);
    expect(screen.getByTestId('plan-badge').textContent).toBe('PLAN');
  });
});

