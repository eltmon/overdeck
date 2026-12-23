/**
 * PAN-6952 WI-3 harness: renders the real `BrowserStreamView` (the paused-input prompt's host) in a
 * sized stage box, so Chromium can prove the card's real CSS layout and real pointer/keyboard events.
 * The spec loads it at `/paused-harness?width=<n>&height=<n>&theme=<ledger|broadsheet>&mode=<light|dark>`.
 */
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';

import '../../../src/dashboard/frontend/src/index.css';
import { BrowserStreamView } from '../../../src/dashboard/frontend/src/components/Stage/panes/browser/BrowserStreamView';

function mount(): void {
  const params = new URLSearchParams(window.location.search);
  const width = Number(params.get('width') ?? '800');
  const height = Number(params.get('height') ?? '600');
  document.documentElement.dataset.theme = params.get('theme') ?? 'broadsheet';
  document.documentElement.classList.toggle('dark', params.get('mode') === 'dark');

  const stage = document.createElement('div');
  stage.id = 'stage-box';
  stage.style.display = 'flex';
  stage.style.flexDirection = 'column';
  stage.style.width = `${width}px`;
  stage.style.height = `${height}px`;
  document.getElementById('root')!.appendChild(stage);

  createRoot(stage).render(h(BrowserStreamView, { tabId: 'tab-1' }));
}

if (typeof document !== 'undefined' && document.getElementById('root')) mount();
