/**
 * CI-only Vitest reporter: publishes each shard's per-test timing against
 * its effective timeout, plus Linux pressure-stall sampling, to the GitHub
 * job summary and job log (PAN-6580, docs/TESTING.md "Test timing headroom
 * on CI"). Enabled only when sharded or OVERDECK_TEST_HEADROOM=1 (see
 * vitest.config.ts); never throws and never sets a non-zero exit code.
 */

import { appendFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import type { Reporter, TestCase, TestModule, Vitest } from 'vitest/node';

import {
  atRiskTests,
  headroomAnnotations,
  renderSummary,
  slowestTests,
  summarizePressure,
  type FileTiming,
  type PressureSample,
  type TestTiming,
} from './timeout-headroom-core.js';
import { limitToMeasure } from '../setup/time-limits.js';
import { parseCpuPsi } from '../../src/lib/system-health/cpu-psi.js';

type PressureResource = 'cpu' | 'io' | 'memory';

export interface TimeoutHeadroomReporterDeps {
  readPressure?: (resource: PressureResource) => Promise<string | null>;
  write?: (markdown: string) => void;
  log?: (line: string) => void;
  intervalMs?: number;
  env?: NodeJS.ProcessEnv;
}

async function defaultReadPressure(resource: PressureResource): Promise<string | null> {
  try {
    return await readFile(`/proc/pressure/${resource}`, 'utf-8');
  } catch {
    return null;
  }
}

export default class TimeoutHeadroomReporter implements Reporter {
  private readonly readPressure: (resource: PressureResource) => Promise<string | null>;
  private readonly write: (markdown: string) => void;
  private readonly log: (line: string) => void;
  private readonly intervalMs: number;
  private readonly env: NodeJS.ProcessEnv;

  private vitest: Vitest | undefined;
  private enabled = false;
  private interval: ReturnType<typeof setInterval> | undefined;
  private readonly samples: PressureSample[] = [];
  private readonly timings: TestTiming[] = [];

  constructor(deps: TimeoutHeadroomReporterDeps = {}) {
    this.env = deps.env ?? process.env;
    this.readPressure = deps.readPressure ?? defaultReadPressure;
    this.write =
      deps.write ??
      ((markdown: string) => {
        const target = this.env['GITHUB_STEP_SUMMARY'];
        if (target) appendFileSync(target, `${markdown}\n`);
      });
    this.log = deps.log ?? ((line: string) => { process.stdout.write(`${line}\n`); });
    this.intervalMs = deps.intervalMs ?? 5000;
  }

  onInit(vitest: Vitest): void {
    this.vitest = vitest;
    this.enabled = vitest.config.shard !== undefined || this.env['OVERDECK_TEST_HEADROOM'] === '1';
  }

  // CodeRabbit (PAN-6580 PR #6590): `onInit` runs once per process, but a
  // watch-mode rerun calls `onTestRunStart` again without a fresh `onInit`.
  // Reset the buffers and restart the interval here so a rerun's summary
  // never carries an earlier run's timings or PSI samples.
  onTestRunStart(): void {
    if (!this.enabled) return;
    this.timings.length = 0;
    this.samples.length = 0;
    if (this.interval) clearInterval(this.interval);
    this.interval = setInterval(() => {
      void this.sample();
    }, this.intervalMs);
    this.interval.unref();
  }

  private async sample(): Promise<void> {
    const [cpu, io, memory] = await Promise.all(
      (['cpu', 'io', 'memory'] as const).map(async (resource) => {
        const content = await this.readPressure(resource);
        return content === null ? null : parseCpuPsi(content).someAvg10;
      }),
    );
    this.samples.push({ cpu, io, memory });
  }

  onTestCaseResult(testCase: TestCase): void {
    if (!this.enabled || !this.vitest) return;
    const diagnostic = testCase.diagnostic();
    this.timings.push({
      file: relative(this.vitest.config.root, testCase.module.moduleId),
      name: testCase.fullName,
      durationMs: diagnostic?.duration ?? 0,
      timeoutMs: limitToMeasure(testCase.options.timeout ?? this.vitest.config.testTimeout),
      retries: diagnostic?.retryCount ?? 0,
      state: testCase.result().state,
    });
  }

  async onTestRunEnd(testModules: ReadonlyArray<TestModule>): Promise<void> {
    if (this.interval) clearInterval(this.interval);
    if (!this.enabled) return;
    try {
      const vitest = this.vitest;
      const shard = vitest?.config.shard;
      const label = shard ? `shard ${shard.index}/${shard.count}` : 'full run';
      const slowestFiles: FileTiming[] = testModules
        .map((m) => ({
          file: vitest ? relative(vitest.config.root, m.moduleId) : m.moduleId,
          durationMs: m.diagnostic().duration,
        }))
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 10);
      const markdown = renderSummary({
        label,
        slowest: slowestTests(this.timings),
        atRisk: atRiskTests(this.timings),
        slowestFiles,
        pressure: summarizePressure(this.samples),
      });
      // CodeRabbit (PAN-6580 PR #6590): a failed summary-file write must not
      // skip the unconditional stdout report (FR-3) — isolate it.
      try {
        this.write(markdown);
      } catch (error) {
        this.log(`[timeout-headroom] summary write failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.log('[timeout-headroom:begin]');
      this.log(markdown);
      this.log('[timeout-headroom:end]');
      for (const annotation of headroomAnnotations(this.timings)) this.log(annotation);
    } catch (error) {
      this.log(`[timeout-headroom] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
