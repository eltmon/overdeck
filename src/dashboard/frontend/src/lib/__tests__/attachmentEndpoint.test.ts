import { describe, expect, it } from 'vitest';

import { attachmentEndpoint, HOME_DRAFT_KEY_PREFIX } from '../attachmentEndpoint';

describe('attachmentEndpoint (PAN-6034)', () => {
  it('sends a Home draft key to the draft routes', () => {
    expect(attachmentEndpoint(`${HOME_DRAFT_KEY_PREFIX}0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e`)).toBe(
      '/api/conversation-drafts/0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
    );
  });

  it('sends a conversation name to the conversation routes', () => {
    expect(attachmentEndpoint('swift-otter')).toBe('/api/conversations/swift-otter');
  });
});
