/**
 * PAN-6442 FR-16 / NFR-4: the direct GitLab client sends a token only over https
 * to the host it is bound to, and falls back to glab ({ used: false }) whenever it
 * cannot. Every test isolates the glab config (GLAB_CONFIG_DIR -> temp dir), clears
 * the env that selects hosts or tokens, and stubs fetch, so no real request runs
 * and the machine's real glab token is never read.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetGitLabHttpClientForTests,
  parseGitLabRemoteUrl,
  REQUEST_TIMEOUT_MS,
  readGlabHostConfig,
  resolveGitLabAuth,
  resolveGitLabRepoTarget,
  tryGitLabSlugApi,
} from '../gitlab-http-client.js';
import { _resetGitLabGateForTests, GitLabRateLimitedError } from '../../gitlab-quota/gate.js';
import { NO_SIGN_IN } from '../../user-access.js';

const ENV_KEYS = [
  'GLAB_CONFIG_DIR', 'XDG_CONFIG_HOME', 'GITLAB_TOKEN', 'GL_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN',
  'GITLAB_HOST', 'GL_HOST', 'GITLAB_URI', 'GITLAB_API_HOST', 'HTTPS_PROXY', 'https_proxy',
] as const;

let configDir: string;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;
const fetchMock = vi.fn();

const mrPath = (project: string) => `projects/${project}/merge_requests/7`;
const HOST = 'gitlab.example.com';

function writeGlabConfig(text: string): string {
  const file = join(configDir, 'config.yml');
  writeFileSync(file, text);
  return file;
}

function hostConfig(host: string, token: string, extra = ''): string {
  return `host: ${host}\nhosts:\n  ${host}:\n    token: ${token}\n    api_host: ${host}\n    api_protocol: https\n${extra}`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function lastRequest(): { url: string; auth: string | undefined } {
  const [url, init] = fetchMock.mock.calls.at(-1)! as [URL, RequestInit];
  return { url: String(url), auth: (init.headers as Record<string, string>)['Authorization'] };
}

beforeEach(async () => {
  await _resetGitLabGateForTests();
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  configDir = mkdtempSync(join(tmpdir(), 'pan-6442-glab-'));
  process.env.GLAB_CONFIG_DIR = configDir;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(jsonResponse({ iid: 7 }));
  vi.stubGlobal('fetch', fetchMock);
  _resetGitLabHttpClientForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(configDir, { recursive: true, force: true });
  _resetGitLabHttpClientForTests();
});

describe('parseGitLabRemoteUrl', () => {
  it('parses ssh, ssh://, and https remotes with subgroups', () => {
    expect(parseGitLabRemoteUrl('git@gitlab.com:group/sub/repo.git\n')).toEqual({ host: 'gitlab.com', projectPath: 'group/sub/repo' });
    expect(parseGitLabRemoteUrl('ssh://git@gitlab.example.com:2222/group/sub/repo.git')).toEqual({ host: 'gitlab.example.com', projectPath: 'group/sub/repo' });
    expect(parseGitLabRemoteUrl('https://gitlab.example.com/group/sub/repo')).toEqual({ host: 'gitlab.example.com', projectPath: 'group/sub/repo' });
    expect(parseGitLabRemoteUrl('https://gitlab.example.com/repo-only')).toBeNull();
    expect(parseGitLabRemoteUrl('not a url')).toBeNull();
  });
});

describe('glab config', () => {
  it('reads a !!null-tagged OAuth token with the yaml package', async () => {
    writeGlabConfig(hostConfig('gitlab.com', '!!null test-oauth-token-a'));

    expect(readGlabHostConfig().hosts['gitlab.com']?.token).toBe('test-oauth-token-a');

    const result = await tryGitLabSlugApi('group/repo', mrPath, 'gitlab.com');

    expect(result).toEqual({ used: true, data: { iid: 7 } });
    expect(lastRequest()).toEqual({
      url: 'https://gitlab.com/api/v4/projects/group%2Frepo/merge_requests/7',
      auth: 'Bearer test-oauth-token-a',
    });
  });
});

describe('a home without a GitLab sign-in (PAN-7850)', () => {
  it('sends no request with the stand-in token', async () => {
    process.env.GITLAB_TOKEN = NO_SIGN_IN;

    expect(resolveGitLabAuth('gitlab.com')).toBeNull();
    expect((await tryGitLabSlugApi('group/repo', mrPath, 'gitlab.com')).used).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('tryGitLabSlugApi', () => {
  // PAN-7164. The step that was lost: `fetch` gives the headers, then `json()` never settles, abort or not.
  // Reproduced on Node 22.22.0 (undici 6.23) with a loopback server, not simulated: when the abort fired
  // within about 1 ms of a gzip response finishing, 11 of 1740 reads hung for ever; 0 with a plain body.
  // That race needs real sockets and real time, so this test puts the same dead body in place directly.
  it('fails at the time limit when the body never settles, though the abort signal fired', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation(async (_url: URL, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return { ok: true, status: 200, statusText: 'OK', headers: new Headers(), json: () => new Promise(() => {}) };
    });

    const failed = expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).rejects.toThrow('did not finish within');
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);

    await failed;
    expect(signal?.aborted).toBe(true);
    fetchMock.mockResolvedValue(jsonResponse({ iid: 7 }));
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: true, data: { iid: 7 } });
  });

  it('sends Authorization Bearer to the configured host over https', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));

    await expect(tryGitLabSlugApi('group/sub/repo', mrPath, HOST)).resolves.toEqual({ used: true, data: { iid: 7 } });
    expect(lastRequest()).toEqual({
      url: 'https://gitlab.example.com/api/v4/projects/group%2Fsub%2Frepo/merge_requests/7',
      auth: 'Bearer test-token-a',
    });
    const [, init] = fetchMock.mock.calls[0]! as [URL, RequestInit];
    expect(init.redirect).toBe('manual');
  });

  it('never sends an env token to a host other than the env host', () => {
    process.env.GITLAB_TOKEN = 'test-env-token';
    process.env.GITLAB_HOST = 'gitlab.example.com';

    expect(resolveGitLabAuth('gitlab.other.example')).toBeNull();
    expect(resolveGitLabAuth('gitlab.example.com')).toEqual({ baseUrl: 'https://gitlab.example.com/api/v4/', token: 'test-env-token' });
  });

  it('leaves another host to glab while an env token is set (glab would send the env token there)', () => {
    process.env.GITLAB_TOKEN = 'test-env-token';
    process.env.GITLAB_HOST = 'gitlab.example.com';
    writeGlabConfig(hostConfig('gitlab.other.example', 'test-token-other'));

    expect(resolveGitLabAuth('gitlab.other.example')).toBeNull();
  });

  it("reads glab's env token aliases and ignores GL_TOKEN (CodeRabbit 4899754774)", () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-stored'));
    for (const variable of ['GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'] as const) {
      process.env[variable] = `test-${variable}`;
      expect(resolveGitLabAuth('gitlab.example.com')?.token).toBe(`test-${variable}`);
      delete process.env[variable];
    }
    process.env.GL_TOKEN = 'test-gl-token';
    expect(resolveGitLabAuth('gitlab.example.com')?.token).toBe('test-token-stored');
  });

  it('leaves every call to glab while GITLAB_API_HOST overrides the endpoint (CodeRabbit 4899754778)', () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    process.env.GITLAB_API_HOST = 'gitlab.example.com/gitlab';

    expect(resolveGitLabAuth('gitlab.example.com')).toBeNull();
  });

  it('uses no direct read for a slug without the MR host (CodeRabbit 4899754788)', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));

    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back and backs off when the body read fails after the headers (CodeRabbit 4899754784)', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    const broken = new Response('{"iid":', { status: 200 });
    vi.spyOn(broken, 'json').mockRejectedValue(new TypeError('terminated'));
    fetchMock.mockResolvedValueOnce(broken);

    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to glab when api_host differs from the host (env token and glab-config token)', async () => {
    writeGlabConfig('host: gitlab.example.com\nhosts:\n  gitlab.example.com:\n    token: test-token-a\n    api_host: api.gitlab.example.com\n    api_protocol: https\n');

    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });

    process.env.GITLAB_TOKEN = 'test-env-token';
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns used:false when no token or when api_protocol is http', async () => {
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });

    writeGlabConfig('host: gitlab.example.com\nhosts:\n  gitlab.example.com:\n    token: test-token-a\n    api_protocol: http\n');
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns used:false when a proxy, custom headers, TLS material or an unmirrored host variable is set', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    process.env.HTTPS_PROXY = 'http://proxy.invalid:3128';
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
    delete process.env.HTTPS_PROXY;

    for (const variable of ['GL_HOST', 'GITLAB_URI'] as const) {
      process.env[variable] = 'gitlab.example.com';
      await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
      delete process.env[variable];
    }
    process.env.GITLAB_HOST = 'https://gitlab.example.com';
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
    delete process.env.GITLAB_HOST;

    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a', '    custom_headers:\n      - name: X-Test\n        value: one\n'));
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });

    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a', '    ca_cert: /etc/ssl/test-ca.pem\n'));
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns used:false and drops the cached token on 401', async () => {
    const file = writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    fetchMock.mockResolvedValueOnce(new Response('unauthorized', { status: 401, statusText: 'Unauthorized' }));

    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });

    // Same mtime, new token: only a dropped cache can pick it up.
    const { atime, mtime } = statSync(file);
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-b'));
    utimesSync(file, atime, mtime);

    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: true, data: { iid: 7 } });
    expect(lastRequest().auth).toBe('Bearer test-token-b');
  });

  it('throws when the host does not answer, and does not ask glab to try (PAN-7396)', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).rejects.toThrow('fetch failed');
  });

  it('falls back and skips the host for 60 s after a certificate failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } }));

    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
    vi.advanceTimersByTime(59_000);
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_001);
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: true, data: { iid: 7 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws on 429/500 without the response body', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    for (const [status, statusText, message] of [
      [500, 'Internal Server Error', 'GitLab API 500 Internal Server Error'],
      [429, 'Too Many Requests', 'GitLab rate limit (HTTP 429) on gitlab.example.com'],
    ] as const) {
      fetchMock.mockResolvedValueOnce(new Response('secret body text', { status, statusText }));

      const error = await tryGitLabSlugApi('group/repo', mrPath, HOST).then(() => null, (cause: unknown) => cause as Error);

      expect(error?.message).toContain(message);
      expect(error?.message).not.toContain('secret body text');
      expect(error?.message).not.toContain('test-token-a');
    }
  });

  it('throws on a 429 instead of falling back to glab, and sends nothing until Retry-After ends (PAN-5824)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '45' } }));

    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).rejects.toBeInstanceOf(GitLabRateLimitedError);
    vi.advanceTimersByTime(44_000);
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).rejects.toBeInstanceOf(GitLabRateLimitedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_001);
    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: true, data: { iid: 7 } });
  });

  it('leaves a redirect to glab instead of following it with the token', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://elsewhere.invalid/' } }));

    await expect(tryGitLabSlugApi('group/repo', mrPath, HOST)).resolves.toEqual({ used: false });
  });
});

describe('glab config location', () => {
  it('reads $XDG_CONFIG_HOME/glab-cli/config.yml when GLAB_CONFIG_DIR is unset', () => {
    delete process.env.GLAB_CONFIG_DIR;
    process.env.XDG_CONFIG_HOME = configDir;
    mkdirSync(join(configDir, 'glab-cli'));
    writeFileSync(join(configDir, 'glab-cli', 'config.yml'), hostConfig('gitlab.example.com', 'test-token-xdg'));

    expect(readGlabHostConfig().hosts['gitlab.example.com']?.token).toBe('test-token-xdg');
  });
});

describe("glab config precedence (CodeRabbit 4899754769)", () => {
  it('prefers the legacy ~/.config/glab-cli file over the XDG one when both exist', () => {
    const savedHome = process.env.HOME;
    try {
      delete process.env.GLAB_CONFIG_DIR;
      process.env.HOME = join(configDir, 'home');
      process.env.XDG_CONFIG_HOME = join(configDir, 'xdg');
      mkdirSync(join(configDir, 'home', '.config', 'glab-cli'), { recursive: true });
      mkdirSync(join(configDir, 'xdg', 'glab-cli'), { recursive: true });
      writeFileSync(join(configDir, 'home', '.config', 'glab-cli', 'config.yml'), hostConfig('legacy.example.com', 'test-token-legacy'));
      writeFileSync(join(configDir, 'xdg', 'glab-cli', 'config.yml'), hostConfig('xdg.example.com', 'test-token-xdg'));

      expect(readGlabHostConfig().defaultHost).toBe('legacy.example.com');
    } finally {
      process.env.HOME = savedHome;
    }
  });
});

describe('resolveGitLabRepoTarget', () => {
  function gitRepo(name: string, remotes: Record<string, string>): string {
    const dir = join(configDir, name);
    mkdirSync(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    for (const [remote, url] of Object.entries(remotes)) execFileSync('git', ['remote', 'add', remote, url], { cwd: dir });
    return dir;
  }

  it("targets the checkout's only remote", async () => {
    const dir = gitRepo('single', { origin: 'git@gitlab.example.com:group/repo.git' });

    await expect(resolveGitLabRepoTarget(dir)).resolves.toEqual({ host: 'gitlab.example.com', projectPath: 'group/repo' });
  });

  it('leaves a checkout with several remotes to glab (CodeRabbit 4899754780)', async () => {
    const dir = gitRepo('multi', { origin: 'git@gitlab.example.com:g/fork.git', upstream: 'git@gitlab.example.com:g/base.git' });

    await expect(resolveGitLabRepoTarget(dir)).resolves.toBeNull();
  });

  it('re-reads the remote after 5 minutes (CodeRabbit 4899754783)', async () => {
    const dir = gitRepo('changing', { origin: 'git@gitlab.example.com:group/old.git' });
    vi.useFakeTimers({ toFake: ['Date'] });

    await expect(resolveGitLabRepoTarget(dir)).resolves.toMatchObject({ projectPath: 'group/old' });
    execFileSync('git', ['remote', 'set-url', 'origin', 'git@gitlab.example.com:group/new.git'], { cwd: dir });
    await expect(resolveGitLabRepoTarget(dir)).resolves.toMatchObject({ projectPath: 'group/old' });

    vi.advanceTimersByTime(5 * 60_000 + 1);
    await expect(resolveGitLabRepoTarget(dir)).resolves.toMatchObject({ projectPath: 'group/new' });
  });
});
