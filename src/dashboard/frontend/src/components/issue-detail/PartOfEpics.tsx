/** "Part of <EPIC>": the kept epics that list the issue, each a way to its page (PAN-7139). */
import { navigateToEpic } from '../epics/openEpic';
import { useEpicList } from '../epics/useEpicList';

export function PartOfEpics({ issueId }: { issueId: string }) {
  const epics = useEpicList().filter((epic) => epic.ticketKeys?.some((key) => key.toUpperCase() === issueId.toUpperCase()));
  if (epics.length === 0) return null;
  return (
    <div data-testid="ticket-epics" className="flex flex-wrap gap-x-3 text-[12px] text-muted-foreground">
      {epics.map((epic) => (
        <button key={epic.key} type="button" title={epic.title ?? undefined} onClick={() => navigateToEpic(epic.key)} className="hover:text-foreground hover:underline">
          Part of <span className="font-mono-ui">{epic.key}</span>
        </button>
      ))}
    </div>
  );
}
