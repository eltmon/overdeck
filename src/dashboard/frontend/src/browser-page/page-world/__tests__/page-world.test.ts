import { afterEach, describe, expect, it, vi } from 'vitest';

const getElementContext = vi.fn();
vi.mock('react-grab/primitives', () => ({ getElementContext: (element: Element) => getElementContext(element) }));

const { elementContext, getReactMetadata } = await import('../index');

// PAN-6040 (WI-9): the page-world capture (react-grab plus Orca's fiber walk).

function CheckoutButton() {
  return null;
}
function Cart() {
  return null;
}
function ThemeProvider() {
  return null;
}

/** <ThemeProvider><Cart><CheckoutButton><button/></CheckoutButton></Cart></ThemeProvider> as fibers. */
function withFibers(element: Element): Element {
  const provider = { type: ThemeProvider, return: null };
  const cart = { type: Cart, return: provider };
  const checkout = {
    type: CheckoutButton,
    return: cart,
    _debugSource: { fileName: 'webpack-internal:///./src/Cart.tsx?abc', lineNumber: 12, columnNumber: 5 },
  };
  const host = { type: 'button', return: checkout };
  (element as unknown as Record<string, unknown>)['__reactFiber$x1y2'] = host;
  return element;
}

describe('page-world element context (PAN-6040 WI-9)', () => {
  afterEach(() => {
    getElementContext.mockReset();
    document.body.innerHTML = '';
  });

  it('walks the fiber chain for component names and the _debugSource location', () => {
    const button = withFibers(document.createElement('button'));
    expect(getReactMetadata(button)).toEqual({
      reactComponents: '<Cart> <CheckoutButton>',
      sourceFile: 'src/Cart.tsx:12:5',
    });
  });

  it('lists components outermost first, as Orca does (PRD AC: <CheckoutButton> <Cart>)', () => {
    // A chain where Cart renders the element and sits inside CheckoutButton.
    const outer = { type: CheckoutButton, return: null };
    const inner = {
      type: Cart,
      return: outer,
      _debugSource: { fileName: 'src/Cart.tsx', lineNumber: 12, columnNumber: 5 },
    };
    const element = document.createElement('div');
    (element as unknown as Record<string, unknown>)['__reactFiber$ac1'] = { type: 'div', return: inner };
    expect(getReactMetadata(element)).toEqual({ reactComponents: '<CheckoutButton> <Cart>', sourceFile: 'src/Cart.tsx:12:5' });
  });

  it('answers null React data for an element without fibers', () => {
    expect(getReactMetadata(document.createElement('div'))).toEqual({ reactComponents: null, sourceFile: null });
  });

  it("type-checks react-grab's fields and keeps only plain stack frames", async () => {
    getElementContext.mockResolvedValue({
      element: document.body,
      fiber: {},
      selector: 'button.pay',
      htmlPreview: `<button>${'x'.repeat(600)}</button>`,
      componentName: 'CheckoutButton',
      styles: 'color: red;',
      stack: [
        { functionName: 'CheckoutButton', fileName: 'src/Cart.tsx', lineNumber: 12, columnNumber: 5, args: [1] },
        { functionName: 42, fileName: null, lineNumber: Number.NaN },
      ],
    });
    const button = withFibers(document.createElement('button'));
    const context = await elementContext(button);
    expect(context).toEqual({
      selector: 'button.pay',
      htmlPreview: `<button>${'x'.repeat(492)}`,
      componentName: 'CheckoutButton',
      styles: 'color: red;',
      stack: [
        { functionName: 'CheckoutButton', fileName: 'src/Cart.tsx', lineNumber: 12, columnNumber: 5 },
        { functionName: null, fileName: null, lineNumber: null, columnNumber: null },
      ],
      reactComponents: '<Cart> <CheckoutButton>',
      sourceFile: 'src/Cart.tsx:12:5',
    });
    expect(getElementContext).toHaveBeenCalledWith(button);
  });

  it('names the component from the fiber chain when react-grab cannot', async () => {
    getElementContext.mockResolvedValue({ componentName: null, stack: [] });
    const context = await elementContext(withFibers(document.createElement('button')));
    expect(context.componentName).toBe('CheckoutButton');
  });

  it('keeps an empty stack and no component when react-grab throws on an element without fibers', async () => {
    getElementContext.mockRejectedValue(new Error('react-grab broke'));
    expect(await elementContext(document.createElement('div'))).toMatchObject({ componentName: null, stack: [] });
  });

  it('keeps the fiber walk with an empty stack when react-grab throws', async () => {
    getElementContext.mockRejectedValue(new Error('react-grab broke'));
    const context = await elementContext(withFibers(document.createElement('button')));
    expect(context).toMatchObject({
      componentName: 'CheckoutButton',
      stack: [],
      selector: null,
      reactComponents: '<Cart> <CheckoutButton>',
      sourceFile: 'src/Cart.tsx:12:5',
    });
  });

  it('keeps the fiber walk with an empty stack when react-grab gives no answer for 3 seconds (PAN-7815)', async () => {
    vi.useFakeTimers();
    try {
      getElementContext.mockReturnValue(new Promise(() => {}));
      const settled = vi.fn();
      const pending = elementContext(withFibers(document.createElement('button')));
      void pending.then(settled);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledOnce();
      expect(await pending).toEqual({
        selector: null,
        htmlPreview: null,
        componentName: 'CheckoutButton',
        styles: null,
        stack: [],
        reactComponents: '<Cart> <CheckoutButton>',
        sourceFile: 'src/Cart.tsx:12:5',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves no timer behind when react-grab answers', async () => {
    vi.useFakeTimers();
    try {
      getElementContext.mockResolvedValue({ componentName: 'CheckoutButton', stack: [] });
      await elementContext(document.createElement('div'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops fields of the wrong type', async () => {
    getElementContext.mockResolvedValue({ componentName: 42, selector: {}, stack: 'not an array', styles: null });
    const context = await elementContext(document.createElement('div'));
    expect(context).toEqual({
      selector: null,
      htmlPreview: null,
      componentName: null,
      styles: null,
      stack: [],
      reactComponents: null,
      sourceFile: null,
    });
  });
});
