import { afterEach, describe, expect, it, vi } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<object>()), execFile }));

import { notificationCommand, sendDesktopNotification } from '../desktop-notification.js';

const TITLE = 'Tests "$(id)"';
const MESSAGE = "It's `done`; Remove-Item";

describe('notificationCommand (PAN-8130)', () => {
  it('gives the texts as arguments on Linux and macOS', () => {
    expect(notificationCommand(TITLE, MESSAGE, 'linux', {})).toEqual({ command: 'notify-send', args: ['--', TITLE, MESSAGE] });
    const mac = notificationCommand(TITLE, MESSAGE, 'darwin', {});
    expect(mac.command).toBe('osascript');
    expect(mac.args.slice(-2)).toEqual([TITLE, MESSAGE]);
    expect(mac.args.slice(0, -2).join('\n')).not.toContain('done');
  });

  it('holds no readable text in the PowerShell program, on Windows and in WSL', () => {
    for (const { command, args } of [notificationCommand(TITLE, MESSAGE, 'win32', {}), notificationCommand(TITLE, MESSAGE, 'linux', { WSL_DISTRO_NAME: 'Ubuntu' })]) {
      expect(command).toBe('powershell.exe');
      const program = args.at(-1)!;
      expect(program).not.toMatch(/Remove-Item|\$\(id\)/);
      expect([...program.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)].map(([, text]) => Buffer.from(text!, 'base64').toString('utf8'))).toEqual([TITLE, MESSAGE]);
    }
  });
});

describe('sendDesktopNotification', () => {
  afterEach(() => execFile.mockReset());

  it('ends well when the program is missing', async () => {
    execFile.mockImplementation((_command, _args, _options, done: (error: Error) => void) => done(new Error('ENOENT')));
    await expect(sendDesktopNotification(TITLE, MESSAGE)).resolves.toBeUndefined();
    expect(execFile).toHaveBeenCalledOnce();
  });
});
