import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * PAN-3209: `npx @overdeck/core` crashed with ERR_MODULE_NOT_FOUND because a
 * dist bundle imported `posthog-node`, which package.json never declared.
 * These tests lock the guard that makes that state a build failure.
 */

const SCRIPT = new URL('../../../scripts/lint-dist-externals.mjs', import.meta.url).pathname;

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(pkg: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'lint-dist-externals-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module', ...pkg }));
  // Declared runtime deps are installed by default: the guard also checks that
  // they resolve (PAN-3264), and a fixture that declares without installing is
  // the exception a test opts into via uninstallPackage().
  for (const name of Object.keys((pkg.dependencies ?? {}) as Record<string, string>)) {
    installPackage(root, name);
  }
  return root;
}

function installPackage(root: string, name: string): void {
  const packageDir = join(root, 'node_modules', name);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name, main: 'index.js' }));
}

function uninstallPackage(root: string, name: string): void {
  rmSync(join(root, 'node_modules', name), { recursive: true, force: true });
}

function writeDistFile(root: string, relativePath: string, source: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
}

function writeAllowlist(root: string, contents: string): void {
  writeFileSync(join(root, 'scripts', 'dist-externals-allowlist.txt'), contents);
}

function run(root: string): { ok: boolean; output: string } {
  try {
    const output = execFileSync('node', [SCRIPT, '--root', root], { encoding: 'utf-8' });
    return { ok: true, output };
  } catch (err) {
    const error = err as { stdout?: string; stderr?: string };
    return { ok: false, output: [error.stdout ?? '', error.stderr ?? ''].join('\n') };
  }
}

