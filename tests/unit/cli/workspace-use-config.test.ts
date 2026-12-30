/** PAN-8064: `pan workspace use-config` and `POST /api/issues/:id/copy-settings`, the two doors to the settings copies. */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spinner = vi.hoisted(() => ({ text: '', succeed: vi.fn(), fail: vi.fn(), warn: vi.fn() }));
const issue = vi.hoisted(() => ({ project: { name: 'Test', path: '' } }));

vi.mock('ora', () => ({ default: () => ({ start: () => spinner }) }));
vi.mock('../../../src/cli/exit.js', () => ({ exitCli: vi.fn() }));
vi.mock('../../../src/lib/issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => issue.project.path }));
vi.mock('../../../src/lib/issue-project-path.js', () => ({ issueProjectConfig: () => issue.project, issueProjectPath: () => issue.project.path }));

import { useConfigCommand } from '../../../src/cli/commands/workspace-maintenance.js';
import { copySettingsToWorkspace } from '../../../src/lib/overdeck/workspace-hygiene.js';
import { getOverdeckHome } from '../../../src/lib/paths.js';

let root: string;
let workspace: string;
let log: ReturnType<typeof vi.spyOn>;

const files = (): string[] => (readdirSync(workspace, { recursive: true }) as string[]).sort();

async function callRoute(): Promise<{ status: number; body: unknown }> {
  const response = HttpServerResponse.toWeb(await copySettingsToWorkspace('PAN-8064'));
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-8064-use-config-'));
  issue.project.path = root;
  workspace = join(root, 'workspaces', 'feature-pan-8064');
  mkdirSync(workspace, { recursive: true });
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  mkdirSync(getOverdeckHome());
  writeFileSync(join(getOverdeckHome(), 'config.yaml'), 'roles: { work: { model: claude-opus-5-6 } }\napi_keys: { openai: marker }\n');
  writeFileSync(join(getOverdeckHome(), 'projects.yaml'), JSON.stringify({ projects: { p: issue.project } }));
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.clearAllMocks();
});

afterEach(() => {
  log.mockRestore();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('an ordinary project', () => {
  it('use-config writes no file and says so', async () => {
    await useConfigCommand('PAN-8064', {});

    expect(files()).toEqual([]);
    expect(spinner.succeed).toHaveBeenCalledWith(expect.stringContaining('Nothing is copied into this workspace'));
  });

  it('the route writes no file and answers with an empty list', async () => {
    expect(await callRoute()).toEqual({ status: 200, body: { success: true, copied: [], removed: [], kept: [], errors: [] } });
    expect(files()).toEqual([]);
  });
});

describe('a workspace of Overdeck', () => {
  beforeEach(() => writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: '@overdeck/core' })));

  it('both write the copy, and keep a file that somebody changed', async () => {
    const copied = ['.overdeck/config.yaml', '.overdeck/projects.yaml'];
    expect((await callRoute()).body).toMatchObject({ success: true, copied, kept: [] });
    expect(files()).toEqual(['.overdeck', ...copied, 'package.json']);

    writeFileSync(join(workspace, copied[0]!), 'mine: true\n');
    await useConfigCommand('PAN-8064', {});

    const printed = log.mock.calls.flat().join('\n');
    expect(printed).toMatch(/Copied:[\s\S]*projects\.yaml[\s\S]*Kept[\s\S]*config\.yaml/);
  });

  it('never quotes a source file that is not valid YAML', async () => {
    writeFileSync(join(getOverdeckHome(), 'config.yaml'), 'api_keys: { openai: "marker\n');

    const { body } = await callRoute();

    expect(body).toMatchObject({ success: false, copied: ['.overdeck/projects.yaml'], errors: ['.overdeck/config.yaml: it is not valid YAML'] });
  });
});
