import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { LogoWatermark, MARK_CLASSES, MobileEmptyState, MobileScreenHeader, OverdeckLockup } from '../brand';

describe('phone brand pieces (PAN-5208)', () => {
  it('LogoWatermark is hidden, takes no taps and is faint in both themes', () => {
    const { container } = render(<LogoWatermark />);
    const watermark = container.querySelector('[data-component="logo-watermark"]');
    expect(watermark).not.toBeNull();
    expect(watermark?.getAttribute('aria-hidden')).toBe('true');
    expect(watermark?.classList.contains('pointer-events-none')).toBe(true);
    expect(watermark?.classList.contains('absolute')).toBe(true);
    const svg = watermark?.querySelector('svg');
    expect(svg?.classList.contains('opacity-[0.05]')).toBe(true);
    expect(svg?.classList.contains('dark:opacity-[0.04]')).toBe(true);
  });

  it('OverdeckLockup renders the wordmark and the three mark circles', () => {
    const { container } = render(<OverdeckLockup className="h-6" />);
    expect(screen.getByText('Overdeck')).toBeTruthy();
    const radii = [...container.querySelectorAll('circle')].map((circle) => circle.getAttribute('r'));
    expect(radii).toEqual(['12.5', '4.5', '3.4']);
  });

  it('MobileEmptyState renders the title and the detail', () => {
    const { container } = render(<MobileEmptyState title="Nothing needs you." detail="Questions show up here." />);
    const empty = container.querySelector('[data-component="mobile-empty-state"]');
    expect(empty?.textContent).toContain('Nothing needs you.');
    expect(empty?.textContent).toContain('Questions show up here.');
  });

  it('MobileScreenHeader is a header with the safe-area top padding', () => {
    const { container } = render(<MobileScreenHeader title="Settings" trailing={<button type="button">Go</button>} />);
    const header = container.querySelector('header');
    expect(header).not.toBeNull();
    expect(header?.classList.contains('pt-[env(safe-area-inset-top)]')).toBe(true);
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Go' })).toBeTruthy();
  });

  it('MobileScreenHeader reads the header tokens (PAN-7134)', () => {
    const { container } = render(<MobileScreenHeader leading={<OverdeckLockup className="h-6" />} />);
    expect(container.querySelector('header')).toHaveClass('chrome-control', 'bg-chrome-phone', 'border-chrome-border');
  });

  it('every mark class falls back to its brand color where no header sets one (PAN-7134)', () => {
    const fallbacks = Object.fromEntries(Object.entries(MARK_CLASSES).map(([part, classes]) => [part, classes.match(/#[0-9a-f]{6}/g)]));
    expect(fallbacks).toEqual({
      ring: ['#4f46e5', '#6366f1'], hub: ['#4f46e5', '#6366f1'], satellite: ['#818cf8', '#a5b4fc'], wordmark: ['#2d2d2d', '#f5f0ea'],
    });
    for (const classes of Object.values(MARK_CLASSES)) expect(classes.split(' ').every((name) => /var\(--lockup-(mark|ink),#/.test(name))).toBe(true);
  });
});