describe('lint-dist-externals', () => {
  it('fails when a dist bundle imports a package that package.json never declares', () => {
    const root = makeRoot({ dependencies: { chalk: '^5.0.0' } });
    writeDistFile(root, 'dist/review-status-8rqOvGJV.js', 'import { PostHog } from "posthog-node";\n');

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('posthog-node');
    expect(output).toContain('dist/review-status-8rqOvGJV.js');
    expect(output).toContain('not declared anywhere in package.json');
  });

  it('passes once the package is declared in dependencies', () => {
    const root = makeRoot({ dependencies: { 'posthog-node': '^5.46.0' } });
    writeDistFile(root, 'dist/review-status-8rqOvGJV.js', 'import { PostHog } from "posthog-node";\n');

    const { ok, output } = run(root);

    expect(ok).toBe(true);
    expect(output).toContain('dist externals OK');
  });

  // PAN-3264: a deploy passed this check ("20 external packages, all declared")
  // and then boot-crashed on `Cannot find package 'effect'` — the deployment's
  // node_modules entries were dangling symlinks into a deleted Bun store.
  // Declared is not installed.
  it('fails when a declared runtime dependency does not resolve from the root', () => {
    const root = makeRoot({ dependencies: { effect: '^4.0.0' } });
    writeDistFile(root, 'dist/dashboard/server.js', 'import { Effect } from "effect";\n');
    uninstallPackage(root, 'effect');

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('effect');
    expect(output).toContain('does not resolve');
  });

  it('rejects a devDependency as satisfying a dist import', () => {
    const root = makeRoot({ devDependencies: { 'posthog-node': '^5.46.0' } });
    writeDistFile(root, 'dist/review-status.js', 'import { PostHog } from "posthog-node";\n');

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('it is a devDependency');
  });

  it('accepts optionalDependencies and peerDependencies', () => {
    const root = makeRoot({
      optionalDependencies: { 'some-optional': '^1.0.0' },
      peerDependencies: { 'some-peer': '^2.0.0' },
    });
    writeDistFile(root, 'dist/index.js', 'import "some-optional";\nimport "some-peer";\n');

    expect(run(root).ok).toBe(true);
  });

  it('resolves scoped and subpath specifiers to their package name', () => {
    const root = makeRoot({ dependencies: { '@effect/platform-node': '^1.0.0', 'drizzle-orm': '^0.44.0' } });
    writeDistFile(
      root,
      'dist/index.js',
      'import { NodeRuntime } from "@effect/platform-node/NodeRuntime";\nimport { sql } from "drizzle-orm/sql";\n',
    );

    expect(run(root).ok).toBe(true);
  });

  it('catches a dynamic import of an undeclared package', () => {
    const root = makeRoot({});
    writeDistFile(root, 'dist/dashboard/server.js', 'const { chromium } = await import("playwright");\n');

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('playwright');
  });

  it('does not take a dynamic import whose name is only partly known for a package (PAN-7813)', () => {
    const root = makeRoot({});
    writeDistFile(root, 'dist/load.js', 'export const load = (name) => import(`not-declared/${name}.js`);\n');

    expect(run(root).ok).toBe(true);
  });

  it('ignores relative paths, node: builtins, bare builtins and bun: modules', () => {
    const root = makeRoot({});
    writeDistFile(
      root,
      'dist/index.js',
      [
        'import { readFileSync } from "node:fs";',
        'import { join } from "path";',
        'import helper from "./helper-Ab12cd.js";',
        'const { Database } = await import("bun:sqlite");',
      ].join('\n'),
    );

    expect(run(root).ok).toBe(true);
  });

  it('ignores the browser bundle under dist/dashboard/public', () => {
    const root = makeRoot({});
    writeDistFile(root, 'dist/dashboard/public/assets/index-Xy12.js', 'import React from "react";\n');

    expect(run(root).ok).toBe(true);
  });

  it('ignores AMD/UMD define arrays and bundler require shims in inlined third-party code', () => {
    const root = makeRoot({});
    writeDistFile(
      root,
      'dist/dashboard/src-rac0Mepv.js',
      [
        'typeof define === "function" && define.amd ? define(["protobufjs/minimal"], factory) : null;',
        'typeof define === "function" && define.amd ? define(["exports"], factory) : null;',
        'typeof __require === "function" ? require("chromium-bidi/lib/cjs/bidiMapper") : null;',
      ].join('\n'),
    );

    expect(run(root).ok).toBe(true);
  });

  it('suppresses an import via an allowlist entry that names an issue', () => {
    const root = makeRoot({});
    writeDistFile(root, 'dist/dashboard/server.js', 'const { chromium } = await import("playwright");\n');
    writeAllowlist(root, 'playwright  # PAN-1645 optional, guarded call site\n');

    const { ok, output } = run(root);

    expect(ok).toBe(true);
    expect(output).toContain('1 allowlisted');
  });

  it('rejects an allowlist entry with no issue reference', () => {
    const root = makeRoot({});
    writeDistFile(root, 'dist/dashboard/server.js', 'const { chromium } = await import("playwright");\n');
    writeAllowlist(root, 'playwright  # it is fine, trust me\n');

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('expected "<package>  # <ISSUE-REF> <reason>"');
  });

  it('rejects an allowlist entry that no dist bundle imports', () => {
    const root = makeRoot({});
    writeDistFile(root, 'dist/index.js', 'export const noop = () => {};\n');
    writeAllowlist(root, 'playwright  # PAN-1645 optional, guarded call site\n');

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('delete the stale entry');
  });

  it('fails with a build hint when dist does not exist', () => {
    const root = makeRoot({});
    rmSync(join(root, 'dist'), { recursive: true, force: true });

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('npm run build');
  });

  it('rejects a consumer-installed dependency that uses a workspace protocol', () => {
    // @overdeck/core 0.46.0/0.47.0 declared "effect-acp": "workspace:*" in
    // dependencies. npm cannot resolve that from a registry tarball, so
    // `npm install @overdeck/core` failed with EUNSUPPORTEDPROTOCOL for
    // everyone — whether or not dist imported the package.
    const root = makeRoot({ dependencies: { 'effect-acp': 'workspace:*' } });
    writeDistFile(root, 'dist/index.js', 'export const noop = () => {};\n');

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('dependencies.effect-acp is "workspace:*"');
    expect(output).toContain('EUNSUPPORTEDPROTOCOL');
  });

  it('allows workspace and catalog protocols in devDependencies', () => {
    // A consumer never installs devDependencies, so build-time workspace
    // inputs may use those protocols freely.
    const root = makeRoot({
      devDependencies: { 'effect-acp': 'workspace:*', '@effect/vitest': 'catalog:' },
    });
    writeDistFile(root, 'dist/index.js', 'export const noop = () => {};\n');

    expect(run(root).ok).toBe(true);
  });

  it('rejects catalog and file protocols in dependencies too', () => {
    const root = makeRoot({
      dependencies: { '@effect/vitest': 'catalog:' },
      optionalDependencies: { 'local-thing': 'file:../local-thing' },
    });
    writeDistFile(root, 'dist/index.js', 'export const noop = () => {};\n');

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('dependencies.@effect/vitest is "catalog:"');
    expect(output).toContain('optionalDependencies.local-thing is "file:../local-thing"');
  });

  it('rejects a test framework in runtime dependencies', () => {
    // @overdeck/core 0.60.0-0.62.0 declared "@effect/vitest" in dependencies.
    // Its vitest peer graph crashed npm's peer-set resolver ("reading
    // 'edgesOut'"), so `npx @overdeck/core` failed for every new user.
    const root = makeRoot({
      dependencies: { '@effect/vitest': '4.0.0-beta.73' },
      optionalDependencies: { '@vitest/browser-playwright': '5.0.2' },
    });
    writeDistFile(root, 'dist/index.js', 'export const noop = () => {};\n');

    const { ok, output } = run(root);

    expect(ok).toBe(false);
    expect(output).toContain('dependencies.@effect/vitest is a test framework');
    expect(output).toContain('optionalDependencies.@vitest/browser-playwright is a test framework');
  });

  it('allows test frameworks in devDependencies', () => {
    const root = makeRoot({ devDependencies: { vitest: '^4.1.11', '@effect/vitest': 'catalog:' } });
    writeDistFile(root, 'dist/index.js', 'export const noop = () => {};\n');

    expect(run(root).ok).toBe(true);
  });

  // PAN-7824: the quote in the regular expression put the scanner before this one out of step, and the comment became code.
  const LOGGER = 'const text = (s) => `${s.replace(/\\\\([\\s\\S])|(")/g, "$1")}`;\n/**\n * import { Effect } from "effect"\n */\n';

  it('does not take an example in a comment for an import, also after a regular expression with a quote', () => {
    const root = makeRoot({ devDependencies: { effect: 'catalog:' } });
    writeDistFile(root, 'dist/index.js', `${LOGGER}export { text };\n`);
    expect(run(root).output).toContain('0 external packages');
    writeDistFile(root, 'dist/index.js', `${LOGGER}export { text };\nawait import("effect");\n`);
    expect(run(root).output).toContain('effect is imported by dist (dist/index.js) but it is a devDependency');
  });

  it('is red for a file that it cannot read', () => {
    const root = makeRoot({});
    writeDistFile(root, 'dist/index.js', 'import { from "effect";\n');
    const { ok, output } = run(root);
    expect(ok).toBe(false);
    expect(output).toContain('dist/index.js could not be read');
  });

  it('stays wired into npm run build', () => {
    // The guard only protects a publish/link if it actually runs during the
    // build. build-post-cli.mjs is the final step of `npm run build`, invoked
    // after every bundle is emitted.
    const repoRoot = new URL('../../../', import.meta.url).pathname;
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8')) as {
      scripts: Record<string, string>;
    };
    const buildPostCli = readFileSync(join(repoRoot, 'scripts', 'build-post-cli.mjs'), 'utf-8');

    expect(pkg.scripts['lint:dist-externals']).toBe('node scripts/lint-dist-externals.mjs');
    expect(pkg.scripts.build).toContain('scripts/build-post-cli.mjs');
    expect(buildPostCli).toContain("runTask('lint:dist-externals')");
  });
});
