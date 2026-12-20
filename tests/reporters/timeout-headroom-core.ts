/**
 * Pure helpers for the CI timeout-headroom reporter (PAN-6580,
 * docs/TESTING.md "Test timing headroom on CI"). No Vitest imports, so these
 * are testable without spinning up the test runner.
 */

export type TestState = 'passed' | 'failed' | 'skipped' | 'pending';

export interface TestTiming {
  readonly file: string;
  readonly name: string;
  readonly durationMs: number;
  readonly timeoutMs: number;
  readonly retries: number;
  readonly state: TestState;
}

export function ratio(timing: TestTiming): number {
  return timing.durationMs / timing.timeoutMs;
}

export function slowestTests(timings: readonly TestTiming[], n = 20): TestTiming[] {
  return timings
    .filter((t) => t.state !== 'skipped')
    .slice()
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, n);
}

export function atRiskTests(timings: readonly TestTiming[], threshold = 0.4): TestTiming[] {
  return timings
    .filter((t) => ratio(t) >= threshold)
    .slice()
    .sort((a, b) => ratio(b) - ratio(a));
}

// GitHub workflow-command escaping: https://docs.github.com/actions/using-workflow-commands/workflow-commands-for-github-actions#about-workflow-commands
export function escapeAnnotationData(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

export function escapeAnnotationProperty(value: string): string {
  return escapeAnnotationData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

export function headroomAnnotations(
  timings: readonly TestTiming[],
  { threshold = 0.8, max = 5 }: { threshold?: number; max?: number } = {},
): string[] {
  return timings
    .filter((t) => ratio(t) >= threshold)
    .slice()
    .sort((a, b) => ratio(b) - ratio(a))
    .slice(0, max)
    .map((t) => {
      const pct = Math.round(ratio(t) * 100);
      const file = escapeAnnotationProperty(t.file);
      const name = escapeAnnotationData(t.name);
      return `::warning file=${file},title=Test timing headroom::${name} used ${pct}% of its ${t.timeoutMs} ms timeout`;
    });
}

export interface PressureSample {
  readonly cpu: number | null;
  readonly io: number | null;
  readonly memory: number | null;
}

export interface PressureSummary {
  readonly max: number;
  readonly mean: number;
  readonly samples: number;
}

export interface PressureSummaryByResource {
  readonly cpu: PressureSummary | null;
  readonly io: PressureSummary | null;
  readonly memory: PressureSummary | null;
}

function summarizeResource(values: readonly (number | null)[]): PressureSummary | null {
  const present = values.filter((v): v is number => v !== null);
  if (present.length === 0) return null;
  const max = Math.max(...present);
  const mean = present.reduce((sum, v) => sum + v, 0) / present.length;
  return { max, mean, samples: present.length };
}

export function summarizePressure(samples: readonly PressureSample[]): PressureSummaryByResource {
  return {
    cpu: summarizeResource(samples.map((s) => s.cpu)),
    io: summarizeResource(samples.map((s) => s.io)),
    memory: summarizeResource(samples.map((s) => s.memory)),
  };
}

export interface FileTiming {
  readonly file: string;
  readonly durationMs: number;
}

export interface RenderSummaryInput {
  readonly label: string;
  readonly slowest: readonly TestTiming[];
  readonly atRisk: readonly TestTiming[];
  readonly slowestFiles: readonly FileTiming[];
  readonly pressure: PressureSummaryByResource;
}

// CodeRabbit (PAN-6580 PR #6590): a `|` or line break in a test name or file
// path (e.g. a suite name like "pan machines versions|update") would add a
// table cell or break the row; escape both before inserting either into a
// Markdown table.
function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, ' ');
}

function renderTestTable(timings: readonly TestTiming[]): string {
  if (timings.length === 0) return 'No tests recorded.';
  const header = '| file | test | ms | timeout ms | % of timeout | retries |\n| --- | --- | --- | --- | --- | --- |';
  const rows = timings.map(
    (t) =>
      `| ${escapeTableCell(t.file)} | ${escapeTableCell(t.name)} | ${t.durationMs} | ${t.timeoutMs} | ${Math.round(ratio(t) * 100)}% | ${t.retries} |`,
  );
  return [header, ...rows].join('\n');
}

function renderFileTable(files: readonly FileTiming[]): string {
  if (files.length === 0) return 'No files recorded.';
  const header = '| file | ms |\n| --- | --- |';
  const rows = files.map((f) => `| ${escapeTableCell(f.file)} | ${f.durationMs} |`);
  return [header, ...rows].join('\n');
}

function renderPressureTable(pressure: PressureSummaryByResource): string {
  if (!pressure.cpu && !pressure.io && !pressure.memory) return 'PSI unavailable';
  const header = '| resource | max | mean |\n| --- | --- | --- |';
  const rows = (['cpu', 'io', 'memory'] as const).map((key) => {
    const summary = pressure[key];
    return `| ${key} | ${summary ? summary.max.toFixed(1) : '–'} | ${summary ? summary.mean.toFixed(1) : '–'} |`;
  });
  return [header, ...rows].join('\n');
}

export function renderSummary({ label, slowest, atRisk, slowestFiles, pressure }: RenderSummaryInput): string {
  return [
    `## Test timing — ${label}`,
    '### Slowest 20 tests',
    renderTestTable(slowest),
    '### At-risk tests (≥ 40% of timeout)',
    atRisk.length > 0 ? renderTestTable(atRisk) : 'No test used 40% or more of its timeout.',
    '### Slowest 10 files',
    renderFileTable(slowestFiles),
    '### Pressure (PSI some avg10, %)',
    renderPressureTable(pressure),
  ].join('\n\n');
}
