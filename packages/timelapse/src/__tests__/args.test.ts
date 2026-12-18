import { describe, expect, it } from 'vitest';
import { CliUsageError, parseArgs } from '../cli/args.js';

describe('parseArgs', () => {
  it('parses build with repeated --exclude and --author', () => {
    expect(parseArgs(['build', '.', '--out', 'site', '--exclude', 'a/**', '--exclude', 'b/**', '--author', 'x=y'])).toEqual({
      command: 'build',
      repo: '.',
      out: 'site',
      ref: 'HEAD',
      excludes: ['a/**', 'b/**'],
      defaultExcludes: true,
      authorMap: { x: 'y' },
    });
  });

  it('parses the optional flags, --flag=value and an author whose name has spaces', () => {
    expect(
      parseArgs([
        'build',
        'repo',
        '--out=out',
        '--ref',
        'v1.2',
        '--milestones',
        'c.txt',
        '--title',
        'My repo',
        '--no-default-excludes',
        '--author',
        'Old Name=New Name',
        '--author',
        'a=b=c',
      ]),
    ).toEqual({
      command: 'build',
      repo: 'repo',
      out: 'out',
      ref: 'v1.2',
      milestones: 'c.txt',
      title: 'My repo',
      excludes: [],
      defaultExcludes: false,
      authorMap: { 'Old Name': 'New Name', a: 'b=c' },
    });
  });

  it('accepts the --author=<from>=<to> form', () => {
    const args = parseArgs(['build', '.', '--out', 'o', '--author=x=y']);
    expect(args).toMatchObject({ command: 'build', authorMap: { x: 'y' } });
  });

  it('returns help and version', () => {
    expect(parseArgs(['--help'])).toEqual({ command: 'help' });
    expect(parseArgs(['build', '--help'])).toEqual({ command: 'help' });
    expect(parseArgs(['--version'])).toEqual({ command: 'version' });
  });

  it('throws CliUsageError for usage mistakes', () => {
    for (const argv of [
      ['build'],
      [],
      ['serve', '.'],
      ['build', '.'],
      ['build', '.', '--out'],
      ['build', 'a', 'b', '--out', 'x'],
      ['build', '.', '--out', 'x', '--bogus', '1'],
      ['build', '.', '--out', 'x', '--author', 'nomapping'],
    ]) {
      expect(() => parseArgs(argv), JSON.stringify(argv)).toThrow(CliUsageError);
    }
  });
});
