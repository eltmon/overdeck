// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserPage.test.ts @ c60c07ab2a1
import { describe, expect, it } from 'vitest';

import { parseNetError } from '../net-errors.js';

describe('server browser net errors', () => {
  it.each([
    ['net::ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_REFUSED', -102],
    ['net::ERR_CONNECTION_REFUSED at http://localhost:3000/', 'ERR_CONNECTION_REFUSED', -102],
    [
      'page.goto: net::ERR_HTTP2_PROTOCOL_ERROR at https://localhost:5173/',
      'ERR_HTTP2_PROTOCOL_ERROR',
      -2,
    ],
    ['net::ERR_TLS13_DOWNGRADE_DETECTED', 'ERR_TLS13_DOWNGRADE_DETECTED', -2],
    ['net::ERR_NAME_NOT_RESOLVED', 'ERR_NAME_NOT_RESOLVED', -105],
  ])('reads the whole error name from %j', (errorText, description, code) => {
    expect(parseNetError(errorText)).toEqual({ description, code });
  });

  it('keeps text with no error name as the description, with code -2', () => {
    expect(parseNetError('Navigation failed because page crashed!')).toEqual({
      description: 'Navigation failed because page crashed!',
      code: -2,
    });
  });
});
