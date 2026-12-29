/** PAN-7929 WI-4: a `pan` command that `pan --help` shows is named on a page. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { COMPOSER_COMMAND_MANIFEST } from '../../../packages/contracts/src/composer-commands.generated.js';

interface Command {
  path: readonly string[];
  aliases: readonly string[];
}

/**
 * Second-level commands that no page names yet. The list only shrinks: write the command on a page and remove it
 * here. Do not add a new command to it.
 */
const KNOWN_GAPS = [
  'computer capabilities', 'computer list-windows', 'computer perform-secondary-action', 'computer set-value',
  'computer type-text', 'computer press-key', 'computer hotkey', 'computer paste-text', 'computer scroll',
  'computer drag',
  'browser uncheck', 'browser focus', 'browser clear', 'browser hover', 'browser scrollintoview', 'browser highlight',
  'notifications status', 'notifications resume',
  'test run', 'test list',
  'release sourcemaps',
  'compliance status',
  'registry list', 'registry show',
  'admin migrate-config',
  'ohmypi-auth status',
  'artifacts create', 'artifacts publish', 'artifacts unshare', 'artifacts share', 'artifacts validate',
  'artifacts status', 'artifacts list', 'artifacts url', 'artifacts open',
  'project init',
  'resources delete-venv', 'resources prune-images', 'resources prune-build-cache', 'resources clean-npm-cache',
  'resources clean-bun-cache', 'resources clean-uv-cache',
];

/** `pan projects` is the plural of `pan project`; one name is enough for both. */
const canonical = (word: string): string => (word === 'projects' ? 'project' : word);

/** The words of every `pan …` call in the pages, each word with its `a|b` alternatives. */
function panCalls(pages: readonly string[]): string[][][] {
  const text = pages.join('\n').replace(/\\\|/g, '|');
  const calls = text.matchAll(/(?<![\w-])pan((?: +[a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*)+)/g);
  return [...calls].map(([, words]) => words!.trim().split(/ +/).map((word) => word.split('|').map(canonical)));
}

/** The commands of `depth` words that no page names, by their names or an alias. */
function unnamed(commands: readonly Command[], depth: number, pages: readonly string[]): string[] {
  const calls = panCalls(pages);
  const namesAt = (path: readonly string[], index: number): string[] => {
    const command = commands.find((candidate) => candidate.path.join(' ') === path.slice(0, index + 1).join(' '));
    return [path[index]!, ...(command?.aliases ?? [])].map(canonical);
  };
  const missing = commands
    .filter((command) => command.path.length === depth)
    .filter((command) => {
      const names = command.path.map((_, index) => namesAt(command.path, index));
      return !calls.some((call) => names.every((accepted, index) => call[index]?.some((word) => accepted.includes(word))));
    })
    .map((command) => command.path.map(canonical).join(' '));
  return [...new Set(missing)];
}

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** The published and developer pages; the changelog names what a release had, not what there is. */
function pages(...patterns: string[]): string[] {
  const listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...patterns], { cwd: ROOT, encoding: 'utf8' });
  return listed.split('\n')
    .filter((path) => /^(README\.md|docs\/(legal\/)?[^/]+\.md|(?!changelog\.mdx$).+\.mdx)$/.test(path))
    .map((path) => readFileSync(`${ROOT}/${path}`, 'utf8'));
}

describe('every pan command is named on a page (PAN-7929)', () => {
  it('names each top-level command on a cli page', () => {
    expect(unnamed(COMPOSER_COMMAND_MANIFEST, 1, pages('cli/*.mdx'))).toEqual([]);
  });

  it('names each second-level command on a page, apart from the known gaps', () => {
    const missing = unnamed(COMPOSER_COMMAND_MANIFEST, 2, pages('README.md', 'docs', '*.mdx'));
    expect(missing.filter((command) => !KNOWN_GAPS.includes(command)), 'write these commands on a page').toEqual([]);
    expect(KNOWN_GAPS.filter((command) => !missing.includes(command)), 'remove these from KNOWN_GAPS').toEqual([]);
  });

  describe('the matching', () => {
    const commands: Command[] = [
      { path: ['conversations'], aliases: ['conv'] },
      { path: ['conversations', 'jsonl'], aliases: ['transcript'] },
      { path: ['project'], aliases: [] },
      { path: ['project', 'home'], aliases: [] },
      { path: ['projects', 'home'], aliases: [] },
      { path: ['up'], aliases: [] },
      { path: ['down'], aliases: [] },
    ];

    it('finds a name, an alias, the plural of project and each side of a|b', () => {
      const page = 'Run `pan conv transcript`, `pan projects home`, `pan up|down` or `pan up\\|down`.';
      expect(unnamed(commands, 1, [page])).toEqual([]);
      expect(unnamed(commands, 2, [page])).toEqual([]);
    });

    it('reports a command that no page names', () => {
      expect(unnamed(commands, 1, ['pan conversations'])).toEqual(['project', 'up', 'down']);
      expect(unnamed(commands, 2, ['pan conversations, then jsonl'])).toEqual(['conversations jsonl', 'project home']);
    });

    it('does not take a part of another word as a name', () => {
      expect(unnamed([{ path: ['up'], aliases: [] }], 1, ['Japan up, pan upgrade, pan-up'])).toEqual(['up']);
    });
  });
});
