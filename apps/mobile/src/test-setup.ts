/**
 * PAN-7804: happy-dom 21 has Element.animate, and its Animation.cancel() rejects `finished`
 * without a handler, which no browser reports. Tests run without it, as with version 20.
 */
if (typeof Element !== 'undefined') {
  delete (Element.prototype as Partial<Element>).animate;
}

export {};
