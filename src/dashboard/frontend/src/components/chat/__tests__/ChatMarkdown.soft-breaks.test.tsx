/**
 * PAN-7143: user message bubbles keep the line breaks the person typed. With
 * softBreaks, each single newline in prose renders as one <br>; without it,
 * markdown joins the lines as before.
 */
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  getTransport: () => ({ request: vi.fn(), resolveFilePathExists: vi.fn().mockResolvedValue({}) }),
}));

import { ChatMarkdown } from '../ChatMarkdown';

const brCount = (container: HTMLElement) => container.querySelectorAll('br').length;

describe('ChatMarkdown softBreaks (PAN-7143)', () => {
  it('renders each single newline as one line break', () => {
    const { container } = render(<ChatMarkdown text={'first line\nsecond line\nthird line'} softBreaks />);
    expect(brCount(container)).toBe(2);
    expect(container.querySelectorAll('p')).toHaveLength(1);
    expect(container.textContent).toContain('first line');
    expect(container.textContent).toContain('third line');
  });

  it('keeps the default joining without softBreaks', () => {
    const { container } = render(<ChatMarkdown text={'first line\nsecond line'} />);
    expect(brCount(container)).toBe(0);
  });

  it('renders a markdown hard break as one line break, not two', () => {
    const { container } = render(<ChatMarkdown text={'first line  \nsecond line'} softBreaks />);
    expect(brCount(container)).toBe(1);
  });

  it('keeps paragraphs, lists and code blocks unchanged', () => {
    const { container } = render(<ChatMarkdown text={'para one\n\npara two\n\n- a\n- b\n\n```\nx = 1\ny = 2\n```'} softBreaks />);
    expect(container.querySelectorAll('p')).toHaveLength(2);
    expect(container.querySelectorAll('li')).toHaveLength(2);
    expect(brCount(container)).toBe(0);
    expect(container.textContent).toContain('x = 1\ny = 2');
  });
});
