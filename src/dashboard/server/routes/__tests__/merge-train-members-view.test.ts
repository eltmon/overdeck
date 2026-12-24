/** PAN-7177: the sidebar's train chips read which issue is in which batch, and nothing else. */
import { expect, it } from 'vitest';
import { mergeTrainMembersView } from '../merge-train.js';

it('keeps the batches in order, with the fields a chip shows', () => {
  const generation = {
    name: 'uat/pan-otter-1', status: 'ready', baseSha: 'abc', heldOut: [{ issueId: 'PAN-9' }], stack: { url: 'x' },
    members: [{ issueId: 'PAN-1', mergeOrder: 1, headSha: 'def', title: 'long' }, { issueId: 'PAN-2', mergeOrder: 2 }],
  };
  expect(mergeTrainMembersView([
    { projectKey: 'pan', projectName: 'Overdeck', enabled: true, generations: [generation, { name: 'uat/pan-seal-2', status: 'failed' }] },
    { projectKey: 'other', projectName: 'Other', enabled: false, generations: [] },
  ])).toEqual([
    { projectKey: 'pan', generations: [
      { name: 'uat/pan-otter-1', status: 'ready', members: [{ issueId: 'PAN-1', mergeOrder: 1 }, { issueId: 'PAN-2', mergeOrder: 2 }] },
      { name: 'uat/pan-seal-2', status: 'failed', members: [] },
    ] },
    { projectKey: 'other', generations: [] },
  ]);
});
