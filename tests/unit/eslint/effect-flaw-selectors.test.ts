/** PAN-7803: EFFECT_FLAW_SELECTORS in eslint.config.js closes the two parts of effect that have a published flaw. */
import { resolve } from 'node:path';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '../../..');

describe('EFFECT_FLAW_SELECTORS (PAN-7803)', () => {
  let eslint: ESLint;
  const messagesFor = async (code: string, filePath: string): Promise<string[]> => {
    const [result] = await eslint.lintText(code, { filePath: resolve(repoRoot, filePath) });
    return result!.messages.map(({ message }) => message).filter((message) => message.includes('PAN-7803'));
  };
  // Loading ESLint, the parser and the config takes seconds on a cold CI worker.
  beforeAll(async () => {
    eslint = new ESLint({ cwd: repoRoot });
    await messagesFor('export {};\n', 'src/lib/example.ts');
  }, 60_000);

  it.each(['src/lib/example.ts', 'src/dashboard/server/routes/example.ts', 'src/lib/github-app.ts'])('refuses them in %s', async (file) => {
    for (const code of [
      'HttpServerResponse.setCookie(response, name, value);',
      'pipe(response, HttpServerResponse.setCookieUnsafe(name, value));',
      'HttpServerResponse.expireCookie(response, name);',
      'Cookies.makeCookie(name, value);',
      'Cookies.setAll(cookies, entries);',
      'HttpApiBuilder.securitySetCookie(security, value);',
      "import { Command } from 'effect/unstable/cli';",
      "import { setCookie } from 'effect/unstable/http/HttpServerResponse';",
      "import { makeCookieUnsafe as make } from 'effect/unstable/http/Cookies';",
      "import { set } from 'effect/unstable/http/Cookies';",
      "import { setUnsafe as put } from 'effect/unstable/http/Cookies';",
      "import { setAll } from 'effect/unstable/http/Cookies';",
      "import { setAllUnsafe } from 'effect/unstable/http/Cookies';",
      "import { setAllCookie } from 'effect/unstable/http/Cookies';",
      "import { securitySetCookie } from 'effect/unstable/httpapi/HttpApiBuilder';",
    ]) expect(await messagesFor(`${code}\n`, file), code).toHaveLength(1);
  });

  it('lets the header and the rest of effect through', async () => {
    for (const code of [
      "HttpServerResponse.setHeader(response, 'Set-Cookie', cookie);",
      'HttpServerResponse.removeCookie(response, name);',
      'Cookies.fromSetCookie(headers);',
      'await setCookie(tab, input);',
      "import { set, setAll } from 'effect/unstable/http/Headers';",
      "import { set, setAll } from 'effect/unstable/http/UrlParams';",
      "import { HttpServerResponse } from 'effect/unstable/http';",
    ]) expect(await messagesFor(`${code}\n`, 'src/dashboard/server/routes/example.ts'), code).toEqual([]);
  });
});
