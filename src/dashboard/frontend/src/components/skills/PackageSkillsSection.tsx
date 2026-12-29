/**
 * Skills from npm packages (PAN-7837), at the project level of the skill overrides panel: the skills that
 * come with the npm packages a project names. Nothing here loads before a person has confirmed the text, and
 * changed text has to be confirmed again. One pack can cover several packages (`@tanstack/*`); its review
 * shows and confirms them together. The project is read only while the section is open.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import formStyles from '../shared/ModalForm.module.css';
import { AddPacksDialog } from './AddPacksDialog';
import { fetchProjectPackages, PROJECT_PACKAGES_QUERY_KEY, type NpmPackage, type ProjectPackage } from './availablePacks';
import { GroupHeader } from './SkillControls';

const versionAndLicence = (pkg: NpmPackage) => `${pkg.version ?? 'no version'} · ${pkg.license ?? 'no licence stated'}`;

export function PackageSkillsSection({ projectKey }: { projectKey: string }) {
  const [open, setOpen] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const query = useQuery({
    queryKey: [...PROJECT_PACKAGES_QUERY_KEY, projectKey],
    queryFn: () => fetchProjectPackages(projectKey),
    enabled: open,
    retry: false,
  });
  const data = query.data;

  return (
    <section aria-label="Skills from npm packages" data-testid="package-skills" className="pt-2">
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        <GroupHeader
          title="Skills from npm packages"
          open={open}
          onToggle={() => setOpen(value => !value)}
          count={data ? data.packages.length : undefined}
        />
        {open && (
          <div className="border-t border-border text-xs leading-5">
            <p className="max-w-[80ch] px-3 py-2 text-muted-foreground">
              Some npm packages come with skills by their makers. None loads until you confirm its text, and changed text needs a new confirmation.
            </p>
            {query.isLoading && <p role="status" className="border-t border-border px-3 py-2 text-muted-foreground">Reading the installed packages…</p>}
            {query.isError && (
              <p role="alert" className="border-t border-border px-3 py-2 text-body-foreground">
                The packages could not be read: {query.error.message}{' '}
                <button type="button" className="underline underline-offset-2" onClick={() => void query.refetch()}>Retry</button>
              </p>
            )}
            {data?.packages.length === 0 && (
              <p className="border-t border-border px-3 py-2 text-muted-foreground">No installed package this project names comes with skills.</p>
            )}
            {data?.packages.map(pkg => <PackageRow key={pkg.name} pkg={pkg} onReview={() => setReviewing(pkg.packId)} />)}
            {data && data.broughtAlong.length > 0 && (
              <div className="border-t border-border px-3 py-2 text-muted-foreground">
                <p>Found, not loaded: other packages brought these along, and the project does not name them.</p>
                <p className="break-words font-mono-ui">{data.broughtAlong.map(pkg => pkg.name).join(', ')}</p>
              </div>
            )}
            {data?.refused.map(entry => (
              <p key={entry.name} className="border-t border-border px-3 py-2 text-muted-foreground">
                <span className="font-mono-ui">{entry.name}</span> was not read: {entry.reason}
              </p>
            ))}
          </div>
        )}
      </div>
      {reviewing && (
        <AddPacksDialog title="Review skills from npm packages" packIds={[reviewing]} projectKey={projectKey} onClose={() => setReviewing(null)} />
      )}
    </section>
  );
}

function PackageRow({ pkg, onReview }: { pkg: ProjectPackage; onReview: () => void }) {
  return (
    <div data-package={pkg.name} className="list-row flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-2">
      <div className="min-w-0 flex-1 basis-56">
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span className="break-all font-mono-ui text-[13px] text-foreground">{pkg.name}</span>
          <span className="font-mono-ui text-muted-foreground">{versionAndLicence(pkg)}</span>
        </p>
        <p className="break-words text-muted-foreground">
          {pkg.skills.length} skill{pkg.skills.length === 1 ? '' : 's'}: <span className="font-mono-ui">{pkg.skills.join(', ')}</span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {pkg.state === 'confirmed' && <span className="text-muted-foreground">Added</span>}
        {pkg.state === 'changed' && <span className="text-body-foreground">Changed since you confirmed it</span>}
        {pkg.state !== 'confirmed' && (
          <button
            type="button"
            className={formStyles.button}
            aria-label={`${pkg.state === 'changed' ? 'Review' : 'Review and add'} ${pkg.name}`}
            onClick={onReview}
          >
            {pkg.state === 'changed' ? 'Review' : 'Review and add'}
          </button>
        )}
      </div>
    </div>
  );
}
