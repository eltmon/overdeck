import { describe, expect, it } from 'vitest';

import { APPARMOR_PROFILE_PATH, apparmorProfile } from '../preview-browser-host.js';
import { planRootSteps, type RootPlan } from '../setup-root-steps.js';
import type { BrowserSetupResult } from '../setup.js';

const EXECUTABLE = '/home/op/.cache/ms-playwright/chromium-1200/chrome-linux/chrome';

function result(overrides: Partial<BrowserSetupResult> = {}): BrowserSetupResult {
  return {
    exitCode: 1,
    ready: false,
    needsRoot: true,
    missingLibraries: [],
    needsFonts: false,
    sandboxBlocked: false,
    ...overrides,
  };
}

function deps(options: { profile?: string | null; apt?: boolean; offered?: readonly string[] } = {}) {
  const offered = new Set(options.offered ?? []);
  return {
    readFile: async (path: string) => (path === APPARMOR_PROFILE_PATH ? (options.profile ?? null) : null),
    exists: async (path: string) => path === '/usr/bin/apt-get' && (options.apt ?? true),
    capture: async (command: string, args: readonly string[]) =>
      command === 'apt-cache' && offered.has(args[1] ?? '') ? 'Candidate: 1.0\n' : 'Candidate: (none)\n',
  };
}

function commands(plan: RootPlan): string[] {
  return plan.steps.map((step) => (step.kind === 'run' ? `${step.command} ${step.args.join(' ')}` : `install-file ${step.path}`));
}

describe('planRootSteps (PAN-6336)', () => {
  it('writes and loads the profile when the sandbox is blocked and no profile is on disk', async () => {
    const plan = await planRootSteps(EXECUTABLE, result({ sandboxBlocked: true }), deps({ profile: null }));
    expect(plan.unsupported).toBeNull();
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[0]).toMatchObject({ kind: 'install-file', path: APPARMOR_PROFILE_PATH, text: apparmorProfile(EXECUTABLE) });
    expect(plan.steps[1]).toMatchObject({ kind: 'run', command: 'apparmor_parser', args: ['-r', '/etc/apparmor.d/overdeck-chromium'] });
  });

  it("only reloads an administrator's profile", async () => {
    const plan = await planRootSteps(EXECUTABLE, result({ sandboxBlocked: true }), deps({ profile: 'profile admin-written {}\n' }));
    expect(commands(plan)).toEqual(['apparmor_parser -r /etc/apparmor.d/overdeck-chromium']);
  });

  it("rewrites Overdeck's own profile when it names another binary, and only reloads a matching one", async () => {
    const stale = apparmorProfile('/home/op/.cache/ms-playwright/chromium-1100/chrome-linux/chrome');
    const rewrite = await planRootSteps(EXECUTABLE, result({ sandboxBlocked: true }), deps({ profile: stale }));
    expect(rewrite.steps.map((step) => step.kind)).toEqual(['install-file', 'run']);
    const reload = await planRootSteps(EXECUTABLE, result({ sandboxBlocked: true }), deps({ profile: apparmorProfile(EXECUTABLE) }));
    expect(reload.steps.map((step) => step.kind)).toEqual(['run']);
  });

  it('installs missing libraries with the t64 names apt offers, after apt-get update', async () => {
    const plan = await planRootSteps(
      EXECUTABLE,
      result({ missingLibraries: ['libglib-2.0.so.0'] }),
      deps({ offered: ['libglib2.0-0t64'] }),
    );
    expect(plan.unsupported).toBeNull();
    const [update, install] = plan.steps;
    expect(update).toMatchObject({ kind: 'run', command: 'apt-get', args: ['update'] });
    expect(install).toMatchObject({ kind: 'run', command: 'apt-get' });
    if (install?.kind !== 'run') throw new Error('expected a run step');
    expect(install.args.slice(0, 3)).toEqual(['install', '-y', '--no-install-recommends']);
    expect(install.args).toContain('libglib2.0-0t64');
    expect(install.args).not.toContain('libglib2.0-0');
    expect(install.args).toContain('libatk1.0-0t64');
  });

  it('falls back to the first name when apt offers none of them', async () => {
    const plan = await planRootSteps(EXECUTABLE, result({ missingLibraries: ['libnss3.so'] }), deps({ offered: [] }));
    const install = plan.steps[1];
    if (install?.kind !== 'run') throw new Error('expected a run step');
    expect(install.args).toContain('libglib2.0-0t64');
  });

  it('installs fonts after libraries', async () => {
    const plan = await planRootSteps(EXECUTABLE, result({ missingLibraries: ['libnss3.so'], needsFonts: true }), deps());
    expect(commands(plan)[0]).toBe('apt-get update');
    expect(commands(plan)[2]).toBe('apt-get install -y --no-install-recommends fontconfig fonts-liberation');
    expect(plan.steps).toHaveLength(3);
  });

  it('answers unsupported and no apt step without apt-get', async () => {
    const plan = await planRootSteps(
      EXECUTABLE,
      result({ missingLibraries: ['libnss3.so'], needsFonts: true }),
      deps({ apt: false }),
    );
    expect(plan.unsupported).toBe(
      "Overdeck's browser is missing libnss3.so and fontconfig and system fonts. Install them with your package manager.",
    );
    expect(plan.steps.some((step) => step.kind === 'run' && step.command === 'apt-get')).toBe(false);
  });

  it('plans nothing when no root work is needed', async () => {
    expect(await planRootSteps(EXECUTABLE, result(), deps())).toEqual({ steps: [], unsupported: null });
  });

  it("never plans a step that runs node or Overdeck's own CLI", async () => {
    const inputs = [
      result({ sandboxBlocked: true }),
      result({ missingLibraries: ['libnss3.so'] }),
      result({ needsFonts: true }),
      result({ sandboxBlocked: true, missingLibraries: ['libnss3.so'], needsFonts: true }),
    ];
    for (const input of inputs) {
      for (const options of [{ profile: null }, { profile: 'admin' }, { apt: false }]) {
        const plan = await planRootSteps(EXECUTABLE, input, deps(options));
        for (const step of plan.steps) {
          if (step.kind !== 'run') continue;
          expect(step.command).not.toBe(process.execPath);
          expect(step.command).not.toBe('node');
          expect(step.command.endsWith('dist/cli/index.js')).toBe(false);
          expect(['apparmor_parser', 'apt-get']).toContain(step.command);
        }
      }
    }
  });
});
