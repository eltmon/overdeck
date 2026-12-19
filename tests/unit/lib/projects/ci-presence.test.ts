import { describe, expect, it, vi } from 'vitest';

import { detectGitHubRepoCi, type CiPresenceGhApi } from '../../../../src/lib/projects/ci-presence.js';

const SLUG = 'o/r';

function fakeGhApi(responses: Record<string, unknown>): CiPresenceGhApi {
  const calls: string[] = [];
  const ghApi = vi.fn(async (path: string) => {
    calls.push(path);
    const response = responses[path];
    if (response instanceof Error) throw response;
    return response;
  });
  (ghApi as unknown as { calls: string[] }).calls = calls;
  return ghApi as unknown as CiPresenceGhApi & { calls: string[] };
}

function httpError(status: number): Error {
  return Object.assign(new Error(`gh: Not Found (HTTP ${status})`), { stderr: `HTTP ${status}` });
}

const WORKFLOWS_PATH = `repos/${SLUG}/actions/workflows?per_page=100&page=1`;
const WORKFLOWS_PAGE_2_PATH = `repos/${SLUG}/actions/workflows?per_page=100&page=2`;
const CHECK_RUNS_PATH = `repos/${SLUG}/commits/HEAD/check-runs?per_page=1`;
const STATUS_PATH = `repos/${SLUG}/commits/HEAD/status`;

const FULL_DISABLED_PAGE = {
  workflows: Array.from({ length: 100 }, (_, index) => ({
    path: `.github/workflows/old-${index}.yml`,
    state: 'disabled_manually',
  })),
};

describe('detectGitHubRepoCi (PAN-6689)', () => {
  it('returns present for an active repo-defined workflow and makes no commit-endpoint call', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: { workflows: [{ path: '.github/workflows/ci.yml', state: 'active' }] },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('present');
    expect((ghApi as unknown as { calls: string[] }).calls).toEqual([WORKFLOWS_PATH]);
  });

  it('returns absent for only a dynamic pages workflow and zero checks/statuses', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: { workflows: [{ path: 'dynamic/pages/pages-build-deployment', state: 'active' }] },
      [CHECK_RUNS_PATH]: { total_count: 0 },
      [STATUS_PATH]: { total_count: 0 },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('absent');
  });

  it('returns absent for a disabled repo-defined workflow and zero checks/statuses', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: { workflows: [{ path: '.github/workflows/x.yml', state: 'disabled_manually' }] },
      [CHECK_RUNS_PATH]: { total_count: 0 },
      [STATUS_PATH]: { total_count: 0 },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('absent');
  });

  it('returns present for zero workflows and one default-branch status', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: { workflows: [] },
      [CHECK_RUNS_PATH]: { total_count: 0 },
      [STATUS_PATH]: { total_count: 1 },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('present');
  });

  it('returns present for zero workflows and one default-branch check run', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: { workflows: [] },
      [CHECK_RUNS_PATH]: { total_count: 1 },
      [STATUS_PATH]: { total_count: 0 },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('present');
  });

  it('returns unknown when the workflow-list call throws', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: new Error('rate limited'),
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('unknown');
  });

  it('treats a commit-endpoint HTTP 409 as zero, yielding absent', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: { workflows: [] },
      [CHECK_RUNS_PATH]: httpError(409),
      [STATUS_PATH]: { total_count: 0 },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('absent');
  });

  it('returns unknown when a commit-endpoint call throws HTTP 500', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: { workflows: [] },
      [CHECK_RUNS_PATH]: httpError(500),
      [STATUS_PATH]: { total_count: 0 },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('unknown');
  });

  it('finds an active workflow on a later page and makes no commit-endpoint call (PAN-6757)', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: FULL_DISABLED_PAGE,
      [WORKFLOWS_PAGE_2_PATH]: { workflows: [{ path: '.github/workflows/ci.yml', state: 'active' }] },
      [CHECK_RUNS_PATH]: { total_count: 0 },
      [STATUS_PATH]: { total_count: 0 },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('present');
    expect((ghApi as unknown as { calls: string[] }).calls).toEqual([WORKFLOWS_PATH, WORKFLOWS_PAGE_2_PATH]);
  });

  it('returns unknown when a later workflow page throws (PAN-6757)', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: FULL_DISABLED_PAGE,
      [WORKFLOWS_PAGE_2_PATH]: httpError(502),
      [CHECK_RUNS_PATH]: { total_count: 0 },
      [STATUS_PATH]: { total_count: 0 },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('unknown');
  });

  it('returns absent once every workflow page is read without an active workflow (PAN-6757)', async () => {
    const ghApi = fakeGhApi({
      [WORKFLOWS_PATH]: FULL_DISABLED_PAGE,
      [WORKFLOWS_PAGE_2_PATH]: { workflows: [] },
      [CHECK_RUNS_PATH]: { total_count: 0 },
      [STATUS_PATH]: { total_count: 0 },
    });

    await expect(detectGitHubRepoCi(SLUG, ghApi)).resolves.toBe('absent');
    expect((ghApi as unknown as { calls: string[] }).calls).toEqual([
      WORKFLOWS_PATH, WORKFLOWS_PAGE_2_PATH, CHECK_RUNS_PATH, STATUS_PATH,
    ]);
  });
});
