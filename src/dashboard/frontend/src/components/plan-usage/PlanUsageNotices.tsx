/**
 * PlanUsageNotices — the plan-usage widget's two one-time notices (PAN-6055 WI-21, D-10).
 *
 * - `consent`: a provider is waiting for usage access ("Show more agents'
 *   limits?"), with Allow… (Settings → Usage) and Got it.
 * - `new-providers`: a provider other than Claude and Codex reports usage
 *   ("More agents report usage"), with Usage settings and Got it.
 *
 * The first qualifying notice the viewer has not dismissed appears as a
 * 320 px card beside the left menu 1.8 s after the widget renders with data;
 * one notice per page load, so the other waits for a later load. Escape, Got
 * it and either action add its id to the `dismissedNotices` pref.
 */
import type { PlanUsageSnapshot } from '@overdeck/contracts';
import { useEffect, useState, type RefObject } from 'react';

import { openSettingsSection } from '../../lib/settingsSection';
import { BesideMenu } from '../frame/BesideMenu';
import { Button } from '../primitives/Button';
import { activeAccount } from './usageFormat';
import { usePlanUsagePrefs } from './usePlanUsagePrefs';

export const PLAN_USAGE_NOTICE_DELAY_MS = 1800;

type NoticeId = 'consent' | 'new-providers';

interface Notice {
  id: NoticeId;
  title: string;
  body: string;
  action: string;
  /** Where the action lands: the "Usage access" list for consent, else Settings → Usage. */
  section: 'usage-access' | 'usage';
}

/** "A", "A and B", "A, B and C". */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function namesWith(snapshot: PlanUsageSnapshot, match: (id: string, status: string | undefined) => boolean): string[] {
  return snapshot.providers.filter((provider) => match(provider.id, activeAccount(provider)?.status)).map((provider) => provider.name);
}

/** The first qualifying notice not yet dismissed (D-10 order), or null. */
export function pickNotice(snapshot: PlanUsageSnapshot, dismissed: readonly string[]): Notice | null {
  const asking = namesWith(snapshot, (_id, status) => status === 'needs_consent');
  if (asking.length > 0 && !dismissed.includes('consent')) {
    const one = asking.length === 1;
    return {
      id: 'consent',
      title: "Show more agents' limits?",
      body: `${joinNames(asking)} can show ${one ? 'its' : 'their'} usage here if you allow ${one ? 'it' : 'them'} to read ${one ? 'its sign-in' : 'their sign-ins'}.`,
      action: 'Allow…',
      section: 'usage-access',
    };
  }
  const reporting = namesWith(snapshot, (id, status) => id !== 'claude' && id !== 'codex' && status === 'ok');
  if (reporting.length > 0 && !dismissed.includes('new-providers')) {
    return {
      id: 'new-providers',
      title: 'More agents report usage',
      body: `${joinNames(reporting)} now show their limits here. Hide any in Usage settings.`,
      action: 'Usage settings',
      section: 'usage',
    };
  }
  return null;
}

export function PlanUsageNotices({ snapshot, anchorRef }: { snapshot: PlanUsageSnapshot; anchorRef: RefObject<HTMLElement | null> }) {
  const [prefs, setPrefs] = usePlanUsagePrefs();
  const [shownId, setShownId] = useState<NoticeId | null>(null);
  const [doneThisLoad, setDoneThisLoad] = useState(false);
  const notice = doneThisLoad ? null : pickNotice(snapshot, prefs.dismissedNotices);
  const noticeId = notice?.id ?? null;

  useEffect(() => {
    if (noticeId === null) return undefined;
    const handle = setTimeout(() => setShownId(noticeId), PLAN_USAGE_NOTICE_DELAY_MS);
    return () => clearTimeout(handle);
  }, [noticeId]);

  const visible = notice !== null && shownId === notice.id;
  const dismiss = () => {
    if (!notice) return;
    setPrefs({ dismissedNotices: [...prefs.dismissedNotices, notice.id] });
    setDoneThisLoad(true);
  };

  useEffect(() => {
    if (!visible) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });

  if (!visible || !notice) return null;
  return (
    <BesideMenu anchorRef={anchorRef}>
      <div
        role="dialog"
        aria-label={notice.title}
        className="w-[320px] max-w-[calc(100vw-24px)] rounded-lg border border-border bg-popover p-3 text-[12.5px] shadow-lg"
        data-testid={`plan-usage-notice-${notice.id}`}
      >
        <div className="mb-1 text-[13px] font-medium text-foreground">{notice.title}</div>
        <p className="mb-2.5 text-muted-foreground">{notice.body}</p>
        <div className="flex items-center gap-2">
          <Button variant="primary" size="sm" onClick={() => { openSettingsSection(notice.section); dismiss(); }}>{notice.action}</Button>
          <Button variant="ghost" size="sm" onClick={dismiss}>Got it</Button>
        </div>
      </div>
    </BesideMenu>
  );
}
