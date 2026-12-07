/**
 * PAN-6041 (WI-7, PRD §5.7): a sent user message renders its context envelope as collapsed
 * blocks after the text.
 */
import type { BrowserNote, ReviewNote } from '@overdeck/contracts';
import { appendContextEnvelope, browserNotesContext, formatContextEnvelope, reviewNotesContext } from '@overdeck/contracts';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '../../chat-types';
import { UserMessageRow } from '../messageRows';

const note = (id: string): BrowserNote => ({
  id,
  tabId: 'tab-1',
  kind: 'region',
  page: {
    sanitizedUrl: 'https://feature-acme-42.acme.localhost/orders',
    title: 'Orders',
    viewportWidth: 1280,
    viewportHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    capturedAt: '2026-12-06T12:00:00.000Z',
  },
  comment: `Fix ${id}`,
  intent: 'change',
  priority: 'suggestion',
  elements: [],
  regions: [{ x: 0, y: 0, width: 10, height: 10 }],
  styleChanges: [],
  screenshot: null,
  screenshotFailed: false,
  images: [],
  createdAt: '2026-12-06T12:00:00.000Z',
});

const reviewNote = (id: string): ReviewNote => ({
  id,
  path: 'src/a.ts',
  side: 'new',
  startLine: 3,
  endLine: 3,
  comment: 'Why?',
  createdAt: '2026-12-06T12:00:00.000Z',
});

const message = (text: string): ChatMessage => ({ id: 'msg-1', role: 'user', text, createdAt: '2026-12-06T12:00:00Z' });

describe('ContextEnvelopeBlock in UserMessageRow (PAN-6041)', () => {
  it('renders the text and a collapsed browser-notes block that expands to the notes', () => {
    const envelope = formatContextEnvelope([browserNotesContext([note('n1'), note('n2'), note('n3')], { includePageDetails: false })]);
    const { container } = render(<UserMessageRow message={message(appendContextEnvelope('Please look at these.', envelope))} />);

    expect(screen.getByText('Please look at these.')).toBeInTheDocument();
    expect(container.textContent).not.toContain('<overdeck_context');
    const details = container.querySelector('[data-context-envelope] details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(screen.getByText('3 notes from the browser')).toBeInTheDocument();
    expect(screen.getByText('feature-acme-42.acme.localhost/orders')).toBeInTheDocument();

    fireEvent.click(screen.getByText('3 notes from the browser'));
    details.open = true;
    expect(details.querySelector('pre')!.textContent).toContain('## Design Feedback:');
  });

  it('renders a message without an envelope as before', () => {
    const { container } = render(<UserMessageRow message={message('Just text')} />);
    expect(screen.getByText('Just text')).toBeInTheDocument();
    expect(container.querySelector('[data-context-envelope]')).toBeNull();
  });

  it('labels a review-notes entry by its count', () => {
    const envelope = formatContextEnvelope([reviewNotesContext([reviewNote('r1'), reviewNote('r2')], 'issue:PAN-1')]);
    render(<UserMessageRow message={message(envelope)} />);
    expect(screen.getByText('2 review notes')).toBeInTheDocument();
    expect(screen.getByText('issue:PAN-1')).toBeInTheDocument();
  });
});
