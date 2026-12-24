/** Why a project's issue list may miss issues (PAN-7251); see `ProjectData.scan`. */
export type ProjectScanGap = 'waiting' | 'failed';

/** The words for such a list: never a zero. */
export const SCAN_WORDS: Readonly<Record<ProjectScanGap, { short: string; line: string }>> = {
  waiting: { short: 'loading', line: 'Loading issues. The server is still reading this project after its start.' },
  failed: { short: 'not known', line: 'The issues of this project could not be read. The server tries again every few minutes.' },
};
