/**
 * The fleet policy on the Agents page (PAN-8209), `/agents?view=policy`: who gets which kind of work, the house rules that go
 * along with every task, and what is wrong in the files.
 *
 * The server makes the table from the policy and the tags in one look, and `pan sync` writes the same table for the agents. An
 * agent that the reader may not see is "Restricted" and nothing more. Only the operator gets the problems with their
 * places. The page changes nothing: the policy is a file beside the context layers.
 *
 * The mockup is docs/design/pan-8209-policy-mockup.html.
 */
import { useEffect, useState, type ReactNode } from 'react';
import type { FleetPolicyAgent, FleetPolicyRow, FleetPolicyRule, FleetPolicyView } from '@overdeck/contracts';

import { Choice } from './log-view';
import { TagsError, usePolicy } from './tags-data';

const LINK_BUTTON = 'text-[12px] font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11';
const HEAD = ['Kind of work', 'Required tags', 'Preferred specialist', 'Fallback'];
const ORIGIN: Record<FleetPolicyRule['origin'], string> = { standard: 'Standard', operator: 'From the operator', project: 'From the project' };

const readProject = (): string => new URLSearchParams(window.location.search).get('policyOf') ?? '';

function useProject(): [string, (project: string) => void] {
  const [project, setProject] = useState(readProject);
  useEffect(() => {
    const onPopState = () => setProject(readProject());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return [project, (next) => {
    const url = new URL(window.location.href);
    if (next) url.searchParams.set('policyOf', next);
    else url.searchParams.delete('policyOf');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    setProject(next);
  }];
}

/** Two agents can have one name, so the computer stands with it. */
function Agents({ agents, none }: { agents: readonly FleetPolicyAgent[]; none: string }) {
  if (agents.length === 0) return none;
  return agents.map(({ id, name, hostLabel }, index) => (
    <span key={id ?? index} className="block">
      {id === null ? <span className="text-muted-foreground">Restricted</span> : <>{name}{hostLabel && !name?.startsWith(hostLabel) && <span className="text-muted-foreground"> on {hostLabel}</span>}</>}
    </span>
  ));
}

function Row({ row }: { row: FleetPolicyRow }) {
  const cells: ReactNode[] = [
    row.requires.join(', ') || 'None',
    <Agents agents={row.specialist ? [row.specialist] : []} none={row.task === '*' ? 'None' : 'Nobody has these tags'} />,
    <>
      <Agents agents={row.fallback} none="None" />
      {row.forbidden.length > 0 && <span className="mt-1 block text-[12px] text-muted-foreground">Never: <Agents agents={row.forbidden} none="" /></span>}
    </>,
  ];
  return (
    <tr role="row" className="block border-t border-border py-2 @2xl:table-row">
      <th role="rowheader" scope="row" className="block py-0.5 text-left align-top font-normal [overflow-wrap:anywhere] @2xl:table-cell @2xl:py-2">
        {row.task === '*' ? 'Every other kind' : row.task}
        {row.blocked && <span className="block text-[12px] text-destructive">Blocked by an error</span>}
      </th>
      {cells.map((cell, index) => (
        <td key={HEAD[index + 1]} role="cell" className="grid grid-cols-[136px_minmax(0,1fr)] gap-2 py-0.5 align-top [overflow-wrap:anywhere] @2xl:table-cell @2xl:py-2 @2xl:pl-4">
          <span aria-hidden="true" className="text-muted-foreground @2xl:hidden">{HEAD[index + 1]}</span>
          <div>{cell}</div>
        </td>
      ))}
    </tr>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section aria-label={title} className="mt-7"><h2 className="mb-1 text-[14px] font-medium">{title}</h2>{children}</section>;
}

function state({ revision, lastValid, errorCount, rows }: FleetPolicyView): { text: string; wrong: boolean } {
  if (revision === null) return { wrong: true, text: `The policy has an error, so no delegation starts.${lastValid ? ` Below is version ${lastValid.revision}, the last valid one.` : ''}` };
  if (errorCount > 0) return { wrong: true, text: `The policy has an error. Work of a blocked kind does not start.${lastValid ? ` It is shown as in version ${lastValid.revision}, the last valid one, if it was there.` : ''}` };
  if (revision === 0) return { wrong: false, text: 'There is no policy yet, so no kind of work has a preferred agent. The standard house rules go along with every task.' };
  return { wrong: false, text: `Version ${revision}. It counts for the next delegation.${rows.length === 0 ? ' No kind of work has a route.' : ''}` };
}

function Policy({ view }: { view: FleetPolicyView }) {
  const { rows, rules, vendors, uncovered, problems, files } = view;
  const { text, wrong } = state(view);
  return (
    <>
      <p role={wrong ? 'alert' : undefined} className={wrong ? 'mt-4 text-destructive' : 'mt-4'}>{text}</p>
      {files && <p className="text-[12px] text-muted-foreground [overflow-wrap:anywhere]">{files.project ? `${files.project}, on top of ${files.operator}` : files.operator}</p>}
      {problems !== null && problems.length > 0 && (
        <Section title={wrong ? 'To correct' : 'Worth a look'}>
          <ul>
            {problems.map(({ severity, message, file, line, column }) => (
              <li key={`${file}:${line}:${column}:${message}`} className="border-t border-border py-2 [overflow-wrap:anywhere]">
                {severity === 'warning' && 'Warning: '}{message}
                {file !== null && <span className="block text-[12px] text-muted-foreground">{file}:{line}:{column}</span>}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {rows.length > 0 && (
        <Section title="Who gets which work">
          {/* The roles stay, because a table that is laid out in blocks loses its own. */}
          <table role="table" aria-label="Who gets which work" className="block w-full @2xl:table @2xl:table-fixed">
            <thead role="rowgroup" className="sr-only @2xl:not-sr-only @2xl:table-header-group">
              <tr role="row">{HEAD.map((name, index) => <th key={name} role="columnheader" scope="col" className={`py-1 text-left text-[12px] font-normal text-muted-foreground ${index === 0 ? '' : 'pl-4'}`}>{name}</th>)}</tr>
            </thead>
            <tbody role="rowgroup" className="block @2xl:table-row-group">{rows.map((row) => <Row key={row.task} row={row} />)}</tbody>
          </table>
          <p className="mt-2 text-[12px] text-muted-foreground">Overdeck chooses again when the work starts, and passes over an agent that cannot take it then.</p>
        </Section>
      )}
      {rows.length > 0 && (
        <Section title="Writes to a vendor">
          {vendors.length === 0 ? <p>No vendor has an owner.</p> : <ul>{vendors.map(({ vendor, owners }) => <li key={vendor} className="border-t border-border py-2">{vendor}<Agents agents={owners} none="" /></li>)}</ul>}
        </Section>
      )}
      {uncovered.length > 0 && <Section title="In no route"><Agents agents={uncovered} none="" /></Section>}
      <Section title="House rules">
        <ul>
          {rules.map(({ id, text: rule, origin, external }) => (
            <li key={id} className="border-t border-border py-2 [overflow-wrap:anywhere]">
              {rule}
              <span className="block text-[12px] text-muted-foreground">{ORIGIN[origin]}{external ? '' : ', not for external agents'}</span>
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}

export function OwnershipPolicy() {
  const [project, setProject] = useProject();
  const { data, error, isError, isFetched, refetch } = usePolicy(project);
  if (error instanceof TagsError && (error.status === 401 || error.status === 403)) {
    return <p data-component="fleet-policy" className="p-4 text-[13px]">The policy is private. Ask the person who runs this Overdeck.</p>;
  }
  const again = <button type="button" onClick={() => void refetch()} className={LINK_BUTTON}>Try again</button>;
  return (
    <div data-component="fleet-policy" className="h-full overflow-y-auto text-[13px] text-foreground">
      <div className="mx-auto max-w-[1100px] p-4 @container">
        {(data ? data.projects.length > 0 : project !== '') && (
          <Choice label="Policy of" value={project} options={[['', 'The operator'], ...(data?.projects ?? []).map(({ key, name }) => [key, name] as const)]} onChange={setProject} />
        )}
        {data === undefined && (isFetched
          ? <p role="alert" className="mt-4">The policy could not be loaded. {again}</p>
          : <p className="mt-4 text-muted-foreground">Loading the policy…</p>)}
        {data !== undefined && isError && <p role="alert" className="mt-4">The policy could not be loaded again. This is how it was before. {again}</p>}
        {data !== undefined && <Policy view={data} />}
      </div>
    </div>
  );
}
