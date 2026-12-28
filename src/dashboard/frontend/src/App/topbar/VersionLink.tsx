import { useBuildDrift } from '../../lib/buildDrift';
import { changelogUrl, useOverdeckVersion } from '../../lib/overdeckVersion';

/** PAN-7787: the version beside the brand, which opens its changelog entry. */
export function VersionLink() {
  const { version, isDev } = useOverdeckVersion();
  const commit = useBuildDrift((s) => s.serverCommit);
  if (version === null) return null;
  const title = [`Version ${version}`, isDev ? 'source checkout' : null, commit ? `build ${commit.slice(0, 8)}` : null]
    .filter(Boolean)
    .join(' · ');
  return (
    <a
      href={changelogUrl(version)}
      target="_blank"
      rel="noreferrer"
      aria-label={`Version ${version}, open the changelog`}
      title={title}
      data-testid="topbar-version"
      className="chrome-control shrink-0 whitespace-nowrap rounded-md px-1 py-1 font-mono-ui text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring max-[1359px]:hidden"
    >
      {`v${version}`}
    </a>
  );
}
