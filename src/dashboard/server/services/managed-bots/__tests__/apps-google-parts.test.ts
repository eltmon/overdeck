/** PAN-8197: a mail is written by anybody, so its size may cost time once and not squared. */
import { describe, expect, it } from 'vitest';

import { linksOfHtml, wordsOfHtml } from '../apps-google-parts.js';

describe('wordsOfHtml', () => {
  it('keeps the words, and drops what a reader of the page does not see', () => {
    const page = '<html><HEAD><title>T</title></HEAD><style>p { color: red }</style><!-- <p>note</p> --><p class="a">Dear&nbsp;Ada,</p>1 &lt; 2 &#x41;&#66;<br>'
      + '<script>if (1 > 0) run()</SCRIPT >See <a href="https://example.com/x">the plan</a></html>';
    expect(wordsOfHtml(page)).toBe('Dear Ada,\n1 < 2 AB\nSee the plan');
  });

  it('shows what follows an opening that never closes', () => {
    expect(wordsOfHtml('<style>Pay <b>now</b>')).toBe('Pay now');
    expect(wordsOfHtml('<!-- Pay <b>now</b>')).toBe('now');
    expect(wordsOfHtml('Pay <b')).toBe('Pay <b');
  });

  // The time limit of the test is the check: half a minute and more when every opening is searched to the end, and milliseconds when not.
  it.each(['<', '<a', '<!--', '<style>', '<head ', '<script>', '</style', '&', '<br', ' \n', 'href="', "href='"])('reads 300,000 characters of %j within the time of a test', (opening) => {
    const html = opening.repeat(Math.ceil(300_000 / opening.length));
    expect(wordsOfHtml(html).length).toBeLessThanOrEqual(html.length);
    expect(linksOfHtml(html).length).toBeLessThanOrEqual(1);
  }, 5_000);
});

it('linksOfHtml names each address once, however it is written', () => {
  expect(linksOfHtml('<a href="https://a.example/?x=1&amp;y=2">one</a><A HREF=\'https://b.example\'>two</A><img src=https://c.example/p.gif><a href="https://b.example">')).toEqual(['https://a.example/?x=1&y=2', 'https://b.example', 'https://c.example/p.gif']);
});
