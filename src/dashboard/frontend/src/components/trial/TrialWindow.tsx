/**
 * A window without the frame of the dashboard: a pop-out, a terminal or the branch review. In a trial it has the line
 * of the trial too (PAN-8467), and its page, which is as high as the window, gets the rest of the height.
 */
import { Suspense, type ReactNode } from 'react';

import { isInsideTrial } from '../../lib/trial';
import { TrialLine } from './TrialLine';

export function TrialWindow({ children }: { children: ReactNode }) {
  const page = <Suspense fallback={null}>{children}</Suspense>;
  if (!isInsideTrial()) return page;
  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background">
      <TrialLine />
      <div className="min-h-0 flex-1 [&>.h-screen]:h-full">{page}</div>
    </div>
  );
}
