/** PAN-7324: where an issue's PRD, plan or tasks were read from (`readFrom` of `src/lib/overdeck/issue-documents.ts`). */
export type DocumentPlace = 'workspace' | 'local' | 'origin' | 'branch';

const PLACES: Record<DocumentPlace, string> = {
  workspace: 'the issue’s workspace',
  local: 'the project folder on this machine',
  origin: 'the main branch on the remote (origin), as last fetched',
  branch: 'the issue’s branch',
};

/** Nothing when the server did not say, such as a server from before the update. */
export function ReadFromLine({ readFrom }: { readFrom: DocumentPlace | undefined }) {
  if (!readFrom) return null;
  return <p data-testid="read-from" className="text-[12px] text-muted-foreground">Read from {PLACES[readFrom]}.</p>;
}
