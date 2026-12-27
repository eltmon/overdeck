/** The second line of an issue row in the left list: the issue ID, the state with its times, the model and the progress. */
import type { ReactNode } from 'react';
import { IssueStateLine } from '../../issue-times/IssueStateLine';
import type { IssueStanding } from '../issueStanding';
import { featureRowMetaParts, type FeatureRowMetaInput } from './featureRowMeta';
import rowStyles from './issueRow.module.css';

export function FeatureMetaWords({ issueId, needsYou, standing, lead, ...row }: FeatureRowMetaInput & {
  issueId: string; needsYou: boolean; standing: IssueStanding | null; lead: ReactNode;
}) {
  return <IssueStateLine issueId={issueId} needsYou={needsYou} standing={standing} extra={featureRowMetaParts(row)} lead={lead} className={rowStyles.words} />;
}
