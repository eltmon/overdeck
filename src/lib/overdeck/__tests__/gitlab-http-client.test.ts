/**
 * PAN-6442 FR-16 / NFR-4: the direct GitLab client sends a token only over https
 * to the host it is bound to, and falls back to glab ({ used: false }) whenever it
 * cannot. Every test isolates the glab config (GLAB_CONFIG_DIR -> temp dir), clears
 * the env that selects hosts or tokens, and stubs fetch, so no real request runs
 * and the machine's real glab token is never read.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetGitLabHttpClientForTests,
  parseGitLabRemoteUrl,
  readGlabHostConfig,
  resolveGitLabAuth,
  tryGitLabSlugApi,
} from '../gitlab-http-client.js';

const ENV_KEYS = [
  'GLAB_CONFIG_DIR', 'XDG_CONFIG_HOME', 'GITLAB_TOKEN', 'GL_TOKEN', 'GITLAB_HOST', 'GL_HOST', 'GITLAB_URI',
  'HTTPS_PROXY', 'https_proxy',
] as const;

let configDir: string;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;
const fetchMock = vi.fn();

const mrPath = (project: string) => `projects/${project}/merge_requests/7`;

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

beforeEach(() => {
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

    const result = await tryGitLabSlugApi('group/repo', mrPath);

    expect(result).toEqual({ used: true, data: { iid: 7 } });
    expect(lastRequest()).toEqual({
      url: 'https://gitlab.com/api/v4/projects/group%2Frepo/merge_requests/7',
      auth: 'Bearer test-oauth-token-a',
    });
  });
});

describe('tryGitLabSlugApi', () => {
  it('sends Authorization Bearer to the configured host over https', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));

    await expect(tryGitLabSlugApi('group/sub/repo', mrPath)).resolves.toEqual({ used: true, data: { iid: 7 } });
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

  it('uses the glab-config token, not the env token, for a configured host that is not the env host', () => {
    process.env.GITLAB_TOKEN = 'test-env-token';
    process.env.GITLAB_HOST = 'gitlab.example.com';
    writeGlabConfig(hostConfig('gitlab.other.example', 'test-token-other'));

    expect(resolveGitLabAuth('gitlab.other.example')).toEqual({
      baseUrl: 'https://gitlab.other.example/api/v4/', token: 'test-token-other',
    });
  });

  it('falls back to glab when api_host differs from the host (env token and glab-config token)', async () => {
    writeGlabConfig('host: gitlab.example.com\nhosts:\n  gitlab.example.com:\n    token: test-token-a\n    api_host: api.gitlab.example.com\n    api_protocol: https\n');

    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });

    process.env.GITLAB_TOKEN = 'test-env-token';
    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns used:false when no token or when api_protocol is http', async () => {
    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });

    writeGlabConfig('host: gitlab.example.com\nhosts:\n  gitlab.example.com:\n    token: test-token-a\n    api_protocol: http\n');
    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns used:false when a proxy, custom headers, TLS material or an unmirrored host variable is set', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    process.env.HTTPS_PROXY = 'http://proxy.invalid:3128';
    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });
    delete process.env.HTTPS_PROXY;

    for (const variable of ['GL_HOST', 'GITLAB_URI'] as const) {
      process.env[variable] = 'gitlab.example.com';
      await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });
      delete process.env[variable];
    }
    process.env.GITLAB_HOST = 'https://gitlab.example.com';
    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });
    delete process.env.GITLAB_HOST;

    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a', '    custom_headers:\n      - name: X-Test\n        value: one\n'));
    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });

    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a', '    ca_cert: /etc/ssl/test-ca.pem\n'));
    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns used:false and drops the cached token on 401', async () => {
    const file = writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    fetchMock.mockResolvedValueOnce(new Response('unauthorized', { status: 401, statusText: 'Unauthorized' }));

    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });

    // Same mtime, new token: only a dropped cache can pick it up.
    const { atime, mtime } = statSync(file);
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-b'));
    utimesSync(file, atime, mtime);

    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: true, data: { iid: 7 } });
    expect(lastRequest().auth).toBe('Bearer test-token-b');
  });

  it('falls back and skips the host for 60 s after a transport failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });
    vi.advanceTimersByTime(59_000);
    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_001);
    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: true, data: { iid: 7 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws on 429/500 without the response body', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    for (const [status, statusText] of [[429, 'Too Many Requests'], [500, 'Internal Server Error']] as const) {
      fetchMock.mockResolvedValueOnce(new Response('secret body text', { status, statusText }));

      const error = await tryGitLabSlugApi('group/repo', mrPath).then(() => null, (cause: unknown) => cause as Error);

      expect(error?.message).toBe(`GitLab API ${status} ${statusText}`);
      expect(error?.message).not.toContain('secret body text');
      expect(error?.message).not.toContain('test-token-a');
    }
  });

  it('leaves a redirect to glab instead of following it with the token', async () => {
    writeGlabConfig(hostConfig('gitlab.example.com', 'test-token-a'));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://elsewhere.invalid/' } }));

    await expect(tryGitLabSlugApi('group/repo', mrPath)).resolves.toEqual({ used: false });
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
