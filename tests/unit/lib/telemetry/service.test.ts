import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AnalyticsService,
  getAnalyticsService,
  shutdownAnalyticsServices,
  trackAnalyticsTask,
} from '../../../../src/lib/telemetry/service.js';
import { CliTelemetryLifecycle } from '../../../../src/cli/telemetry.js';
import { capturePipelineStage } from '../../../../src/lib/telemetry/pipeline.js';
import { ReadySetUnavailableError } from '../../../../src/lib/overdeck/ready-set.js';
import { resolveTelemetryEnabled } from '../../../../src/lib/telemetry/config.js';

const captureMock = vi.hoisted(() => vi.fn());
const captureExceptionMock = vi.hoisted(() => vi.fn());
const isFeatureEnabledMock = vi.hoisted(() => vi.fn());
const shutdownMock = vi.hoisted(() => vi.fn());
const postHogConstructorMock = vi.hoisted(() => vi.fn(function PostHogMock() {
  return {
    capture: captureMock,
    captureException: captureExceptionMock,
    isFeatureEnabled: isFeatureEnabledMock,
    shutdown: shutdownMock,
  };
}));

vi.mock('posthog-node', () => ({ PostHog: postHogConstructorMock }));
vi.mock('../../../../src/lib/telemetry/config.js', () => ({
  resolveTelemetryEnabled: vi.fn(),
}));
vi.mock('../../../../src/lib/telemetry/install-id.js', () => ({
  getOrCreateInstallId: vi.fn(() => '123e4567-e89b-42d3-a456-426614174000'),
}));
vi.mock('../../../../src/lib/telemetry/install-kind.js', () => ({
  getInstallKind: vi.fn(() => 'container'),
}));

const originalVitest = process.env.VITEST;
const originalNodeEnv = process.env.NODE_ENV;
const originalExitCode = process.exitCode;

function allowTelemetryInTestProcess(): void {
  delete process.env.VITEST;
  delete process.env.NODE_ENV;
}

