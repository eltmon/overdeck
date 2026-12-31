import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareClaudeContext } from '../launcher-context.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { shellQuote } from '../shell-quote.js';

describe('Claude launch context delivery', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'overdeck-launch-context-'));
    vi.stubEnv('OVERDECK_HOME', root);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['conversation', 'resume'] as const)('delivers role, layers, and briefing once in %s launches', (spawnMode) => {
    const role = join(root, "role 'special'.md");
    const layers = join(root, 'layers $(touch unsafe).md');
    const briefing = join(root, 'briefing.md');
    const native = join(root, 'CLAUDE.md');
    for (const [file, body] of [[role, 'ROLE_SENTINEL'], [layers, 'LAYER_SENTINEL'], [briefing, 'BRIEFING_SENTINEL'], [native, 'USER_OWNED']]) writeFileSync(file!, body!);
    const harness = join(root, 'harness.cjs');
    writeFileSync(harness, `const fs=require('fs');const args=process.argv.slice(2);const i=args.indexOf('--append-system-prompt-file');fs.writeFileSync(${JSON.stringify(join(root, 'received.json'))},JSON.stringify({args,body:fs.readFileSync(args[i+1],'utf8')}));`);
    const script = generateLauncherScript({
      workingDir: root,
      spawnMode,
      harness: 'claude-code',
      baseCommand: `node ${shellQuote(harness)} --append-system-prompt-file ${shellQuote(role)}`,
      appendSystemPromptFiles: [layers, briefing],
    });
    const launcher = join(root, 'launcher.sh');
    writeFileSync(launcher, script);
    execFileSync('bash', [launcher], { cwd: root, timeout: 10000 });
    const received = JSON.parse(readFileSync(join(root, 'received.json'), 'utf8'));
    expect(received.args.filter((arg: string) => arg === '--append-system-prompt-file')).toHaveLength(1);
    for (const sentinel of ['ROLE_SENTINEL', 'LAYER_SENTINEL', 'BRIEFING_SENTINEL']) expect(received.body.split(sentinel)).toHaveLength(2);
    expect(received.body).toContain(`Source: ${role}`);
    expect(readFileSync(native, 'utf8')).toBe('USER_OWNED');
    expect(existsSync(join(root, 'unsafe'))).toBe(false);
  });

  it('puts what a managed bot is told first, and its prompt where the next launch writes it over (PAN-8189)', () => {
    const [file, bundle, project] = [join(root, 'context.md'), join(root, 'store', 'prompt.md'), join(root, 'project.md')];
    writeFileSync(project, 'PROJECT_SENTINEL');
    const launch = (text: string) => {
      writeFileSync(file, text);
      const { config, lines } = prepareClaudeContext({ workingDir: root, baseCommand: 'claude', isolation: { projectInstructionsFile: project, managedBotContext: { file, bundle } } });
      expect(config.appendSystemPromptFile).toBe(bundle);
      execFileSync('bash', ['-c', lines.at(-1)!]);
      return readFileSync(bundle, 'utf8');
    };
    expect(launch('OLD_NOTE')).toMatch(/OLD_NOTE[\s\S]*PROJECT_SENTINEL/);
    expect(launch('NEW_NOTE')).not.toContain('OLD_NOTE');
    expect(existsSync(join(root, 'context', 'launch'))).toBe(false);
  });

  it('combines every OMP layer and the role prompt into its single append argument', () => {
    const first = join(root, 'global.md');
    const second = join(root, 'briefing.md');
    writeFileSync(first, 'GLOBAL_SENTINEL');
    writeFileSync(second, 'BRIEFING_SENTINEL');
    const output = join(root, 'omp-received.json');
    writeFileSync(join(root, 'omp'), `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));`, { mode: 0o755 });
    vi.stubEnv('PATH', `${root}:${process.env.PATH}`);
    const launcher = join(root, 'omp-launcher.sh');
    writeFileSync(launcher, generateLauncherScript({
      workingDir: root, spawnMode: 'conversation', harness: 'ohmypi',
      piMode: 'tui', piEffort: 'high', piSessionDir: join(root, 'sessions'),
      appendSystemPromptFiles: [first, second], promptInline: 'ROLE_SENTINEL',
    }));
    execFileSync('bash', [launcher], { cwd: root, timeout: 10000 });
    const args: string[] = JSON.parse(readFileSync(output, 'utf8'));
    expect(args.filter(arg => arg === '--append-system-prompt')).toHaveLength(1);
    const body = args[args.indexOf('--append-system-prompt') + 1]!;
    for (const sentinel of ['GLOBAL_SENTINEL', 'BRIEFING_SENTINEL', 'ROLE_SENTINEL']) expect(body.split(sentinel)).toHaveLength(2);
  });

  it('does not start the harness when an instruction source is missing', () => {
    const marker = join(root, 'started');
    const script = generateLauncherScript({
      workingDir: root,
      spawnMode: 'conversation',
      baseCommand: `touch ${shellQuote(marker)}`,
      appendSystemPromptFiles: [join(root, 'missing.md')],
    });
    const launcher = join(root, 'launcher.sh');
    writeFileSync(launcher, script);
    expect(() => execFileSync('bash', [launcher], { cwd: root, stdio: 'pipe' })).toThrow();
    expect(existsSync(marker)).toBe(false);
  });
});

