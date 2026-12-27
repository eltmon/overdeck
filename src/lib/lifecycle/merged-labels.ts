/** What a merge changes on the labels of a ticket: `label-cleanup.ts` writes it as a step of its own, `merged-ticket-write.ts` with the next one. */
export const MERGED_LABELS = {
  add: { name: 'merged', color: '0e8a16', description: 'Merged to main' }, // green
  remove: ['in-review', 'in-progress', 'merge-agent'],
} as const;
