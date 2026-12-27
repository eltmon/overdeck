/**
 * PAN-7459: "Claude context by role" in Work → Analytics, from
 * `GET /api/metrics/role-context` (`src/lib/overdeck/role-context.ts`): how much
 * context a role's sessions start with and carry, over five weeks.
 */
import { useQuery } from '@tanstack/react-query';

import { Money } from './shared/Money';
import { formatTokenCount } from './usage/format';

interface RoleContextWeek { start: number; sessions: number; requests: number; medianFirst: number | null; averageContext: number | null }
interface RoleContextAnswer {
  generatedAt: string;
  roles: Array<{ role: string; weeks: RoleContextWeek[] }>;
  advisor: Array<{ start: number; calls: number; tokens: number; cost: number }>;
}

const WEEKS = ['4 weeks ago', '3 weeks ago', '2 weeks ago', 'Last week', 'This week'];
/** A rise that gets the warning colour. */
const NOTABLE_RISE = 0.1;

async function fetchRoleContext(): Promise<RoleContextAnswer> {
  const response = await fetch('/api/metrics/role-context');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<RoleContextAnswer>;
}

/** This week against the oldest earlier week with a value; null when either is missing. */
function changeOf(values: Array<number | null>): number | null {
  const current = values.at(-1);
  const oldest = values.slice(0, -1).find((value) => value !== null);
  return current == null || !oldest ? null : current / oldest - 1;
}

function RoleTable({ title, testId, roles, valueOf, countOf }: {
  title: string;
  testId: string;
  roles: RoleContextAnswer['roles'];
  valueOf: (week: RoleContextWeek) => number | null;
  countOf: (week: RoleContextWeek) => string;
}) {
  return (
    <div className="overflow-x-auto">
      <table data-testid={testId} className="w-full text-[12px]">
        <caption className="pb-1 text-left text-[13px] font-medium text-foreground">{title}</caption>
        <thead className="text-muted-foreground">
          <tr>
            <th scope="col" className="py-1 pr-3 text-left font-normal">Role</th>
            {WEEKS.map((week) => <th key={week} scope="col" className="whitespace-nowrap py-1 pr-3 text-right font-normal">{week}</th>)}
            <th scope="col" className="py-1 text-right font-normal">Change</th>
          </tr>
        </thead>
        <tbody>
          {roles.map(({ role, weeks }) => {
            const change = changeOf(weeks.map(valueOf));
            // Rounded first, so a change shown as +10% is always marked.
            const percent = change === null ? null : Math.round(change * 100);
            const rising = percent !== null && percent >= NOTABLE_RISE * 100;
            return (
              <tr key={role} data-testid={`${testId}-${role}`} className="border-t border-border">
                <th scope="row" className="whitespace-nowrap py-1.5 pr-3 text-left font-normal text-foreground">{role}</th>
                {weeks.map((week) => {
                  const value = valueOf(week);
                  return (
                    <td key={week.start} title={value === null ? undefined : countOf(week)} className="py-1.5 pr-3 text-right tabular-nums">
                      {value === null ? '—' : formatTokenCount(value)}
                    </td>
                  );
                })}
                <td className={`py-1.5 text-right tabular-nums ${rising ? 'text-warning-foreground' : 'text-muted-foreground'}`}>
                  {percent === null ? '—' : `${percent > 0 ? '+' : ''}${percent}%`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function RoleContextPanel() {
  const { data, isError } = useQuery({ queryKey: ['metrics-role-context'], queryFn: fetchRoleContext, refetchInterval: 5 * 60_000 });
  const advisor = data?.advisor.at(-1);

  return (
    <section data-testid="role-context-panel" aria-label="Claude context by role" className="mb-6 flex flex-col gap-3 rounded-lg border border-border bg-card/50 p-4 text-[13px]">
      <h2 className="text-[15px] font-semibold text-foreground">Claude context by role</h2>
      {!data && <p className="text-muted-foreground">{isError ? 'The context numbers could not be read. Try again later.' : 'Loading the context numbers…'}</p>}
      {data && data.roles.length === 0 && <p className="text-muted-foreground">No requests with a recorded context yet.</p>}
      {data && data.roles.length > 0 && (
        <>
          <RoleTable title="First request (median)" testId="role-context-first" roles={data.roles}
            valueOf={(week) => week.medianFirst} countOf={(week) => `${week.sessions.toLocaleString()} sessions`} />
          <RoleTable title="Context (average)" testId="role-context-average" roles={data.roles}
            valueOf={(week) => week.averageContext} countOf={(week) => `${week.requests.toLocaleString()} requests`} />
        </>
      )}
      {advisor && advisor.calls > 0 && (
        <p data-testid="role-context-advisor" className="text-muted-foreground">
          Advisor calls this week: {advisor.calls.toLocaleString()} · {formatTokenCount(advisor.tokens)} · <Money usd={advisor.cost} />
        </p>
      )}
    </section>
  );
}
