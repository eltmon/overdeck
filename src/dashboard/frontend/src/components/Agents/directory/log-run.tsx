/** The delegations of one run of a playbook in the log (PAN-8214): one group at the place of the newest one, its steps in their order. */
import type { DelegationLogRecord, PlaybookRun } from '@overdeck/contracts';

import { cn } from '../../../lib/utils';
import { AppLink } from '../../analytics/AppLink';
import { LogRow } from './log-row';
import { runHref } from './playbooks-data';
import { Evidence, LINK, runState } from './playbooks-trace';

/** Each delegation once: alone, or with the others of its run. */
export function groupRuns(records: readonly DelegationLogRecord[]): Array<{ run: string | null; records: DelegationLogRecord[] }> {
  const groups = new Map<string, DelegationLogRecord[]>();
  for (const record of records) {
    const key = record.playbook ? `run:${record.playbook.run}` : record.id;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups.values()].map((group) => ({ run: group[0]!.playbook?.run ?? null, records: group }));
}

/** `run` is missing when it is older than the runs that were read, or not for this reader. Then the delegations say what they know. */
export function LogRun({ id, records, run }: { id: string; records: readonly DelegationLogRecord[]; run: PlaybookRun | undefined }) {
  const { playbook } = records[0]!;
  const oldestFirst = records.toReversed();
  const steps = run?.steps.map((step) => step.id) ?? [...new Set(oldestFirst.map((record) => record.playbook!.step))];
  const state = run && runState(run);
  return (
    <li data-component="delegation-run" className="border-t border-border py-2">
      <div className="flex min-h-8 items-center gap-3">
        <h3 className="min-w-0 flex-1 text-[13px] font-normal [overflow-wrap:anywhere]">
          {run?.playbook.title ?? playbook!.id} <span className="text-muted-foreground">playbook {playbook!.id}, version {playbook!.revision}</span>
        </h3>
        {state && <span className={cn('max-w-[40%] text-right text-[12px]', state.tone)}>{state.text}</span>}
        {run && <AppLink href={runHref(id)} aria-label={`Open the run of ${run.playbook.title}`} className={cn(LINK, 'inline-flex items-center text-[12px] max-sm:min-h-11')}>Open</AppLink>}
      </div>
      <ol aria-label={`Steps of ${playbook!.id}, version ${playbook!.revision}`} className="pl-4 @2xl:pl-6">
        {steps.map((name, index) => {
          const step = run?.steps[index];
          const own = oldestFirst.filter((record) => record.playbook!.step === name);
          return (
            <li key={name} data-component="delegation-step" className="pb-1 pt-1">
              <span className="text-[12px]">{index + 1}. {name}{own.length === 0 && <span className="text-muted-foreground"> {step?.delegationId ? 'is further down the log' : 'has not started'}</span>}</span>
              {step && <Evidence step={step} />}
              {own.length > 0 && <ul>{own.map((record) => <LogRow key={record.id} record={record} />)}</ul>}
            </li>
          );
        })}
      </ol>
    </li>
  );
}
