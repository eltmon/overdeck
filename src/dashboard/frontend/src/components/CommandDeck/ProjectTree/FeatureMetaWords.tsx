/** The second line of an issue row in the left list: the issue ID, the state with its times, the model and the progress. */
import type { ReactNode } from 'react';
import type { IssueState } from '@overdeck/contracts';
import type { Opened } from '../../../lib/issueTimes';
import { IssueStateLine } from '../../issue-times/IssueStateLine';
import type { IssueStanding } from '../issueStanding';
import { featureRowMetaParts, type FeatureRowMetaInput } from './featureRowMeta';
import rowStyles from './issueRow.module.css';

export function FeatureMetaWords({ issueId, state, opened, needsYou, standing, lead, ...row }: FeatureRowMetaInput & {
  issueId: string; state: IssueState | undefined; opened: Opened; needsYou: boolean; standing: IssueStanding | null; lead: ReactNode;
}) {
  return <IssueStateLine issueId={issueId} state={state} opened={opened} needsYou={needsYou} standing={standing} extra={featureRowMetaParts(row)} lead={lead} className={rowStyles.words} />;
}