describe('AnalyticsService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    allowTelemetryInTestProcess();
    vi.mocked(resolveTelemetryEnabled).mockReturnValue(true);
    shutdownMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = originalVitest;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    process.exitCode = originalExitCode;
  });

  it('never constructs the client when telemetry is disabled', async () => {
    vi.mocked(resolveTelemetryEnabled).mockReturnValue(false);
    const analytics = new AnalyticsService('server');

    analytics.capture('server_boot', { project_count: '0', active_agent_count: '0' });
    await analytics.shutdown();

    expect(postHogConstructorMock).not.toHaveBeenCalled();
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('never constructs the client in a Vitest process', () => {
    process.env.VITEST = 'true';
    const analytics = new AnalyticsService('cli');

    analytics.capture('project_created', { mode: 'new' });

    expect(postHogConstructorMock).not.toHaveBeenCalled();
  });

  describe('detached CLI flush (PAN-6443)', () => {
    afterEach(async () => {
      const processMode = await import('../../../../src/lib/telemetry/process-mode.js');
      processMode.setCliTelemetryFlushForProcess('in-process');
    });

    it('gives a cli service in detached mode the detached fetch and uncompressed batches', async () => {
      const processMode = await import('../../../../src/lib/telemetry/process-mode.js');
      processMode.setCliTelemetryFlushForProcess('detached');

      new AnalyticsService('cli').capture('project_created', { mode: 'new' });

      expect(postHogConstructorMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        fetch: expect.any(Function),
        disableCompression: true,
      }));
    });

    it('keeps the default fetch for a cli service in the default mode, and never detaches a server service', async () => {
      const processMode = await import('../../../../src/lib/telemetry/process-mode.js');
      new AnalyticsService('cli').capture('project_created', { mode: 'new' });
      processMode.setCliTelemetryFlushForProcess('detached');
      new AnalyticsService('server').capture('server_boot', { project_count: '0', active_agent_count: '0' });

      expect(postHogConstructorMock).toHaveBeenCalledTimes(2);
      const [cli, server] = (postHogConstructorMock.mock.calls as unknown as Array<[string, Record<string, unknown>]>).map(([, options]) => options);
      expect(cli).not.toHaveProperty('fetch');
      // The server's goes through the network door (PAN-7396).
      expect(server).toHaveProperty('fetch', expect.any(Function));
      for (const options of [cli, server]) expect(options).not.toHaveProperty('disableCompression');
    });
  });

  it('captures typed events with anonymous runtime metadata', () => {
    const analytics = new AnalyticsService('server');

    analytics.capture('server_boot', { project_count: '1-2', active_agent_count: '3-5' });

    expect(postHogConstructorMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      host: 'https://us.i.posthog.com',
      enableExceptionAutocapture: false,
    }));
    expect(captureMock).toHaveBeenCalledWith({
      distinctId: '123e4567-e89b-42d3-a456-426614174000',
      event: 'server_boot',
      properties: expect.objectContaining({
        project_count: '1-2',
        active_agent_count: '3-5',
        $process_person_profile: false,
        platform: process.platform,
        arch: process.arch,
        overdeckVersion: expect.any(String),
        clientType: 'server',
        install_kind: 'container',
      }),
    });
  });

  it('flushes CLI-owned pipeline events through the shared CLI client', async () => {
    // PAN-6443: runCli marks the process as a CLI before the command runs.
    const processMode = await import('../../../../src/lib/telemetry/process-mode.js');
    processMode.setAnalyticsClientTypeForProcess('cli');
    try {
      capturePipelineStage('work_done', {
        harness: 'claude-code',
        model: 'claude',
      });
    } finally {
      processMode.setAnalyticsClientTypeForProcess('server');
    }
    const telemetry = new CliTelemetryLifecycle(undefined, 0);

    await telemetry.finish(true, ['node', 'pan', 'done'], 50);

    expect(captureMock).toHaveBeenCalledWith(expect.objectContaining({
      event: 'pipeline_stage_changed',
      properties: expect.objectContaining({
        stage: 'work_done',
        clientType: 'cli',
      }),
    }));
    expect(shutdownMock).toHaveBeenCalledTimes(1);
  });

  it('waits for pending analytics work before flushing shared clients', async () => {
    let finishPending: (() => void) | undefined;
    trackAnalyticsTask(new Promise<void>((resolve) => {
      finishPending = resolve;
    }));
    const telemetry = new CliTelemetryLifecycle(undefined, 0);

    const finish = telemetry.finish(true, ['node', 'pan', 'done'], 50);
    await Promise.resolve();

    expect(shutdownMock).not.toHaveBeenCalled();
    finishPending?.();
    await finish;
    expect(shutdownMock).toHaveBeenCalledTimes(1);
  });

  it('removes private messages and stack frames from captured exceptions', () => {
    const analytics = new AnalyticsService('server');
    const original = new Error(
      'PAN-2599 failed in /home/alice/private-repo on feature/secret with token ghp_secret',
    );

    analytics.captureException(original, { action: 'pipeline_transition' });

    const [sanitized, distinctId, properties] = captureExceptionMock.mock.calls[0]!;
    expect(sanitized).toBeInstanceOf(Error);
    expect(sanitized).toMatchObject({
      name: 'OverdeckTelemetryException',
      message: 'Overdeck pipeline_transition operation failed',
      stack: undefined,
    });
    expect(distinctId).toBe('123e4567-e89b-42d3-a456-426614174000');
    expect(properties).toEqual(expect.objectContaining({
      action: 'pipeline_transition',
      $process_person_profile: false,
      clientType: 'server',
      install_kind: 'container',
    }));
    expect(JSON.stringify([sanitized, properties])).not.toContain('PAN-2599');
    expect(JSON.stringify([sanitized, properties])).not.toContain('/home/alice');
    expect(JSON.stringify([sanitized, properties])).not.toContain('ghp_secret');
  });

  it('sends a ready set that cannot be read without the project path or name (PAN-7746)', () => {
    const analytics = new AnalyticsService('server');

    analytics.captureException(new ReadySetUnavailableError('/home/alice/secret-project', 'the GitHub PR listing could not be read'), { action: 'pipeline_transition' });

    const [sanitized, , properties] = captureExceptionMock.mock.calls[0]!;
    expect(sanitized).toMatchObject({ message: 'Overdeck pipeline_transition operation failed', stack: undefined });
    expect(JSON.stringify([sanitized, properties])).not.toContain('secret-project');
    expect(JSON.stringify([sanitized, properties])).not.toContain('/home/alice');
  });

  it.each([
    ['uncaughtException', 'uncaught_exception'],
    ['unhandledRejection', 'unhandled_rejection'],
  ] as const)('captures %s, flushes, and exits nonzero', async (event, action) => {
    const onSpy = vi.spyOn(process, 'on');
    const offSpy = vi.spyOn(process, 'off');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const fatalExit = vi.fn() as unknown as (code: number) => never;
    const analytics = new AnalyticsService('server', {
      captureProcessExceptions: true,
      fatalProcessExit: fatalExit,
    });

    analytics.capture('server_boot', { project_count: '0', active_agent_count: '0' });
    const handler = onSpy.mock.calls.find(([registered]) => registered === event)?.[1] as
      | ((error: Error) => void)
      | undefined;
    expect(handler).toBeTypeOf('function');
    captureExceptionMock.mockClear();
    shutdownMock.mockClear();

    handler?.(new Error('PAN-2599 /home/alice/private-repo ghp_secret'));
    await vi.runAllTimersAsync();

    expect(captureExceptionMock).toHaveBeenCalledOnce();
    expect(captureExceptionMock.mock.calls[0]?.[0]).toMatchObject({
      message: `Overdeck ${action} operation failed`,
      stack: undefined,
    });
    expect(JSON.stringify(captureExceptionMock.mock.calls)).not.toContain('PAN-2599');
    expect(JSON.stringify(captureExceptionMock.mock.calls)).not.toContain('/home/alice');
    expect(JSON.stringify(captureExceptionMock.mock.calls)).not.toContain('ghp_secret');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('PAN-2599'));
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('/home/alice'));
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('ghp_secret'));
    expect(shutdownMock).toHaveBeenCalledOnce();
    expect(fatalExit).toHaveBeenCalledWith(1);
    expect(process.exitCode).toBe(1);
    expect(offSpy).toHaveBeenCalledWith('uncaughtException', expect.any(Function));
    expect(offSpy).toHaveBeenCalledWith('unhandledRejection', expect.any(Function));
    onSpy.mockRestore();
    offSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it('bounds fatal exception flushing before nonzero exit', async () => {
    const onSpy = vi.spyOn(process, 'on');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const fatalExit = vi.fn() as unknown as (code: number) => never;
    shutdownMock.mockReturnValue(new Promise<void>(() => undefined));
    const analytics = new AnalyticsService('server', {
      captureProcessExceptions: true,
      fatalProcessExit: fatalExit,
    });
    analytics.capture('server_boot', { project_count: '0', active_agent_count: '0' });
    const handler = onSpy.mock.calls.find(([event]) => event === 'uncaughtException')?.[1] as
      | ((error: Error) => void)
      | undefined;

    handler?.(new Error('private fatal error'));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fatalExit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fatalExit).toHaveBeenCalledWith(1);
    onSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it('stops using an existing client when telemetry becomes disabled', async () => {
    const analytics = new AnalyticsService('server');
    analytics.capture('server_boot', { project_count: '0', active_agent_count: '0' });
    vi.clearAllMocks();
    shutdownMock.mockResolvedValue(undefined);
    vi.mocked(resolveTelemetryEnabled).mockReturnValue(false);

    analytics.capture('project_created', { mode: 'new' });
    analytics.captureException(new Error('private'), { action: 'server_boot' });
    await expect(analytics.isFeatureEnabled('test-flag', false)).resolves.toBe(false);
    await vi.runAllTimersAsync();

    expect(captureMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(isFeatureEnabledMock).not.toHaveBeenCalled();
    expect(shutdownMock).toHaveBeenCalledTimes(1);
  });

  it('does not leak capture failures into the caller', () => {
    captureMock.mockImplementationOnce(() => { throw new Error('network failure'); });
    const analytics = new AnalyticsService('server');

    expect(() => analytics.capture('project_created', { mode: 'new' })).not.toThrow();
  });

  it('clears the timeout when shutdown flushes immediately', async () => {
    const analytics = new AnalyticsService('cli');
    analytics.capture('project_created', { mode: 'existing' });

    await analytics.shutdown();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('caps pending work plus client shutdown at two seconds total', async () => {
    shutdownMock.mockReturnValue(new Promise<void>(() => undefined));
    const analytics = getAnalyticsService('cli');
    analytics.capture('project_created', { mode: 'existing' });
    let finishPending: (() => void) | undefined;
    trackAnalyticsTask(new Promise<void>((resolve) => {
      finishPending = resolve;
    }));

    const shutdownPromise = shutdownAnalyticsServices();
    let settled = false;
    void shutdownPromise.then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await shutdownPromise;
    expect(settled).toBe(true);
    finishPending?.();
    await Promise.resolve();
  });

  it('bounds a hung shutdown flush at two seconds', async () => {
    shutdownMock.mockReturnValue(new Promise<void>(() => undefined));
    const analytics = new AnalyticsService('cli');
    analytics.capture('project_created', { mode: 'existing' });

    const shutdownPromise = analytics.shutdown();
    let settled = false;
    void shutdownPromise.then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await shutdownPromise;
    expect(settled).toBe(true);
  });
});

describe('process telemetry mode leaf (PAN-6443)', () => {
  afterEach(async () => {
    const processMode = await import('../../../../src/lib/telemetry/process-mode.js');
    processMode.setAnalyticsClientTypeForProcess('server');
    processMode.setCliTelemetryFlushForProcess('in-process');
    processMode.markCliExitingForProcess(false);
  });

  it('shares the client type set through process-mode.js with the service.js re-export', async () => {
    const processMode = await import('../../../../src/lib/telemetry/process-mode.js');
    const service = await import('../../../../src/lib/telemetry/service.js');

    processMode.setAnalyticsClientTypeForProcess('cli');

    expect(service.getAnalyticsClientTypeForProcess()).toBe('cli');
  });

  it('starts as a server process flushing in-process and not exiting', async () => {
    vi.resetModules();
    const processMode = await import('../../../../src/lib/telemetry/process-mode.js');

    expect(processMode.getCliTelemetryFlushForProcess()).toBe('in-process');
    expect(processMode.getAnalyticsClientTypeForProcess()).toBe('server');
    expect(processMode.isCliExitingForProcess()).toBe(false);
  });

  it('records the CLI flush mode and the exiting flag', async () => {
    const processMode = await import('../../../../src/lib/telemetry/process-mode.js');

    processMode.setCliTelemetryFlushForProcess('detached');
    processMode.markCliExitingForProcess();

    expect(processMode.getCliTelemetryFlushForProcess()).toBe('detached');
    expect(processMode.isCliExitingForProcess()).toBe(true);
  });
});
