import { describe, expect, it } from 'vitest';

import { CliUsageError, parseCliArgs } from '../args.js';

describe('parseCliArgs', () => {
  it('no arguments opens the current folder with the default port', () => {
    expect(parseCliArgs([])).toEqual({ path: undefined, port: undefined, open: true, help: false, version: false });
  });

  it('reads the path, --port and --no-open', () => {
    expect(parseCliArgs(['./knowledge', '--port', '5000', '--no-open'])).toEqual({
      path: './knowledge',
      port: 5000,
      open: false,
      help: false,
      version: false,
    });
    expect(parseCliArgs(['-p', '0']).port).toBe(0);
  });

  it('rejects a port that is not a number and one above 65535', () => {
    expect(() => parseCliArgs(['--port', 'abc'])).toThrow(new CliUsageError('Invalid --port: abc'));
    expect(() => parseCliArgs(['--port', '65536'])).toThrow(new CliUsageError('Invalid --port: 65536'));
    expect(() => parseCliArgs(['--port', '-1'])).toThrow(CliUsageError);
  });

  it('rejects two paths', () => {
    expect(() => parseCliArgs(['a', 'b'])).toThrow(new CliUsageError('Pass one path.'));
  });

  it('rejects an unknown option', () => {
    expect(() => parseCliArgs(['--host', '0.0.0.0'])).toThrow(CliUsageError);
  });

  it('--help and --version set their flags', () => {
    expect(parseCliArgs(['--help']).help).toBe(true);
    expect(parseCliArgs(['-h']).help).toBe(true);
    expect(parseCliArgs(['--version']).version).toBe(true);
    expect(parseCliArgs(['-v']).version).toBe(true);
  });
});
