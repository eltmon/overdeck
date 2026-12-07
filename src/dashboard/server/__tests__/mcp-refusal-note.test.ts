/**
 * PAN-6291 WI-2: the refusal note the `/mcp` route leaves for the funnel middleware is keyed by the
 * request's source, so a `modify()`d copy of the request reads the same note.
 */
import { Option } from 'effect';
import { HttpServerRequest } from 'effect/unstable/http';
import { describe, expect, it } from 'vitest';

import { mcpRefusalNoteOf, noteMcpRefusal } from '../mcp-refusal-note.js';

function makeRequest() {
  return HttpServerRequest.fromWeb(new Request('http://dashboard.test/mcp', { method: 'POST', body: '{}' }));
}

describe('mcp refusal note (PAN-6291 D-5)', () => {
  it('reads a note back from the modified copy of the noted request', () => {
    const request = makeRequest();
    const note = { reason: 'unsupported-protocol-version', expectedProbe: true };
    noteMcpRefusal(request, note);
    expect(mcpRefusalNoteOf(request.modify({ remoteAddress: Option.some('127.0.0.1') }))).toEqual(note);
    expect(mcpRefusalNoteOf(request)).toEqual(note);
  });

  it('reads null for a request that was never noted and for a different request', () => {
    const noted = makeRequest();
    noteMcpRefusal(noted, { reason: 'invalid-json', expectedProbe: false });
    expect(mcpRefusalNoteOf(makeRequest())).toBeNull();
  });
});
