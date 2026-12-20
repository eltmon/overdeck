/**
 * CI-only Vitest reporter: when a worker exits without ever reporting a
 * result for its file — the cause of PAN-6932 turning main red while every
 * reported test stayed green — this lists every unfinished file in the
 * GitHub job log and job summary (docs/TESTING.md, "Signals and fixture
 * PIDs"). Unlike TimeoutHeadroomReporter, this reporter has no enabled check
 * of its own: it is active whenever vitest.config.ts loads it. Never throws
 * and never sets a non-zero exit code.
 */

import { subscribe as subscribeToChannel } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { Reporter, SerializedError, TestModule, TestRunEndReason, TestSpecification, Vitest } from 'vitest/node';

import { renderUnfinished, unfinishedAnnotations, type WorkerExit } from './unfinished-files-core.js';

/** The part of a forked worker's ChildProcess this reporter reads. */
export interface ExitingChild {
  readonly pid?: number | null;
  readonly killed: boolean;
  readonly spawnargs: readonly string[];
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): void;
}

export type ChannelSubscribe = (channel: string, onMessage: (message: unknown) => void) => void;

export interface UnfinishedFilesReporterDeps {
  write?: (markdown: string) => void;
  log?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  subscribe?: ChannelSubscribe;
}

export default class UnfinishedFilesReporter implements Reporter {
  private readonly write: (markdown: string) => void;
  private readonly log: (line: string) => void;
  private readonly env: NodeJS.ProcessEnv;
  private readonly subscribe: ChannelSubscribe;

  private vitest: Vitest | undefined;
  private scheduled: string[] = [];
  private readonly exits: WorkerExit[] = [];

  constructor(deps: UnfinishedFilesReporterDeps = {}) {
    this.env = deps.env ?? process.env;
    this.write =
      deps.write ??
      ((markdown: string) => {
        const target = this.env['GITHUB_STEP_SUMMARY'];
        if (target) appendFileSync(target, `${markdown}\n`);
      });
    this.log = deps.log ?? ((line: string) => { process.stdout.write(`${line}\n`); });
    this.subscribe = deps.subscribe ?? ((channel, onMessage) => subscribeToChannel(channel, onMessage));
  }

  // Vitest's own `emitUnexpectedExit` drops the dead worker's exit code and
  // signal, so this is the only way to recover them: Node publishes every
  // spawned child on this diagnostics channel. Subscribe once, in onInit —
  // like TimeoutHeadroomReporter, this runs once per process even across a
  // watch-mode rerun.
  onInit(vitest: Vitest): void {
    this.vitest = vitest;
    this.subscribe('child_process', (message) => {
      const child = (message as { process?: ExitingChild }).process;
      if (!child) return;
      child.once('exit', (code, signal) => {
        // Vitest stops a worker it is done with via fork.kill(), which sets
        // `killed`; skip that and anything that is not a Vitest fork worker.
        if (child.killed) return;
        if (!child.spawnargs.some((arg) => arg.endsWith('/workers/forks.js'))) return;
        this.exits.push({ pid: child.pid ?? null, code, signal });
      });
    });
  }

  // The specifications Vitest hands onTestRunStart are taken before
  // sharding, so narrowing with the sequencer Vitest itself uses is what
  // keeps each shard from reporting the other shards' files as unfinished.
  async onTestRunStart(specifications: ReadonlyArray<TestSpecification>): Promise<void> {
    this.scheduled = [];
    this.exits.length = 0;
    const vitest = this.vitest;
    const config = vitest?.config;
    if (!config) return;
    try {
      const mine = config.shard
        ? await new config.sequence.sequencer(vitest!).shard([...specifications])
        : specifications;
      this.scheduled = mine.map((spec) => spec.moduleId);
    } catch (error) {
      // Only the pending/queued check below is left; never list other shards' files.
      this.log(`[unfinished-files] could not read this shard's files: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  onTestRunEnd(
    testModules: ReadonlyArray<TestModule>,
    _unhandledErrors: ReadonlyArray<SerializedError>,
    reason: TestRunEndReason,
  ): void {
    if (reason === 'interrupted') return;
    try {
      const vitest = this.vitest;
      const root = vitest?.config.root;
      const toRelative = (moduleId: string): string => (root ? relative(root, moduleId) : moduleId);

      // A module that died before Vitest queued it never appears here at
      // all, which is why `absent` exists alongside the state check: the two
      // together cover a worker that dies before, during, or after import.
      const present = new Set(testModules.map((module) => module.moduleId));
      const pendingOrQueued = testModules
        .filter((module) => module.state() === 'pending' || module.state() === 'queued')
        .map((module) => module.moduleId);
      const absent = this.scheduled.filter((moduleId) => !present.has(moduleId));
      const unfinished = [...new Set([...pendingOrQueued, ...absent])].map(toRelative).sort();

      if (unfinished.length === 0) return;

      // No module ever reported in and no worker exit was seen either: this
      // run most likely failed before any worker could start — a throwing
      // globalSetup, for example — which is not evidence that a worker died.
      // Say so once instead of blaming every scheduled file (PAN-6932).
      if (testModules.length === 0 && this.exits.length === 0) {
        this.log(
          "[unfinished-files] no test file in this run reported a result, and no worker exit was recorded; "
            + "check this run's own unhandled error instead of treating the scheduled files as dead workers",
        );
        return;
      }

      const shard = vitest?.config.shard;
      const label = shard ? `shard ${shard.index}/${shard.count}` : 'full run';
      const markdown = renderUnfinished({ label, files: unfinished, exits: this.exits });

      // A failed summary-file write must not skip the unconditional stdout
      // report — isolate it, as TimeoutHeadroomReporter does.
      try {
        this.write(markdown);
      } catch (error) {
        this.log(`[unfinished-files] summary write failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.log('[unfinished-files:begin]');
      this.log(markdown);
      this.log('[unfinished-files:end]');
      for (const annotation of unfinishedAnnotations(unfinished)) this.log(annotation);
    } catch (error) {
      this.log(`[unfinished-files] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
