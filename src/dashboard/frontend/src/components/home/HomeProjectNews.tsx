/**
 * PAN-7685: Home has no project list, so the projects with news get a section of their own: the most urgent
 * first, nothing about gaps alone, and no section without news.
 */
import { projectDeckKey } from '@overdeck/contracts';

import { useListNews, type NewsPart } from '../../lib/projectNews';
import { usePanesStore } from '../../lib/panesStore';
import { ProjectNewsLinks } from '../frame/ProjectNewsLinks';
import { HomeSection } from './sheet/HomeSection';
import { ShowMore } from './sheet/ShowMore';
import { HOME_GROUP_LIMIT } from './sheet/sheetLimits';

interface NewsProject {
  key: string;
  name: string;
}

const URGENCY: readonly NewsPart['kind'][] = ['reviews', 'main', 'merges'];

/** The project page is the deck's Home tab; a deck opens on its last tab. */
function openProjectPage(project: NewsProject): void {
  const deckKey = projectDeckKey(project);
  usePanesStore.getState().ensureHome(deckKey);
  const panes = usePanesStore.getState();
  const home = panes.panesByWorkspace[deckKey]?.find((pane) => pane.paneType === 'home');
  if (home) panes.setActivePane(deckKey, home.paneId);
  window.history.pushState({}, '', `/command-deck/${encodeURIComponent(deckKey)}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function HomeProjectNews({ projects }: { projects: readonly NewsProject[] }) {
  const newsOf = useListNews(projects.length > 0);
  const rows = projects
    .map((project) => {
      const parts = newsOf(project.key);
      return { project, parts, urgency: URGENCY.findIndex((kind) => parts.some((part) => part.kind === kind)) };
    })
    .filter(({ urgency }) => urgency >= 0)
    .sort((a, b) => a.urgency - b.urgency || a.project.name.localeCompare(b.project.name));
  if (rows.length === 0) return null;
  return (
    <HomeSection id="home-project-news" title="Since you were there" count={rows.length}>
      <ShowMore
        limit={HOME_GROUP_LIMIT}
        rows={rows.map(({ project, parts }) => (
          <div key={project.key} data-testid={`home-news-${project.key}`} className="px-4 py-2.5">
            <button
              type="button"
              onClick={() => openProjectPage(project)}
              className="block max-w-full truncate text-left text-[13px] font-medium text-foreground hover:underline hover:underline-offset-2"
            >
              {project.name}
            </button>
            <ProjectNewsLinks parts={parts} className="mt-0.5" />
          </div>
        ))}
      />
    </HomeSection>
  );
}
