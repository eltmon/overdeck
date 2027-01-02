/** PAN-8428: fields without a visible caption have a name, and keep their grey hint. */
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../../types';
import { AgentDetailView } from '../AgentDetailView';
import { ActionBar } from '../GodView/ActionBar';
import { PlanApprovalDialog } from '../PlanApprovalDialog';
import { PlanCard } from '../chat/PlanCard';

const withQueries = (element: ReactElement) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{element}</QueryClientProvider>,
);

describe('names of fields', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => new Response('{}'))); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('names the time range and the message field of an agent', () => {
    withQueries(<AgentDetailView agentId="agent-pan-1" onClose={vi.fn()} />);
    expect(screen.getByRole('combobox', { name: 'Time range of the history' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message to the agent' })).toHaveAttribute('placeholder', 'Send message to agent...');
  });

  it('names the message field of God View', () => {
    withQueries(<ActionBar agent={{ id: 'agent-pan-1', status: 'running' } as unknown as Agent} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Message' }));
    expect(screen.getByRole('textbox', { name: 'Message to the agent' })).toHaveAttribute('placeholder', 'Type a message to the agent...');
  });

  it('names the answer to a plan, in the dialog and in the conversation', () => {
    const dialog = withQueries(
      <PlanApprovalDialog
        subject={{ id: 'agent-pan-1', pendingProposedPlan: { toolUseId: 't1', askedAt: '2027-01-02T00:00:00Z', plan: 'Do it.' } }}
        isOpen
        onApprove={vi.fn()}
        onRequestChanges={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /request changes/i }));
    expect(screen.getByRole('textbox', { name: 'What should change?' }).getAttribute('placeholder')).toMatch(/^Describe what to change/);
    dialog.unmount();

    withQueries(<PlanCard plan={{ id: 'p1', plan: 'Do it.', status: 'pending', createdAt: '2027-01-02T00:00:00Z' }} conversationName="conv-1" />);
    fireEvent.click(screen.getByRole('button', { name: /request changes/i }));
    expect(screen.getByRole('textbox', { name: 'What should change?' })).toHaveAttribute('placeholder', 'Describe what to change...');
  });
});
