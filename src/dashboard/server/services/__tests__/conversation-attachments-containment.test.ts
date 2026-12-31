/** PAN-8238: what counts as a path inside a conversation's attachment folder. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(nodePath.posix.join(tmpdir(), 'pan-8238-attachments-')));
  vi.stubEnv('OVERDECK_HOME', home);
});
afterEach(() => {
  vi.doUnmock('node:path');
  vi.resetModules();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('conversation attachment containment', () => {
  it('takes a file in the folder, and refuses the folder itself and a sibling', async () => {
    const { hasConversationAttachment, isConversationAttachmentPath, isManagedConversationAttachmentPath } = await import('../conversation-attachments.js');
    const root = `${home}/conversation-attachments`;
    const dir = `${root}/conv`;
    for (const folder of [dir, `${root}/conv-2`]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(`${folder}/a.png`, 'bytes');
    }

    expect(await isManagedConversationAttachmentPath(`${dir}/a.png`)).toBe(true);
    expect(await isManagedConversationAttachmentPath(`${dir}/gone.png`)).toBe(true);
    expect(await isManagedConversationAttachmentPath(root)).toBe(false);
    for (const check of [isConversationAttachmentPath, hasConversationAttachment]) {
      expect(await check('conv', `${dir}/a.png`)).toBe(true);
      expect(await check('conv', dir)).toBe(false);
      expect(await check('conv', `${root}/conv-2/a.png`)).toBe(false);
    }
  });

  it('answers for a path on a drive that does not exist', async () => {
    vi.resetModules();
    vi.doMock('node:path', () => ({ ...nodePath.win32, default: nodePath.win32 }));
    const { isConversationAttachmentPath } = await import('../conversation-attachments.js');
    expect(await isConversationAttachmentPath('conv', 'Z:\\gone\\deeper\\a.png')).toBe(false);
  });
});
