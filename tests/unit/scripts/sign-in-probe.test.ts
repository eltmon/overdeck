import { delimiter } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script without types
import { cutSecrets, MADE_UP, probeEnv } from '../../../scripts/sign-in-probe/probe.mjs';

describe('the sign-in probe (PAN-8317)', () => {
  it('prints an address without its query, and ***** instead of a one-time code', () => {
    const text = '\x1b[94mhttps://auth.openai.com/oauth/authorize?client_id=app&state=s3cret#frag\x1b[0m\r\n   \x1b[1mAB12-CD345\x1b[0m\r\n/tmp/sign-in-x/.codex';
    expect(cutSecrets(text, '/tmp/sign-in-x')).toBe('https://auth.openai.com/oauth/authorize?…\n   *****\n<home>/.codex');
  });

  it('reads the jumps of the Windows terminal as new lines and spaces, and still cuts a code that text follows', () => {
    const text = 'code\x1b[1C(expires in 15 minutes)\x1b[9;4HZ69W-94W71\x1b[11;1HContinue only if';
    expect(cutSecrets(text, '/h')).toBe('code (expires in 15 minutes)\n*****\nContinue only if');
    expect(cutSecrets('Z69W-94W71Continue', '/h')).not.toMatch(/Z69W|94W71/);
  });

  it('keeps what a program asks', () => {
    expect(cutSecrets('Paste code here if prompted > ', '/h')).toBe('Paste code here if prompted >');
  });

  it('cuts the made-up codes out, behind the prompt and below it (PAN-8447)', () => {
    for (const code of Object.values(MADE_UP)) {
      const printed = cutSecrets(`Paste code here if prompted > \x1b[1m${code}\x1b[0m\r\npress enter:\r\n${code}\r\nFinishing sign-in…`, '/h');
      expect(printed).toBe('Paste code here if prompted > <code>\npress enter:\n<code>\nFinishing sign-in…');
    }
  });

  it('gives a program nothing that leads to the home, a key or the keyring of the user', () => {
    const env = probeEnv('/new', {
      screen: true,
      env: { PATH: '/usr/bin', HOME: '/home/u', CODEX_HOME: '/home/u/.codex', CLAUDE_CONFIG_DIR: '/home/u/.claude', OPENAI_API_KEY: 'k', DBUS_SESSION_BUS_ADDRESS: 'unix:x', XDG_RUNTIME_DIR: '/run/user/1' },
    });
    expect(JSON.stringify(env)).not.toMatch(/\/home\/u|unix:x|\/run\/user|"k"/);
    expect(env).toMatchObject({ HOME: '/new', USERPROFILE: '/new' });
    expect(env.PATH.split(delimiter)).toEqual([expect.stringMatching(/new.bin$/), '/usr/bin']);
    expect(probeEnv('/new', { screen: true, browser: 'true', env: {} })).toMatchObject({ BROWSER: 'true' });
    expect(probeEnv('/new', { screen: false, env: { DISPLAY: ':0' } })).not.toHaveProperty('DISPLAY');
  });
});
