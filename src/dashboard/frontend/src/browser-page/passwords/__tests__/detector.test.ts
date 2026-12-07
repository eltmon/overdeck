import { afterEach, describe, expect, it, vi } from 'vitest';

import { installBrowserPasswordDetector } from '../detector';

// PAN-6046 (PRD D-6): the detector serves the top frame only, and observes nothing before `enable`.

afterEach(() => {
  vi.restoreAllMocks();
});

describe('installBrowserPasswordDetector', () => {
  it('installs no listener and never reports in a subframe', () => {
    vi.spyOn(window, 'top', 'get').mockReturnValue({} as Window);
    const addListener = vi.spyOn(document, 'addEventListener');
    const send = vi.fn();
    expect(installBrowserPasswordDetector({ send })).toBeNull();
    expect(addListener).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('observes nothing in the top frame until the host enables it', () => {
    const addListener = vi.spyOn(document, 'addEventListener');
    const send = vi.fn();
    const control = installBrowserPasswordDetector({ send });
    expect(control).not.toBeNull();
    expect(addListener).not.toHaveBeenCalled();
    control!.enable({ reportPageForms: false });
    expect(addListener.mock.calls.map(([type]) => type)).toEqual([
      'input',
      'submit',
      'keydown',
      'click',
      'focusin',
      'focusout',
    ]);
    // A second enable keeps the running detector.
    control!.enable({ reportPageForms: false });
    expect(addListener).toHaveBeenCalledTimes(6);
  });

  it('answers a fill for an unknown field with field-gone', () => {
    const send = vi.fn();
    const control = installBrowserPasswordDetector({ send })!;
    control.enable({ reportPageForms: false });
    control.fill({ requestId: 'r1', fieldToken: 'missing', username: null, password: ['p', 'w'].join('') });
    expect(send).toHaveBeenCalledWith('fillResult', { requestId: 'r1', ok: false, reason: 'field-gone' });
  });
});