// PAN-6211 WI-8: the skill step writes the per-launch available-skills file before the compose line,
// which appends it as an optional source. These run prepareClaudeContext's lines, not the whole
// generated script, because the script's pan CLI shim would put Overdeck's own pan ahead of the stub.
describe('Claude launch context: Skills you can load (PAN-6211)', () => {
  let root: string;
  let available: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'overdeck-available-skills-'));
    vi.stubEnv('OVERDECK_HOME', root);
    available = join(root, 'launch', 'conv-x', 'available-skills.md');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const launch = (panBody: string): { args: string[]; body: string } => {
    const layers = join(root, 'layers.md');
    writeFileSync(layers, 'LAYER_SENTINEL');
    const harness = join(root, 'harness.cjs');
    const received = join(root, 'received.json');
    writeFileSync(harness, `const fs=require('fs');const args=process.argv.slice(2);const i=args.indexOf('--append-system-prompt-file');fs.writeFileSync(${JSON.stringify(received)},JSON.stringify({args,body:fs.readFileSync(args[i+1],'utf8')}));`);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'pan'), `#!/bin/bash\n${panBody}\n`, { mode: 0o755 });
    const prepared = prepareClaudeContext({
      workingDir: root,
      spawnMode: 'conversation',
      harness: 'claude-code',
      managedStateKey: 'conv-x',
      baseCommand: `node ${shellQuote(harness)}`,
      appendSystemPromptFiles: [layers],
    });
    const script = [
      `export PATH=${shellQuote(bin)}:"$PATH"`,
      ...prepared.lines,
      `${prepared.config.baseCommand} --append-system-prompt-file ${shellQuote(prepared.config.appendSystemPromptFile!)}`,
    ].join('\n');
    const launcher = join(root, 'launcher.sh');
    writeFileSync(launcher, script);
    execFileSync('bash', [launcher], { cwd: root, timeout: 10000, stdio: 'pipe' });
    return JSON.parse(readFileSync(received, 'utf8'));
  };

  it('appends the block the step writes to the single append file', () => {
    const received = launch(`printf '## Skills you can load\\n\\n- impeccable (1 skill)\\n' > "$OVERDECK_HOME/launch/conv-x/available-skills.md"`);
    expect(received.args.filter(arg => arg === '--append-system-prompt-file')).toHaveLength(1);
    expect(received.body.split('Skills you can load')).toHaveLength(2);
    expect(received.body).toContain('- impeccable (1 skill)');
    expect(received.body).toContain(`Source: ${available}`);
    expect(received.body.split('LAYER_SENTINEL')).toHaveLength(2);
  });

  it('never re-injects a stale block when the step fails', () => {
    mkdirSync(join(root, 'launch', 'conv-x'), { recursive: true });
    writeFileSync(available, '## Skills you can load\nSTALE_SENTINEL\n');
    const received = launch('exit 1');
    expect(received.body).not.toContain('STALE_SENTINEL');
    expect(received.body).toContain('LAYER_SENTINEL');
  });

  it('adds no source for a blank or missing available-skills file', () => {
    const blank = launch(`printf '  \\n' > "$OVERDECK_HOME/launch/conv-x/available-skills.md"`);
    expect(blank.body).not.toContain('available-skills.md');
    expect(blank.body).toContain('LAYER_SENTINEL');

    rmSync(join(root, 'bin'), { recursive: true, force: true });
    const missing = launch(`rm -f "$OVERDECK_HOME/launch/conv-x/available-skills.md"`);
    expect(missing.body).not.toContain('available-skills.md');
    expect(missing.body).toContain('LAYER_SENTINEL');
  });

  it('runs the skill step before the compose line in the generated script', () => {
    const layers = join(root, 'layers.md');
    writeFileSync(layers, 'LAYER_SENTINEL');
    const script = generateLauncherScript({
      workingDir: root,
      spawnMode: 'conversation',
      harness: 'claude-code',
      managedStateKey: 'conv-x',
      baseCommand: 'claude',
      appendSystemPromptFiles: [layers],
    });
    const step = script.indexOf('pan skills launch-settings');
    const compose = script.indexOf('node -e ');
    expect(step).toBeGreaterThan(-1);
    expect(compose).toBeGreaterThan(step);
    expect(script).toContain(shellQuote(`?${available}`));
  });
});
