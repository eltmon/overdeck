/**
 * PAN-7746: the line about the projects that a total may be wrong for. The name
 * of a project that could not be checked opens its Home, which says why.
 */
import { Fragment } from 'react';

import { navigateToProject } from '../../lib/navigateToProject';
import { needsYouGapPieces, type IssueStateGaps } from '../../lib/needsYouPush';

interface GapLineProps {
  gaps: IssueStateGaps;
  /** Called before the page changes, for a panel that has to close. */
  onOpen?: () => void;
}

export function GapLine({ gaps, onOpen }: GapLineProps) {
  return needsYouGapPieces(gaps).map(({ text, projectKey }, index) => (projectKey === undefined
    ? <Fragment key={index}>{text}</Fragment>
    : (
      <button
        key={index}
        type="button"
        className="underline-offset-2 hover:underline"
        onClick={() => {
          onOpen?.();
          navigateToProject(projectKey);
        }}
      >
        {text}
      </button>
    )));
}
