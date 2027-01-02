/**
 * PAN-6990 WI-5 (FR-6, FR-7, FR-8): the No project group header shares the
 * project header's structure — role, aria-level, class and a single
 * data-group-label child holding the mark and the name.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('../styles/command-deck.module.css', () => ({
  default: {
    convSectionHeader: 'convSectionHeader',
    convProjectGroupHeader: 'convProjectGroupHeader',
    convProjectGroupOpen: 'convProjectGroupOpen',
    convProjectGroupInert: 'convProjectGroupInert',
    convSectionCount: 'convSectionCount',
  },
}));

import { ProjectGroupHeader } from '../conversationProjectGroups';
import { NO_PROJECT_KEY } from '../projectsData';

describe('ProjectGroupHeader (PAN-6990)', () => {
  it('gives a project header and the No project header the same structure, role and class', () => {
    render(
      <div>
        <ProjectGroupHeader projectKey="alpha" label="Alpha" working={1} onOpenProject={vi.fn()} />
        <ProjectGroupHeader projectKey={NO_PROJECT_KEY} label="No project" working={0} />
      </div>,
    );
    // PAN-8429: the header is a row of the conversation tree, without a tab stop.
    const headers = screen.getAllByRole('treeitem');
    expect(headers).toHaveLength(2);
    for (const header of headers) {
      expect(header).toHaveAttribute('aria-level', '1');
      expect(header).not.toHaveAttribute('tabindex');
    }
    const [alphaHeader, noProjectHeader] = headers;

    expect(alphaHeader!.className).toBe(noProjectHeader!.className);

    const alphaLabel = alphaHeader!.querySelector('[data-group-label]');
    const noProjectLabel = noProjectHeader!.querySelector('[data-group-label]');
    expect(alphaLabel).not.toBeNull();
    expect(noProjectLabel).not.toBeNull();
    expect(alphaHeader!.querySelectorAll('[data-group-label]')).toHaveLength(1);
    expect(noProjectHeader!.querySelectorAll('[data-group-label]')).toHaveLength(1);
    expect(alphaLabel!.textContent).toContain('Alpha');
    expect(noProjectLabel!.textContent).toContain('No project');
    expect(alphaLabel!.querySelector('[data-mark]')).not.toBeNull();
    expect(noProjectLabel!.querySelector('[data-mark]')).not.toBeNull();

    expect(alphaHeader!.querySelector('[data-mark]')).toHaveAttribute('data-mark', 'project');
    const noProjectMark = noProjectHeader!.querySelector('[data-mark]');
    expect(noProjectMark).toHaveAttribute('data-mark', 'no-project');
    expect(noProjectMark).toHaveClass('border-dashed');

    expect(alphaLabel!.tagName).toBe('BUTTON');
    expect(noProjectLabel!.tagName).not.toBe('BUTTON');

    const counts = screen.getAllByText(/working|idle/);
    expect(counts).toHaveLength(2);
  });
});
