/**
 * PAN-7543: main was red although every test passed, because the upload of the logs could not reach GitHub, and a red
 * main holds all merges. An upload that only a person reads never fails its job; one that another job takes does.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

interface Step { uses?: string; 'continue-on-error'?: boolean; with?: { name?: string; pattern?: string } }
interface Workflow { jobs?: Record<string, { steps?: Step[] }> }

const GITHUB = join(import.meta.dirname, '../../../.github');
/** What a person or a release takes as a file. Without it the job did not do its work. */
const SHIPPED = ['desktop-*', 'computer-use-macos', 'socat-linux-*', 'socat-source'];

const uses = (step: Step, action: string): boolean => step.uses?.startsWith(`actions/${action}@`) === true;
/** `${{ … }}` stands for any text, as `*` does. */
const matches = (pattern: string, name: string): boolean => {
  const plain = (text: string) => text.replace(/\$\{\{.*?\}\}/g, '*');
  const source = plain(pattern).split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(plain(name));
};

/** One line for each upload whose mark is wrong. `actionSteps` are those of the repository's own actions. */
export function wrongUploads(files: Record<string, Workflow>, actionSteps: Step[] = []): string[] {
  return Object.entries(files).flatMap(([file, { jobs = {} }]) => {
    const steps = Object.entries(jobs).flatMap(([job, { steps: own = [] }]) => own.map((step) => ({ job, step })));
    const taken = [...steps.map(({ step }) => step), ...actionSteps].filter((step) => uses(step, 'download-artifact')).map((step) => step.with?.name ?? step.with?.pattern ?? '*');
    return steps.filter(({ step }) => uses(step, 'upload-artifact')).flatMap(({ job, step }) => {
      const name = step.with?.name ?? 'artifact';
      const isNeeded = [...taken, ...SHIPPED].some((pattern) => matches(pattern, name));
      const mayFail = step['continue-on-error'] === true;
      if (isNeeded === !mayFail) return [];
      return [`${file}, job ${job}: ${name} ${isNeeded ? 'is needed, so its upload must be able to fail the job' : 'is only for people, so its upload needs continue-on-error: true'}`];
    });
  });
}

const read = (path: string) => yaml.load(readFileSync(path, 'utf-8'));

describe('uploads in the workflows', () => {
  it('fail their job only when something needs them', () => {
    const files = readdirSync(join(GITHUB, 'workflows')).filter((name) => /\.ya?ml$/.test(name));
    const actions = readdirSync(join(GITHUB, 'actions')).flatMap((name) => (read(join(GITHUB, 'actions', name, 'action.yml')) as { runs?: { steps?: Step[] } }).runs?.steps ?? []);
    const wrong = wrongUploads(Object.fromEntries(files.map((name) => [name, read(join(GITHUB, 'workflows', name)) as Workflow])), actions);
    expect(wrong, wrong.join('\n')).toEqual([]);
  });

  it('are named with their workflow and job when the mark is missing or wrong', () => {
    const upload = (name: string, mayFail?: boolean): Step => ({ uses: 'actions/upload-artifact@v4', with: { name }, ...(mayFail === undefined ? {} : { 'continue-on-error': mayFail }) });
    const files = { 'ci.yml': { jobs: {
      logs: { steps: [upload('x-logs'), upload('y-logs', true)] },
      pack: { steps: [upload('subject', true), upload('part-${{ matrix.os }}', true), upload('desktop-${{ matrix.target }}')] },
      use: { steps: [{ uses: 'actions/download-artifact@v4', with: { name: 'subject' } }, { uses: 'actions/download-artifact@v4', with: { pattern: 'part-*' } }] },
    } } };
    expect(wrongUploads(files)).toEqual([
      'ci.yml, job logs: x-logs is only for people, so its upload needs continue-on-error: true',
      'ci.yml, job pack: subject is needed, so its upload must be able to fail the job',
      'ci.yml, job pack: part-${{ matrix.os }} is needed, so its upload must be able to fail the job',
    ]);
  });
});
