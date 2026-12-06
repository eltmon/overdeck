import { afterEach, describe, expect, it } from 'vitest';

import { elementContext } from '../index';

// PAN-6040 (WI-8): the isolated-world element context (Orca's extraction, in TypeScript).

const mount = (html: string): void => {
  document.body.innerHTML = html;
};

describe('element context script (PAN-6040 WI-8)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.title = '';
  });

  it("never reports a password input's value", () => {
    mount(
      '<form id="login"><input type="password" name="pw" value="hunter2-secret-value"><input type="hidden" name="t" value="tok-123"></form>',
    );
    const form = document.getElementById('login')!;
    (form.querySelector('input') as HTMLInputElement).value = 'typed-secret-value';
    const fromForm = JSON.stringify(elementContext(form));
    expect(fromForm).not.toContain('hunter2-secret-value');
    expect(fromForm).not.toContain('tok-123');
    expect(fromForm).not.toContain('typed-secret-value');
    const fromInput = JSON.stringify(elementContext(form.querySelector('input')!));
    expect(fromInput).not.toContain('hunter2-secret-value');
    expect(fromInput).not.toContain('typed-secret-value');
  });

  it('redacts a secret-looking attribute value', () => {
    mount('<a id="link" href="https://shop.example/pay?api_key=123" data-x="api_key=1">Pay</a>');
    const context = elementContext(document.getElementById('link')!);
    expect(context.target.attributes.href).toBe('[redacted]');
    expect(context.target.attributes).not.toHaveProperty('data-x');
    expect(context.target.htmlSnippet).not.toContain('api_key=123');
  });

  it('strips the query and hash of a safe URL attribute', () => {
    mount('<a id="link" href="https://shop.example/pay?x=1#y">Pay</a>');
    expect(elementContext(document.getElementById('link')!).target.attributes.href).toBe(
      'https://shop.example/pay',
    );
  });

  it('builds a selector that resolves back to a nested li:nth-child(2)', () => {
    mount('<main><ul><li>One</li><li>Two</li><li>Three</li></ul><ul><li>Four</li><li>Five</li></ul></main>');
    const target = document.querySelector('main > ul:nth-of-type(2) > li:nth-child(2)')!;
    const { selector } = elementContext(target).target;
    expect(document.querySelectorAll(selector)).toHaveLength(1);
    expect(document.querySelector(selector)).toBe(target);
  });

  it('reports the 16 computed styles', () => {
    mount('<button id="pay" style="margin: 4px">Pay</button>');
    const { computedStyles } = elementContext(document.getElementById('pay')!).target;
    expect(Object.keys(computedStyles).sort()).toEqual(
      [
        'backgroundColor', 'border', 'borderRadius', 'color', 'display', 'fontFamily', 'fontSize',
        'fontWeight', 'height', 'lineHeight', 'margin', 'padding', 'position', 'textAlign', 'width', 'zIndex',
      ].sort(),
    );
    expect(computedStyles.margin).toBe('4px');
  });

  it('reports text, accessibility, nearby text, ancestors and the page', () => {
    document.title = 'Cart';
    mount('<section role="region"><p>Total $12</p><button id="pay" class="btn primary">Checkout</button><p>Free shipping</p></section>');
    const context = elementContext(document.getElementById('pay')!);
    expect(context.target).toMatchObject({
      tagName: 'button',
      selector: 'button#pay',
      textSnippet: 'Checkout',
      cssClasses: 'btn primary',
      reactComponents: null,
      sourceFile: null,
      accessibility: { role: 'button', accessibleName: 'Checkout', ariaLabel: null, ariaLabelledBy: null },
    });
    expect(context.nearbyText).toEqual(['Total $12', 'Free shipping']);
    expect(context.ancestorPath).toEqual(['section[role=region]', 'body']);
    expect(context.page.title).toBe('Cart');
    expect(context.page.capturedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('cuts a long HTML snippet with " (truncated)"', () => {
    mount(`<div id="big">${'x'.repeat(5000)}</div>`);
    const { htmlSnippet } = elementContext(document.getElementById('big')!).target;
    expect(htmlSnippet.endsWith(' (truncated)')).toBe(true);
    expect(htmlSnippet.length).toBe(4096 + ' (truncated)'.length);
  });
});
