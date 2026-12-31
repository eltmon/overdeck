/** PAN-8072: the one link to an issue. */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { IssueAnchor, keepBrowserMenu, type IssueAnchorProps } from '../IssueAnchor';

const drawer = () => useDashboardStore.getState().drawer;
const onRow = vi.fn();
const onDocumentKey = vi.fn();
let leave: () => void;

beforeEach(() => {
  leave = registerDrawerHost();
  window.history.replaceState(null, '', '/resources');
  useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
  onRow.mockClear();
  onDocumentKey.mockClear();
  document.addEventListener('keydown', onDocumentKey);
});
afterEach(() => {
  document.removeEventListener('keydown', onDocumentKey);
  leave();
});

function renderInRow(props: Partial<IssueAnchorProps> = {}) {
  render(<div onClick={onRow} onContextMenu={onRow}><IssueAnchor issueId="PAN-7" {...props} /></div>);
  return screen.getByRole('link', { name: 'PAN-7' });
}

describe('IssueAnchor', () => {
  it('has the address of the issue with its tab and agent, and passes the other props on', () => {
    const ref = vi.fn();
    const link = renderInRow({ tab: 'terminal', agentId: 'agent pan-7', trackerUrl: 'https://example.com/7', ref, title: 'A title', tabIndex: -1 });
    expect(link).toHaveAttribute('href', '/issues/PAN-7?tab=terminal&agent=agent+pan-7');
    expect(link).toHaveAttribute('title', 'A title');
    expect(link).toHaveAttribute('tabindex', '-1');
    expect(link).toHaveAttribute('draggable', 'false');
    expect(link).not.toHaveAttribute('class');
    expect(link).not.toHaveAttribute('trackerurl');
    expect(ref).toHaveBeenCalledWith(link);
  });

  it('opens the drawer on a plain click, which does not reach the row', () => {
    const link = renderInRow({ tab: 'plan', trackerUrl: 'https://example.com/7' });
    expect(fireEvent.click(link)).toBe(false);
    expect(drawer()).toMatchObject({ issueId: 'PAN-7', tab: 'plan', trackerUrl: 'https://example.com/7' });
    expect(window.location.pathname).toBe('/resources');
    expect(onRow).not.toHaveBeenCalled();
  });

  it('runs onOpen in place of the drawer', () => {
    const onOpen = vi.fn();
    expect(fireEvent.click(renderInRow({ onOpen }))).toBe(false);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(drawer().issueId).toBeNull();
  });

  it.each([
    ['Ctrl', 'click', { ctrlKey: true }],
    ['Command', 'click', { metaKey: true }],
    ['Shift', 'click', { shiftKey: true }],
    ['middle', 'auxclick', { button: 1 }],
  ])('leaves a %s click to the browser', (_name, type, init) => {
    const onOpen = vi.fn();
    const link = renderInRow({ onOpen });
    expect(fireEvent(link, new MouseEvent(type, { bubbles: true, cancelable: true, ...init }))).toBe(true);
    expect(onOpen).not.toHaveBeenCalled();
    expect(drawer().issueId).toBeNull();
    expect(onRow).not.toHaveBeenCalled();
  });

  it('keeps Enter from the listeners on document, and leaves its click to the browser', () => {
    const onKeyDown = vi.fn();
    expect(fireEvent.keyDown(renderInRow({ onKeyDown }), { key: 'Enter' })).toBe(true);
    expect(onDocumentKey).not.toHaveBeenCalled();
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it('opens on Space, once for a held key, and leaves every other key alone', () => {
    const onOpen = vi.fn();
    const link = renderInRow({ onOpen });
    expect(fireEvent.keyDown(link, { key: ' ' })).toBe(false);
    expect(fireEvent.keyDown(link, { key: ' ', repeat: true })).toBe(false);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onDocumentKey).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(link, { key: 'j' })).toBe(true);
    expect(onDocumentKey).toHaveBeenCalledTimes(1);
  });

  it('keepBrowserMenu holds a right click back from the row and does not prevent it', () => {
    expect(fireEvent.contextMenu(renderInRow({ onContextMenu: keepBrowserMenu }))).toBe(true);
    expect(onRow).not.toHaveBeenCalled();
  });
});
