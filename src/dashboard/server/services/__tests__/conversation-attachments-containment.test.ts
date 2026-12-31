/** PAN-8238: what counts as a path inside a conversation's attachment folder. */
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let home: string;
beforeEach(() => {
  root = home = realpathSync(mkdtempSync(nodePath.posix.join(tmpdir(), 'pan-8238-attachments-')));
  vi.stubEnv('OVERDECK_HOME', home);
});
afterEach(() => {
  vi.doUnmock('node:path');
  vi.resetModules();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('conversation attachment containment', () => {
  it('takes a file in the folder, and refuses the folder itself and a sibling', async () => {
    const { hasConversationAttachment, isConversationAttachmentPath, isManagedConversationAttachmentPath } = await import('../conversation-attachments.js');
    const all = `${home}/conversation-attachments`;
    const dir = `${all}/conv`;
    for (const folder of [dir, `${all}/conv-2`]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(`${folder}/a.png`, 'bytes');
    }

    expect(await isManagedConversationAttachmentPath(`${dir}/a.png`)).toBe(true);
    expect(await isManagedConversationAttachmentPath(`${dir}/gone.png`)).toBe(true);
    expect(await isManagedConversationAttachmentPath(all)).toBe(false);
    for (const check of [isConversationAttachmentPath, hasConversationAttachment]) {
      expect(await check('conv', `${dir}/a.png`)).toBe(true);
      expect(await check('conv', dir)).toBe(false);
      expect(await check('conv', `${all}/conv-2/a.png`)).toBe(false);
    }
  });

  it('a clean-up keeps the files that quoted mentions name, also in a nested field', async () => {
    home = `${home}/Jörg Test`;
    vi.stubEnv('OVERDECK_HOME', home);
    const { cleanupUnreferencedConversationAttachments } = await import('../conversation-attachments.js');
    const dir = `${home}/conversation-attachments/conv`;
    mkdirSync(dir, { recursive: true });
    for (const file of ['sent.png', 'nested.txt', 'nobody.png']) writeFileSync(`${dir}/${file}`, 'bytes');
    const sessionFile = `${home}/session.jsonl`;
    writeFileSync(sessionFile, [
      { type: 'user', message: { role: 'user', content: `@"${dir}/sent.png"\nlook` } },
      { type: 'attachment', attachment: { type: 'queued_command', prompt: `@"${dir}/nested.txt"\nand this` } },
    ].map((entry) => JSON.stringify(entry)).join('\n'));
    const later = Date.now() / 1000 + 5;
    utimesSync(sessionFile, later, later);

    await cleanupUnreferencedConversationAttachments({ name: 'conv', sessionFile });
    expect(readdirSync(dir).sort()).toEqual(['nested.txt', 'sent.png']);
  });

  it('answers for a path on a drive that does not exist', async () => {
    vi.resetModules();
    vi.doMock('node:path', () => ({ ...nodePath.win32, default: nodePath.win32 }));
    const { isConversationAttachmentPath } = await import('../conversation-attachments.js');
    expect(await isConversationAttachmentPath('conv', 'Z:\\gone\\deeper\\a.png')).toBe(false);
  });
});
