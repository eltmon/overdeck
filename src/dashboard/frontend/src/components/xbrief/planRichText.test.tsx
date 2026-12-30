/** PAN-7198: formatted text and links, in the dashboard only. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DocumentViewer } from './document/DocumentViewer.jsx';
import { planRichText } from './planRichText';
import { OWN_ISSUE_URL, renderWithDrawer } from '../issue-link/__tests__/drawerWindow';

const show = (text: string) => render(<>{planRichText.text(text)}</>);

function showPlan(narrative: string, references: unknown[] = []) {
  const doc = {
    xBRIEFInfo: { version: '0.8' },
    plan: {
      title: 'Plan', status: 'draft', narratives: { Problem: narrative }, references,
      autoDecisions: [{ summary: 'D1', rationale: '**Because** of it' }],
      items: [{ id: 'a', title: 'A', status: 'pending', summary: 'A *short* one', narrative: { Action: '1. First\n2. Second' } }],
    },
  };
  return render(<DocumentViewer initial={doc} filename="p.json" modeLabel="Test" readOnly initialPage="plan" rich={planRichText} />);
}

afterEach(cleanup);

describe('planRichText', () => {
  it('formats narratives, summaries and decisions in the viewer', () => {
    showPlan('- one\n- two\n\n| A | B |\n|---|---|\n| 1 | 2 |');
    expect(document.querySelectorAll('.rich li')).toHaveLength(2);
    expect(document.querySelectorAll('.rich table td')).toHaveLength(2);
    screen.getByRole('button', { name: /^Decisions/ }).click();
  });

  it('formats the summary and the narrative of an item, and a decision', async () => {
    showPlan('x');
    (document.querySelector('nav .item') as HTMLElement).click();
    expect((await screen.findByText('short')).tagName).toBe('EM');
    expect(document.querySelectorAll('.rich ol li')).toHaveLength(2);
    screen.getByRole('button', { name: /^Decisions/ }).click();
    expect((await screen.findByText('Because')).tagName).toBe('STRONG');
  });

  it('opens web addresses in a new tab', () => {
    showPlan('See [the issue](https://example.test/1).', [{ uri: 'https://example.test/2', label: 'PAN-1' }]);
    for (const [name, href] of [['the issue', 'https://example.test/1'], ['PAN-1', 'https://example.test/2']] as const) {
      const link = screen.getByRole('link', { name });
      expect(link).toHaveAttribute('href', href);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
  });

  it('PAN-8088 needs-you-links.ac4: opens the drawer from a link to an own issue', () => {
    const openIssue = renderWithDrawer(<>{planRichText.text(`See [PAN-8020](${OWN_ISSUE_URL}).`)}</>);
    expect(fireEvent.click(screen.getByRole('link', { name: 'PAN-8020' }))).toBe(false);
    expect(openIssue).toHaveBeenCalledExactlyOnceWith('PAN-8020', undefined, OWN_ISSUE_URL, undefined);
  });

  it.each(['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', '/api/issues', 'mailto:a@example.test'])('never links to %s', (uri) => {
    showPlan(`[text](${uri})`, [{ uri, label: 'Reference' }]);
    expect(document.querySelectorAll('a')).toHaveLength(0);
    expect(document.body).toHaveTextContent('text');
    expect(document.body).toHaveTextContent(uri);
  });

  it('shows the alternative text of an image and no HTML', () => {
    show('![A chart](https://example.test/x.png) <img src=x onerror=alert(1)> <b>bold</b>');
    expect(document.querySelectorAll('img, b')).toHaveLength(0);
    expect(document.body).toHaveTextContent('A chart');
  });
});
