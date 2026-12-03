/**
 * PAN-5959: `POST /api/resources/docker/prune-volumes` refuses unless the
 * Docker server is 23 or later, because an older `docker volume prune` also
 * deletes unused named volumes, such as a stopped workspace's database.
 *
 * `execFile` is fully mocked and throws on any argv the test does not expect,
 * so no real Docker command ever runs.
 */
import { Effect, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  /** `docker version` output, `<server>|<client API>`, or null for a failed read. */
  version: { current: null as string | null },
  pruneCalls: [] as string[][],
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: mocks.execFile,
}));

import { EventStoreService } from '../../services/domain-services.js';
import { postPruneVolumesRoute } from '../resources/prune.js';

type ExecFileCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;

function stubExecFile(): void {
  mocks.execFile.mockImplementation((file: string, args: string[], options: unknown, callback?: ExecFileCallback) => {
    const cb = (typeof options === 'function' ? options : callback) as ExecFileCallback;
    const argv = [file, ...args].join(' ');
    if (argv === 'docker version --format {{.Server.Version}}|{{.Client.APIVersion}}') {
      if (mocks.version.current === null) cb(new Error('Cannot connect to the Docker daemon'));
      else cb(null, { stdout: `${mocks.version.current}\n`, stderr: '' });
    } else if (argv === 'docker volume prune -f') {
      mocks.pruneCalls.push([file, ...args]);
      cb(null, { stdout: 'Total reclaimed space: 0B\n', stderr: '' });
    } else {
      throw new Error(`unexpected execFile in test: ${argv}`);
    }
    return { on: vi.fn() };
  });
}

let appended: unknown[] = [];

async function postPrune(): Promise<{ status: number; json: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(
    new Request('http://localhost:3011/api/resources/docker/prune-volumes', { method: 'POST' }),
  );
  const eventStore = {
    append: (event: unknown) => Effect.sync(() => { appended.push(event); return 1; }),
    appendAsync: (event: unknown) => Effect.sync(() => { appended.push(event); return 1; }),
    readFrom: () => Effect.succeed([]),
    queryByType: () => Effect.succeed([]),
    getLatestSequence: Effect.succeed(0),
    streamEvents: Stream.empty,
  };
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(postPruneVolumesRoute), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))
      .pipe(Effect.provideService(EventStoreService, eventStore as never)),
  ) as Effect.Effect<{ status: number; body: unknown }, never, never>);
  const raw = (response.body as { body?: Uint8Array } | null)?.body;
  const text = raw ? new TextDecoder().decode(raw) : '';
  return { status: response.status, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

describe('POST /api/resources/docker/prune-volumes Docker version guard (PAN-5959)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pruneCalls.length = 0;
    appended = [];
    stubExecFile();
  });

  it.each([
    ['Docker 20', '20.10.24|1.41'],
    ['Docker 22', '22.06.0|1.41'],
    ['an unparseable server version', 'unknown|1.47'],
    ['a client pinned below API 1.42 on a new server', '27.3.1|1.41'],
    ['an unparseable client API version', '27.3.1|'],
  ])('refuses on %s and never prunes', async (_label, version) => {
    mocks.version.current = version;

    const result = await postPrune();

    expect(result.status).toBe(409);
    expect(String(result.json.error)).toMatch(/^Refused:/);
    expect(mocks.pruneCalls).toEqual([]);
    expect(appended).toEqual([]);
  });

  it('refuses when the Docker version cannot be read and never prunes', async () => {
    mocks.version.current = null;

    const result = await postPrune();

    expect(result.status).toBe(409);
    expect(String(result.json.error)).toContain('cannot be read');
    expect(mocks.pruneCalls).toEqual([]);
    expect(appended).toEqual([]);
  });

  it('prunes on Docker 23 or later', async () => {
    mocks.version.current = '27.3.1|1.47';

    const result = await postPrune();

    expect(result.status).toBe(200);
    expect(mocks.pruneCalls).toEqual([['docker', 'volume', 'prune', '-f']]);
    expect(appended).toHaveLength(1);
  });
});
