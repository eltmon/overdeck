import type { BrowserDesignTool } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDesignOverlay, type DesignOverlay } from '../index';
import {
  addButton,
  drag,
  enableShadowHitTesting,
  hover,
  place,
  press,
  resetLayout,
  rightClick,
  THEME,
} from './overlay-fixtures';

// PAN-6040 (WI-6): Region, Erase, Grab clicks and DOM navigation in the overlay.

describe('Design Mode overlay tools (PAN-6040 WI-6)', () => {
  let overlay: DesignOverlay;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    resetLayout();
    overlay = createDesignOverlay();
  });

  afterEach(() => {
    overlay.stop();
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  const start = (tool: BrowserDesignTool) => overlay.start({ tool, theme: THEME, allowUntrustedEvents: true });
  const labels = () => overlay.drain().state!.selection.map((target) => target.label);

  describe('Region', () => {
    it('selects the three buttons under a marquee, not their wrapper', () => {
      const wrapper = place(document.createElement('div'), 0, 0, 300, 60);
      wrapper.className = 'toolbar';
      document.body.appendChild(wrapper);
      for (const [i, id] of ['save', 'share', 'print'].entries()) {
        const button = document.createElement('button');
        button.id = id;
        wrapper.appendChild(button);
        place(button, 10 + i * 100, 10, 80, 30);
      }
      start('region');
      drag({ x: 0, y: 0 }, { x: 310, y: 70 });
      const state = overlay.drain().state!;
      expect(state.selection.map((target) => target.label).sort()).toEqual(['button#print', 'button#save', 'button#share']);
      expect(state.regions).toEqual([]);
    });

    it('reports the marquee while dragging', () => {
      start('region');
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
      document.body.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 50, clientY: 40 }));
      expect(overlay.drain().state!.region).toEqual({ x: 10, y: 10, width: 40, height: 30 });
      document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: 50, clientY: 40 }));
      expect(overlay.drain().state!.region).toBeNull();
    });

    it('records one region over empty space', () => {
      start('region');
      drag({ x: 500, y: 500 }, { x: 600, y: 580 });
      const state = overlay.drain().state!;
      expect(state.selection).toEqual([]);
      expect(state.regions).toEqual([{ id: expect.any(String), rect: { x: 500, y: 500, width: 100, height: 80 } }]);
    });

    it('records nothing for a 2×2 drag', () => {
      start('region');
      drag({ x: 500, y: 500 }, { x: 502, y: 502 });
      const state = overlay.drain().state!;
      expect(state.selection).toEqual([]);
      expect(state.regions).toEqual([]);
    });
  });

  describe('Erase', () => {
    it('removes the selected element under the pointer', () => {
      const a = addButton('a', 0, 0);
      const b = addButton('b', 100, 0);
      start('select');
      press(a);
      press(b, { shiftKey: true });
      overlay.setTool('erase');
      press(a);
      expect(labels()).toEqual(['button#b']);
    });

    it('removes a region under the pointer', () => {
      start('region');
      drag({ x: 500, y: 500 }, { x: 600, y: 580 });
      overlay.setTool('erase');
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 550, clientY: 540 }));
      expect(overlay.drain().state!.regions).toEqual([]);
    });
  });

  describe('Grab', () => {
    it('a left click holds the element, selects it and emits picked', () => {
      const a = addButton('a', 0, 0);
      start('grab');
      press(a);
      const batch = overlay.drain();
      expect(batch.state!.held).toMatchObject({ label: 'button#a' });
      expect(batch.state!.selection.map((t) => t.label)).toEqual(['button#a']);
      expect(batch.events).toEqual([{ kind: 'picked', id: batch.state!.held!.id, label: 'button#a' }]);
    });

    it('a right click emits menu at the pointer and adds the element to the selection (Add a note)', () => {
      const a = addButton('a', 0, 0);
      const pageListener = vi.fn();
      a.addEventListener('contextmenu', pageListener);
      start('grab');
      rightClick(a);
      const batch = overlay.drain();
      expect(pageListener).not.toHaveBeenCalled();
      expect(batch.events).toEqual([{ kind: 'menu', id: expect.any(String), label: 'button#a', x: 20, y: 10 }]);
      expect(batch.state!.selection.map((t) => t.label)).toEqual(['button#a']);
      expect(batch.state!.selection[0]!.id).toBe((batch.events[0] as { id: string }).id);
      expect(batch.state!.held).toBeNull();
    });

    it('drops the held pick on a tool switch and when its element leaves the DOM', async () => {
      const a = addButton('a', 0, 0);
      const b = addButton('b', 100, 0);
      start('grab');
      press(a);
      overlay.setTool('select');
      expect(overlay.drain().state!.held).toBeNull();
      overlay.setTool('grab');
      press(b);
      expect(overlay.drain().state!.held).toMatchObject({ label: 'button#b' });
      b.remove();
      await Promise.resolve();
      expect(overlay.drain().state!.held).toBeNull();
    });
  });

  describe('DOM navigation', () => {
    it("nav('parent') from a span in a button holds the button", () => {
      const button = addButton('pay', 0, 0, 100, 30);
      const span = place(document.createElement('span'), 10, 5, 30, 20);
      button.appendChild(span);
      start('grab');
      press(span);
      expect(overlay.drain().state!.held).toMatchObject({ label: 'span' });
      overlay.nav('parent');
      expect(overlay.drain().state!.held).toMatchObject({ label: 'button#pay' });
      overlay.nav('child');
      expect(overlay.drain().state!.held).toMatchObject({ label: 'span' });
    });

    it('moves the hover between siblings when nothing is held', () => {
      const a = addButton('a', 0, 0);
      addButton('b', 100, 0);
      start('select');
      hover(a);
      overlay.nav('next');
      expect(overlay.drain().state!.hover).toMatchObject({ label: 'button#b' });
      overlay.nav('previous');
      expect(overlay.drain().state!.hover).toMatchObject({ label: 'button#a' });
    });

    it('crosses an open shadow root boundary', () => {
      const shadowHost = place(document.createElement('x-card'), 0, 0, 200, 100);
      document.body.appendChild(shadowHost);
      const root = shadowHost.attachShadow({ mode: 'open' });
      enableShadowHitTesting(root);
      const inner = place(document.createElement('button'), 10, 10, 50, 20);
      inner.id = 'inner';
      root.appendChild(inner);
      start('grab');
      press(inner);
      expect(overlay.drain().state!.held).toMatchObject({ label: 'button#inner' });
      overlay.nav('parent');
      expect(overlay.drain().state!.held).toMatchObject({ label: 'x-card' });
    });
  });
});
