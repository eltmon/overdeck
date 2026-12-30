/** PAN-8064: `pan workspace use-config` and `POST /api/issues/:id/copy-settings`, the two doors to the settings copies. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spinner = vi.hoisted(() => ({ text: '', succeed: vi.fn(), fail: vi.fn(), warn: vi.fn() }));
const issue = vi.hoisted(() => ({ project: { name: 'Test', path: '' } }));

const projects = vi.hoisted(() => ({ list: [] as unknown[] }));

vi.mock('ora', () => ({ default: () => ({ start: () => spinner }) }));
vi.mock('../../../src/cli/exit.js', () => ({ exitCli: vi.fn() }));
vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/projects.js')>()),
  listProjectsSync: () => projects.list,
}));
vi.mock('../../../src/lib/issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => issue.project.path }));
vi.mock('../../../src/lib/issue-project-path.js', () => ({ issueProjectConfig: () => issue.project, issueProjectPath: () => issue.project.path }));

import { useConfigCommand } from '../../../src/cli/commands/workspace-maintenance.js';
import { copySettingsToWorkspace } from '../../../src/lib/overdeck/workspace-hygiene.js';
import { getOverdeckHome } from '../../../src/lib/paths.js';
import { recordWrittenFiles } from '../../../src/lib/workspaces/written-files-record.js';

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

it("--project with a relative path keeps a file of the project's template", async () => {
  const mcp = join(workspace, '.claude', 'mcp.json');
  for (const file of [join(root, 'infra', '.claude', 'mcp.json'), mcp, join(workspace, '.claude', '.caveman-variant')]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{}');
    utimesSync(file, 1_700_000_000, 1_700_000_000);
  }
  await recordWrittenFiles(workspace, ['.claude/mcp.json']);
  projects.list = [{ key: 'p', config: { ...issue.project, workspace: { agent: { template_dir: 'infra', copy_dirs: ['.claude'] } } } }];

  await useConfigCommand('PAN-8064', { project: relative(process.cwd(), root) });

  expect(existsSync(mcp)).toBe(true);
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
