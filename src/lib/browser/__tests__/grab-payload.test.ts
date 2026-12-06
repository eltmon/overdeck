import { BrowserElementContext, BrowserGrabPage } from '@overdeck/contracts';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { clampGrabPayload, GRAB_BUDGET } from '../design/grab-payload.js';

// PAN-6040 (WI-10): the server re-clamps and redacts whatever a tab's page scripts report.

const raw = (target: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  page: {
    sanitizedUrl: 'https://shop.example/cart?token=abc#top',
    title: 'Cart',
    viewportWidth: 1280,
    viewportHeight: 800,
    scrollX: 0,
    scrollY: 120,
    devicePixelRatio: 2,
    capturedAt: '2026-12-05T21:00:00.000Z',
  },
  target: {
    tagName: 'button',
    selector: '#checkout',
    textSnippet: 'Checkout',
    htmlSnippet: '<button id="checkout">Checkout</button>',
    attributes: { id: 'checkout' },
    accessibility: { role: 'button', accessibleName: 'Checkout' },
    rectViewport: { x: 1, y: 2, width: 3, height: 4 },
    rectPage: { x: 1, y: 122, width: 3, height: 4 },
    computedStyles: { display: 'block' },
    ...target,
  },
  nearbyText: ['Total $12'],
  ancestorPath: ['body', 'main'],
  ...extra,
});

const decodes = (value: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(BrowserElementContext)(value));

describe('clampGrabPayload', () => {
  it('returns null for a non-object input or a missing page or target', () => {
    expect(clampGrabPayload(null)).toBeNull();
    expect(clampGrabPayload('payload')).toBeNull();
    expect(clampGrabPayload(42)).toBeNull();
    expect(clampGrabPayload({ target: {} })).toBeNull();
    expect(clampGrabPayload({ page: {} })).toBeNull();
  });

  it('returns a payload whose target decodes as BrowserElementContext', () => {
    const payload = clampGrabPayload(raw())!;
    expect(decodes(payload.target)).toBe(true);
    expect(Option.isSome(Schema.decodeUnknownOption(BrowserGrabPage)(payload.page))).toBe(true);
    expect(payload.target).toMatchObject({
      tagName: 'button',
      nearbyText: ['Total $12'],
      ancestorPath: ['body', 'main'],
      componentName: null,
      source: null,
      stack: [],
      accessibility: { role: 'button', accessibleName: 'Checkout', ariaLabel: null, ariaLabelledBy: null },
    });
    expect(payload.target.computedStyles.display).toBe('block');
    expect(payload.target.computedStyles.color).toBe('');
  });

  it('cuts a 5000-character htmlSnippet to 4096 characters plus " (truncated)"', () => {
    const payload = clampGrabPayload(raw({ htmlSnippet: 'x'.repeat(5000) }))!;
    expect(payload.target.htmlSnippet).toBe(`${'x'.repeat(GRAB_BUDGET.htmlSnippetMaxLength)} (truncated)`);
  });

  it('redacts secret-looking attribute values and drops a javascript: href', () => {
    const payload = clampGrabPayload(
      raw({
        attributes: {
          href: 'javascript:alert(1)',
          src: 'https://cdn.example/a.png?session_id=abc',
          title: 'session_id=abc',
          'aria-label': 'Pay',
          onclick: 'steal()',
          'data-api_key': 'x',
        },
      }),
    )!;
    expect(payload.target.attributes).toEqual({
      src: '[redacted]',
      title: '[redacted]',
      'aria-label': 'Pay',
    });
  });

  it('strips the query and hash of a URL attribute', () => {
    const payload = clampGrabPayload(raw({ attributes: { href: 'https://shop.example/pay?x=1#y' } }))!;
    expect(payload.target.attributes.href).toBe('https://shop.example/pay');
  });

  it('strips the page URL query and hash, preferring the server document URL', () => {
    expect(clampGrabPayload(raw())!.page.sanitizedUrl).toBe('https://shop.example/cart');
    expect(clampGrabPayload(raw(), 'https://real.example/page?q=1#h')!.page.sanitizedUrl).toBe(
      'https://real.example/page',
    );
    expect(clampGrabPayload(raw(), 'chrome://settings')!.page.sanitizedUrl).toBe('');
  });

  it('clamps and redacts the page-world React data', () => {
    const frames = Array.from({ length: 25 }, (_, i) => ({
      functionName: `F${i}`,
      fileName: 'src/Cart.tsx',
      lineNumber: i,
      columnNumber: Number.NaN,
    }));
    const payload = clampGrabPayload(
      raw({}, {
        componentName: 'CheckoutButton',
        source: { functionName: 'CheckoutButton', fileName: 'src/Cart.tsx', lineNumber: 12, columnNumber: 5 },
        stack: [...frames, 'not a frame'],
      }),
    )!;
    expect(payload.target.componentName).toBe('CheckoutButton');
    expect(payload.target.source).toEqual({
      functionName: 'CheckoutButton',
      fileName: 'src/Cart.tsx',
      lineNumber: 12,
      columnNumber: 5,
    });
    expect(payload.target.stack).toHaveLength(20);
    expect(payload.target.stack[0]).toEqual({ functionName: 'F0', fileName: 'src/Cart.tsx', lineNumber: 0, columnNumber: null });
    expect(decodes(payload.target)).toBe(true);
    const secret = clampGrabPayload(raw({}, { componentName: 'ApiKeyProvider_password' }))!;
    expect(secret.target.componentName).toBe('[redacted]');
  });

  it('caps nearby text at 10 entries of 200 characters', () => {
    const payload = clampGrabPayload(raw({}, { nearbyText: Array.from({ length: 12 }, () => 'y'.repeat(300)) }))!;
    expect(payload.target.nearbyText).toHaveLength(10);
    expect(payload.target.nearbyText[0]).toBe(`${'y'.repeat(200)} (truncated)`);
    expect(decodes(payload.target)).toBe(true);
  });
});
