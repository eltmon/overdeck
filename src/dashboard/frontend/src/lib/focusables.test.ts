import { afterEach, describe, expect, it, vi } from 'vitest';
import { focusableElements, wrapTab } from './focusables';

function show(html: string): HTMLElement {
  document.body.innerHTML = `<div id="box" tabindex="-1">${html}</div>`;
  return document.getElementById('box')!;
}
const byId = (id: string) => document.getElementById(id)!;
const ids = (container: HTMLElement) => focusableElements(container).map((element) => element.id);

function tab(container: HTMLElement, shiftKey = false) {
  const event = { key: 'Tab', shiftKey, preventDefault: vi.fn() };
  wrapTab(event, container);
  return event.preventDefault.mock.calls.length > 0;
}

afterEach(() => { document.body.innerHTML = ''; });

describe('focusableElements', () => {
  it('lists the Tab stops in document order', () => {
    expect(ids(show(`
      <button id="a"></button><a id="b" href="/x"></a><p id="text"></p><input id="c"><select id="d"></select>
      <textarea id="e"></textarea><details><summary id="f"></summary></details><div id="g" tabindex="0"></div>
      <div id="h" contenteditable="true"></div>`))).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  });

  it('leaves out what Tab does not reach', () => {
    expect(ids(show(`
      <button id="off" disabled></button><a id="no-href"></a><button id="skipped" tabindex="-1"></button>
      <input id="secret" type="hidden"><div id="fixed" contenteditable="false"></div>
      <div hidden><button id="hidden"></button></div><div inert><button id="inert"></button></div>
      <button id="seen"></button>`))).toEqual(['seen']);
  });

  it('leaves out what the browser calls invisible', () => {
    const box = show('<button id="a"></button><button id="b"></button>');
    byId('a').checkVisibility = () => false;
    byId('b').checkVisibility = () => true;
    expect(ids(box)).toEqual(['b']);
  });

  it('finds the controls in a shadow root at the place of its host', () => {
    const box = show('<button id="a"></button><div id="host"></div><button id="c"></button>');
    byId('host').attachShadow({ mode: 'open' }).innerHTML = '<button id="b"></button>';
    expect(ids(box)).toEqual(['a', 'b', 'c']);
  });
});

describe('wrapTab', () => {
  it('goes round at both ends and starts at an end from the container', () => {
    const box = show('<button id="a"></button><button id="b"></button><button id="c"></button>');
    byId('c').focus();
    expect(tab(box)).toBe(true);
    expect(byId('a')).toHaveFocus();
    expect(tab(box, true)).toBe(true);
    expect(byId('c')).toHaveFocus();
    box.focus();
    tab(box);
    expect(byId('a')).toHaveFocus();
    box.focus();
    tab(box, true);
    expect(byId('c')).toHaveFocus();
  });

  it('leaves a Tab in the middle and every other key to the browser', () => {
    const box = show('<button id="a"></button><button id="b"></button><button id="c"></button>');
    byId('b').focus();
    expect(tab(box)).toBe(false);
    expect(tab(box, true)).toBe(false);
    byId('c').focus();
    const event = { key: 'Enter', shiftKey: false, preventDefault: vi.fn() };
    wrapTab(event, box);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(byId('c')).toHaveFocus();
  });

  it('keeps the focus on a container without a control', () => {
    const box = show('<p>Only words</p>');
    box.focus();
    expect(tab(box)).toBe(true);
    expect(box).toHaveFocus();
  });
});
