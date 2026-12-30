/**
 * PAN-8130: other programs that a hook starts. Agents of the Herdr backend, and Windows, have no
 * tmux; then each call here answers "no" and nothing happens.
 */
import type { HookContext } from './context.js';

/** Lets the text appear before Enter. Sent at once, Enter can come first and the text stays unsent. */
const RENDER_MS = 300;

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts a program and returns its output, or null when it fails or does not exist. */
export async function run(ctx: HookContext, command: string, args: readonly string[], input = ''): Promise<string | null> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    // On Windows `pan` is a .cmd file, which only a shell starts. Every argument is a fixed word or a cleaned agent id.
    const shell = process.platform === 'win32' && command === 'pan';
    const child = execFile(command, [...args], { env: ctx.env, shell, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

/** Types a text into a session and sends it. `socket` is `['-L', 'overdeck']`, or empty for the server of this session. */
export async function typeInto(ctx: HookContext, socket: readonly string[], session: string, text: string): Promise<void> {
  // An own buffer: other hooks use the same server at the same time.
  const buffer = `overdeck-hook-${process.pid}`;
  if ((await run(ctx, 'tmux', [...socket, 'load-buffer', '-b', buffer, '-'], text)) === null) return;
  await run(ctx, 'tmux', [...socket, 'paste-buffer', '-d', '-b', buffer, '-t', session]);
  await pause(RENDER_MS);
  await run(ctx, 'tmux', [...socket, 'send-keys', '-t', session, 'C-m']);
}
