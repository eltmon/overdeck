/** PAN-8037 (WI-1) — which control a key presses. */
import { afterEach, describe, expect, it } from 'vitest';
import { keyTarget } from './keyTargets';

function surface(html: string): HTMLElement {
  document.body.innerHTML = `<div id="surface">${html}</div><button id="elsewhere">Elsewhere</button>`;
  return document.getElementById('surface')!;
}

const block = (name: string, attributes = '', field = '') => `
  <div data-key-block="" ${attributes}>
    <input id="${name}-reply" data-key="reply" ${field}>
    <button id="${name}-send" data-key="send" ${field}>Send</button>
  </div>`;

const idOf = (element: HTMLElement | null) => element?.id ?? null;

afterEach(() => {
  document.body.innerHTML = '';
});

describe('keyTarget', () => {
  it('takes the first block that is not answered', () => {
    const row = surface(block('a', 'data-answered=""') + block('b') + block('c'));
    expect(idOf(keyTarget(row, 'send'))).toBe('b-send');
  });

  it('takes the block with the focus, and ignores a focus outside the surface', () => {
    const row = surface(block('a') + block('b'));
    expect(idOf(keyTarget(row, 'reply'))).toBe('a-reply');
    document.getElementById('b-reply')!.focus();
    expect(idOf(keyTarget(row, 'send'))).toBe('b-send');
    document.getElementById('elsewhere')!.focus();
    expect(idOf(keyTarget(row, 'send'))).toBe('a-send');
  });

  it('leaves a question whose answer was sent while a key had put the focus on it', () => {
    const row = surface(block('a', 'data-answered="" tabindex="-1"') + block('b'));
    row.querySelector<HTMLElement>('[data-key-block]')!.focus();
    expect(idOf(keyTarget(row, 'send'))).toBe('b-send');
  });

  it('finds nothing when every block is answered', () => {
    expect(keyTarget(surface(block('a', 'data-answered=""')), 'send')).toBeNull();
  });

  it.each([
    ['disabled', block('a', '', 'disabled')],
    ['in a disabled fieldset', `<fieldset disabled>${block('a')}</fieldset>`],
    ['busy', block('a', '', 'aria-disabled="true"')],
  ])('leaves a control alone that is %s', (_name, html) => {
    expect(keyTarget(surface(html), 'send')).toBeNull();
  });

  it('does not go on to another question when the control of this one is off', () => {
    expect(keyTarget(surface(block('a', '', 'disabled') + block('b')), 'send')).toBeNull();
  });

  it('looks for start and open in the whole surface', () => {
    const row = surface(`<a id="title" data-key="open" href="/issues/PAN-1">Title</a>${block('a')}<button id="go" data-key="start">Start work</button>`);
    expect(idOf(keyTarget(row, 'open'))).toBe('title');
    expect(idOf(keyTarget(row, 'start'))).toBe('go');
  });

  it('counts the options of the question, also the ones that are off', () => {
    const row = surface(`<div data-key-block="">
      <button id="one" data-key="pick" disabled>One</button><button id="two" data-key="pick">Two</button>
    </div>`);
    expect(keyTarget(row, 'pick', 0)).toBeNull();
    expect(idOf(keyTarget(row, 'pick', 1))).toBe('two');
    expect(keyTarget(row, 'pick', 2)).toBeNull();
  });
});
