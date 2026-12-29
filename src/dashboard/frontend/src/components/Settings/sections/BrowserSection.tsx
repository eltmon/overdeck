/**
 * Settings → Browser (PAN-6044, PRD §5.15, D-11): the shell for the server-owned browser's
 * settings. Its sub-sections come from BROWSER_SETTINGS_SUBSECTIONS; P3 adds Engine and General,
 * P9 the import rows.
 */
import { BROWSER_SETTINGS_SUBSECTIONS } from '../browser/subsections';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

export function BrowserSection() {
  return (
    <section {...settingsPlaceProps('browser')} className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-2">{settingsPlaceLabel('browser')}</h2>
      <nav aria-label="Browser settings" className="flex flex-wrap gap-3 mb-4 text-xs">
        {BROWSER_SETTINGS_SUBSECTIONS.map((subsection) => (
          <a key={subsection.id} href={`#${subsection.id}`} className="text-muted-foreground hover:text-foreground">
            {subsection.label}
          </a>
        ))}
      </nav>
      {BROWSER_SETTINGS_SUBSECTIONS.map(({ id, label, Component }) => (
        <div key={id} className="mb-6">
          <h3 {...settingsPlaceProps(id)} className="text-foreground text-sm font-semibold mb-2 scroll-mt-4">
            {label}
          </h3>
          <Component />
        </div>
      ))}
    </section>
  );
}
