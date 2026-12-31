import { useBuildDrift } from '../../lib/buildDrift';
import { changelogUrl, useOverdeckVersion } from '../../lib/overdeckVersion';

// PAN-8327: from 900 px up. A canary's long version is cut there, and in a wider window beside the network notice.
const CONTROL = 'chrome-control shrink-0 truncate rounded-md px-1 py-1 font-mono-ui text-[11px] transition-colors hover:bg-accent focus:outline-none focus:ring-2 focus:ring-ring max-[899px]:hidden max-[1359px]:max-w-[72px] '
  + 'group-has-[[data-testid=network-status-chip]]/topbar:max-[1759px]:max-w-[72px]';

/**
 * PAN-7787: the version beside the brand, which opens its changelog entry. Once a
 * newer version is known it takes the same place and opens the updater.
 */
export function VersionLink({ onOpenUpdater }: { onOpenUpdater: () => void }) {
  const { version, isDev, newerVersion } = useOverdeckVersion();
  const commit = useBuildDrift((s) => s.serverCommit);
  if (version === null) return null;
  const titled = (lead: string) => [lead, isDev ? 'source checkout' : null, commit ? `build ${commit.slice(0, 8)}` : null]
    .filter(Boolean)
    .join(' · ');
  if (newerVersion !== null) {
    return (
      <button
        type="button"
        onClick={onOpenUpdater}
        aria-label={`Version ${newerVersion} is available, open the updater`}
        title={titled(`You run ${version}`)}
        data-testid="topbar-version"
        className={`${CONTROL} text-foreground`}
      >
        {/* Beside the network notice there is only room for the short word. */}
        <span className="max-[1439px]:hidden group-has-[[data-testid=network-status-chip]]/topbar:hidden">{`v${newerVersion} available`}</span>
        <span className="min-[1440px]:hidden group-has-[[data-testid=network-status-chip]]/topbar:inline">Update</span>
      </button>
    );
  }
  return (
    <a
      href={changelogUrl(version)}
      target="_blank"
      rel="noreferrer"
      aria-label={`Version ${version}, open the changelog`}
      title={titled(`Version ${version}`)}
      data-testid="topbar-version"
      className={`${CONTROL} text-muted-foreground hover:text-foreground`}
    >
      {`v${version}`}
    </a>
  );
}
