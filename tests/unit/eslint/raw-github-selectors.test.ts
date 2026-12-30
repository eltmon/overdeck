/**
 * PAN-6698 WI-2: RAW_GITHUB_SELECTORS in eslint.config.js rejects a GitHub call
 * or glab call that bypasses the metered doors, and exempts the door files themselves.
 */
import { resolve } from 'node:path';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '../../..');

describe('RAW_GITHUB_SELECTORS (PAN-6698)', () => {
  let eslint: ESLint;

  // Loading ESLint, the parser and the config takes seconds on a cold CI worker; pay for it here, not in the first case.
  beforeAll(async () => {
    eslint = new ESLint({ cwd: repoRoot });
    await eslint.lintText('export {};\n', { filePath: resolve(repoRoot, 'src/lib/example.ts') });
  }, 60_000);

  /** The raw-call messages ESLint reports for `code` as if it were the file at `filePath`. */
  async function rawGitHubMessages(code: string, filePath = 'src/lib/example.ts'): Promise<string[]> {
    const [result] = await eslint.lintText(code, { filePath: resolve(repoRoot, filePath) });
    return (result?.messages ?? [])
      .filter((message) => message.ruleId === 'no-restricted-syntax' && /PAN-(6698|7396)\)/.test(message.message))
      .map((message) => message.message);
  }

  it.each([
    ['execFile on gh', `execFile('gh', ['pr', 'view', '1'], () => {});`],
    ['a promisified execFile on gh', `await execFileAsync('gh', ['pr', 'view', '1']);`],
    ['another execFile helper name on gh', `await execFilePromise('gh', ['run', 'list']);`],
    ['spawn on gh', `spawn('gh', ['run', 'watch', '1']);`],
    ['exec of a gh command line', `exec('gh pr view 1', () => {});`],
    ['a promisified exec of a gh command line', `await execAsync('gh issue close 5 --repo o/r');`],
    ['execSync of a gh command line', `execSync('gh issue view 5 --json state');`],
    ['exec of a gh template', 'await execAsync(`gh issue view ${number} --repo ${repo}`);'],
  ])('reports %s', async (_name, code) => {
    const messages = await rawGitHubMessages(`async function f(number: number, repo: string) { ${code} }\n`);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('runGh(args, { caller })');
  });

  it.each([
    ['a fetch of api.github.com', `await fetch('https://api.github.com/repos/o/r/issues/5');`],
    ['a fetch of an api.github.com template', 'await fetch(`https://api.github.com/repos/${repo}/issues/${number}`);'],
    ['an injected fetch', 'await deps.fetchImpl(`https://api.github.com/repos/${repo}`);'],
    ['an address kept in a constant', `const url = 'https://api.github.com/graphql'; await deps.fetchImpl(url);`],
  ])('reports %s', async (_name, code) => {
    const messages = await rawGitHubMessages(`async function f(number: number, repo: string) { ${code} }\n`);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('metered door');
  });

  it.each([
    ['execFile on glab', `await execFileAsync('glab', ['api', 'x']);`],
    ['spawn on glab', `spawn('glab', ['ci', 'view']);`],
    ['exec of a glab command line', `await execAsync('glab mr list');`],
    ['exec of a glab template', 'await execAsync(`glab mr view ${number}`);'],
  ])('reports %s, but not inside gitLabCall (PAN-7396)', async (_name, code) => {
    const messages = await rawGitHubMessages(`async function f(number: number) { ${code} }\n`);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('gitLabCall');
    expect(await rawGitHubMessages(`async function f(number: number) { await gitLabCall({ op: 'x' }, async () => { ${code} }); }\n`)).toEqual([]);
  });

  it('reports new Octokit', async () => {
    const messages = await rawGitHubMessages(`const octokit = new Octokit({ auth: 'token' });\n`);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('createMeteredOctokit');
  });

  it('reports nothing for the doors and for calls that are not GitHub', async () => {
    const code = [
      `await runGh(['pr', 'view', '1'], { caller: 'cli' });`,
      `const octokit = createMeteredOctokit({ auth: 'token' }, 'cli');`,
      `await execFileAsync('git', ['status']);`,
      `await execAsync('git fetch origin');`,
      `await fetch('https://example.com/api');`,
      `checkCommand('gh');`,
    ].join('\n');
    expect(await rawGitHubMessages(`async function f() {\n${code}\n}\n`)).toEqual([]);
  });

  it('reports the same shapes in dashboard server code, which has its own restricted-syntax list', async () => {
    const messages = await rawGitHubMessages(
      `async function f() { await execFileAsync('gh', ['pr', 'view', '1']); }\n`,
      'src/dashboard/server/services/example.ts',
    );
    expect(messages).toHaveLength(1);
  });

  it.each([
    'src/lib/github-quota/run-gh.ts',
    'src/lib/github-quota/rest-meter.ts',
    'src/lib/github-quota/octokit-meter.ts',
    'src/lib/github-quota/gh-api-fetch.ts',
    'src/lib/github-quota/graphql-partial.ts',
    'src/lib/github-app.ts',
    'src/dashboard/server/services/github-client.ts',
  ])('allows the raw call inside the door file %s', async (filePath) => {
    const code = [
      `async function f(path: string) {`,
      `  await execFileAsync('gh', ['pr', 'view', '1']);`,
      '  await fetch(`https://api.github.com${path}`);',
      `  return new Octokit({ auth: 'token' });`,
      `}`,
    ].join('\n');
    expect(await rawGitHubMessages(`${code}\n`, filePath)).toEqual([]);
  });
});
