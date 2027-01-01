/**
 * The phone's four destinations (PAN-7945): Home, Chats, Projects and Tools. The tab bar, the header of a
 * page below one of them, and the hook that reads the screen from the address.
 *
 * They only show what the machine's own answers allow and open addresses. They call no route, so they
 * give a phone no right that the screen they open does not have. "To approve" is named only to the owner
 * the machine showed messages to.
 */
import { type ReactNode, useEffect, useState } from 'react';
import { Folder, House, LayoutGrid, type LucideIcon, MessagesSquare } from 'lucide-react';

import { MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS, MobileScreenHeader } from './brand';
import { describePhonePath, PHONE_HOME_PATH, routeOfPath, tabRootPath, type MobileRoute, type MobileTab } from './mobileNavigation';
import { enterPhonePage, loadPhoneHistory, openPhoneTab, type PhoneEntry, type PhoneTab } from './phoneHistory';

const TABS: ReadonlyArray<{ tab: PhoneTab; label: string; icon: LucideIcon }> = [
  { tab: 'home', label: 'Home', icon: House },
  { tab: 'chats', label: 'Chats', icon: MessagesSquare },
  { tab: 'projects', label: 'Projects', icon: Folder },
  { tab: 'tools', label: 'Tools', icon: LayoutGrid },
];

export const SCREEN_TITLES: Record<MobileTab, string> = {
  home: 'Home',
  'needs-you': 'Needs you',
  'to-approve': 'To approve',
  conversations: 'Chats',
  projects: 'Projects',
  pipeline: 'Pipeline',
  timelapse: 'Codebase timelapse',
  tools: 'Tools',
  browser: 'Browser',
  usage: 'Usage',
  bots: 'Bots',
};

export interface PhonePage {
  readonly route: MobileRoute;
  /** Its place in the history of this machine and tab. */
  readonly entry: PhoneEntry;
}

function readPhonePage(machine: string): PhonePage {
  // First, because it can lead to another address.
  const entry = enterPhonePage(machine, describePhonePath, PHONE_HOME_PATH);
  return { entry, route: routeOfPath(`${window.location.pathname}${window.location.search}`) };
}

/** The screen the address names, for this machine; it follows every step of the browser's history. */
export function usePhonePage(machine: string): PhonePage {
  const [page, setPage] = useState(() => {
    loadPhoneHistory();
    return readPhonePage(machine);
  });
  useEffect(() => {
    const onPopState = () => setPage(readPhonePage(machine));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [machine]);
  return page;
}

/** The tab bar. A tab opens where it was left; the open tab goes to its first screen. */
export function PhoneNavigation({ current }: { current: PhoneTab }) {
  return (
    <nav aria-label="Phone sections" className="flex shrink-0 border-t border-border bg-card pb-[env(safe-area-inset-bottom)]">
      {TABS.map(({ tab, label, icon: Icon }) => (
        <button
          key={tab}
          type="button"
          aria-current={current === tab ? 'page' : undefined}
          onClick={() => openPhoneTab(tab, tabRootPath(tab))}
          className={`flex min-h-touch min-w-touch flex-1 flex-col items-center justify-center gap-0.5 whitespace-nowrap py-[8px] text-[length:var(--phone-text-tab)] ${
            current === tab ? 'font-medium text-foreground' : 'text-muted-foreground'
          }`}
        >
          <Icon className="h-[min(1.25rem,7vw)] w-[min(1.25rem,7vw)]" aria-hidden />
          {label}
        </button>
      ))}
    </nav>
  );
}

/** The header of a page below a tab: Back, what the page is, and the machine it shows. */
export function PhoneSectionHeader({ title, machine, onBack }: { title: ReactNode; machine: string; onBack: () => void }) {
  return (
    <MobileScreenHeader
      leading={
        <>
          <button type="button" onClick={onBack} className="-ml-2 min-h-touch min-w-touch shrink-0 px-2 text-sm font-medium text-foreground">
            Back
          </button>
          <div className="min-w-0 flex-[1_1_0%]">
            <h1 className="line-clamp-2 break-words text-sm font-medium text-foreground">{title}</h1>
            <p className="truncate text-xs text-muted-foreground">{machine}</p>
          </div>
        </>
      }
    />
  );
}

export interface PhoneLink {
  readonly label: string;
  readonly detail?: string;
  /** How much waits there; a dash stands for a number that is not known. */
  readonly count?: number | string;
  readonly icon: LucideIcon;
  readonly onOpen: () => void;
}

/** Rows that lead to other pages. */
export function PhoneLinkList({ label, links }: { label: string; links: readonly PhoneLink[] }) {
  return (
    <ul aria-label={label} className="divide-y divide-border border-b border-border">
      {links.map(({ label: name, detail, count, icon: Icon, onOpen }) => (
        <li key={name} data-phone-item={name}>
          <button type="button" onClick={onOpen} className="phone-row flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left active:bg-muted">
            <Icon className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className={MOBILE_ROW_TITLE_CLASS}>{name}</span>
              {detail ? <span className={MOBILE_ROW_META_CLASS}>{detail}</span> : null}
            </span>
            {count === undefined ? null : <span className="shrink-0 text-sm font-medium tabular-nums text-foreground">{count}</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}
