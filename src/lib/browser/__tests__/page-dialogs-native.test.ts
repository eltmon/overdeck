import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import type { ServerTab } from '../host-types.js';
import { installPageDialogs } from '../page-dialogs.js';

// PAN-6050 WI-28 (§4 rule): Electron answers a native tab's JavaScript dialogs itself.

const dialog = () => ({ type: () => 'confirm', message: () => 'Sure?', defaultValue: () => '', accept: vi.fn(async () => undefined), dismiss: vi.fn(async () => undefined) });

const tabOf = (render: 'desktop' | 'server') => {
  const page = new EventEmitter();
  const tab = { render, page: Object.assign(page, { url: () => 'https://example.com/' }), dialog: null, closing: false, viewerSet: new Set(), control: { controller: null } };
  installPageDialogs(tab as unknown as ServerTab);
  return { tab, page };
};

describe('page dialogs on native tabs (ac4)', () => {
  it('holds no dialog on a native tab: Electron already answered it', () => {
    const { tab, page } = tabOf('desktop');
    const opened = dialog();
    page.emit('dialog', opened);
    expect(tab.dialog).toBeNull();
    expect(opened.accept).not.toHaveBeenCalled();
    expect(opened.dismiss).not.toHaveBeenCalled();
  });

  it('still holds a streamed tab\'s dialog for the controller', () => {
    const { tab, page } = tabOf('server');
    page.emit('dialog', dialog());
    expect(tab.dialog).toMatchObject({ type: 'confirm', message: 'Sure?', origin: 'https://example.com' });
  });
});
