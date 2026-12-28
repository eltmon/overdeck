/**
 * PAN-7686 · Browse an organization (`/projects/browse?org=<login>`), from the mockup of PAN-7677, screen 3.
 *
 * It shows what the `gh` account of this computer may see of an organization on GitHub, 100 repositories for each
 * request. Nothing is downloaded, registered or checked here. It is a page and not a step of the Add-project dialog,
 * so the list stays behind the clone form when a person cancels it.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { projectDeckKey } from '@overdeck/contracts';

import { useDeckNavigation } from '../components/frame/deck/deckNavigation';
import { RowButton } from '../components/home/sheet/RowButton';
import { RepositoryRow } from '../components/project/browse/RepositoryRow';
import { useAddProjectDialog } from '../components/project/new/addProjectDialogStore';
import {
  BROWSE_ORGANIZATION_PATH, clockTime, isGithubLink, openOrganizationPage, organizationOf, organizationsQuery, problemWords,
  searchRepositories, useOrganizationRepositories, useRepositoryStars, type CatalogRepository, type RepositoriesPage,
} from '../lib/organizationCatalog';
import { useProjectPersonal, useToggleProjectStar } from '../lib/projectPersonal';
import { fetchRegisteredProjects, type RegisteredProject } from '../lib/registeredProjects';

const ROWS_AT_ONCE = 100;
/** A search reads the pages that are missing: after a pause in typing, from this many letters, and at most so many pages. */
const SEARCH_PAUSE_MS = 300;
const SEARCH_FROM_LETTERS = 2;
const PAGES_FOR_A_SEARCH = 10;
const INPUT = 'h-8 w-full max-w-[360px] rounded-md border border-input bg-background px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground';
const HEADING = 'text-[26px] font-medium leading-tight tracking-tight text-foreground [overflow-wrap:anywhere]';

const organizationFromAddress = () => organizationOf(new URLSearchParams(window.location.search).get('org') ?? '');

export function BrowseOrganizationPage() {
  const [org, setOrg] = useState(organizationFromAddress);
  useEffect(() => {
    // Another path is another page: this one is about to go, and must not read the organizations first.
    const onPopState = () => { if (window.location.pathname === BROWSE_ORGANIZATION_PATH) setOrg(organizationFromAddress()); };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return (
    <div data-testid="browse-organization" className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-[1080px] px-4 py-6 text-sm">
        {org ? <Repositories key={org} org={org} /> : <OrganizationChoice />}
      </div>
    </div>
  );
}

/** What always works: a link, also the one that was searched for, or a folder that is here already. */
function OtherWays({ link }: { link?: string }) {
  return (
    <div className="flex flex-wrap gap-2">
      <RowButton onClick={() => useAddProjectDialog.getState().show('clone', undefined, { initialUrl: link })}>Paste a link</RowButton>
      <RowButton onClick={() => useAddProjectDialog.getState().show('existing')}>Open a folder</RowButton>
    </div>
  );
}

function ProblemNote({ error, org, onTryAgain, isReading, link }: { error: Error; org: string | null; onTryAgain: () => void; isReading: boolean; link?: string }) {
  const { text, detail } = problemWords(error, org);
  return (
    <div role="alert" data-testid="browse-problem" className="mt-4 rounded-md border border-border bg-card px-3 py-3">
      <p className="text-foreground">{text}</p>
      {detail && <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <RowButton onClick={onTryAgain} disabled={isReading}>Try again</RowButton>
        <OtherWays link={link} />
      </div>
    </div>
  );
}

function OrganizationField() {
  const [text, setText] = useState('');
  const [wrong, setWrong] = useState(false);
  const open = (event: FormEvent) => {
    event.preventDefault();
    const org = organizationOf(text);
    setWrong(org === null);
    if (org) openOrganizationPage(org);
  };
  return (
    <form onSubmit={open} className="mt-4">
      <label htmlFor="browse-organization-name" className="block text-xs text-muted-foreground">Name or link of an organization</label>
      <div className="mt-1 flex items-center gap-2">
        <input
          id="browse-organization-name"
          value={text}
          onChange={(event) => { setText(event.target.value); setWrong(false); }}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="acme"
          aria-invalid={wrong}
          aria-describedby={wrong ? 'browse-organization-wrong' : undefined}
          className={INPUT}
        />
        <button type="submit" className="inline-flex h-8 shrink-0 items-center rounded-md border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-accent">Open</button>
      </div>
      {wrong && <p id="browse-organization-wrong" role="alert" className="mt-1 text-xs text-destructive-foreground">This is not the name of an organization on GitHub.</p>}
    </form>
  );
}

function OrganizationChoice() {
  const { data, error, isFetching, refetch } = useQuery(organizationsQuery);
  return (
    <>
      <h1 className={HEADING}>Browse an organization</h1>
      <p className="mt-2 text-muted-foreground">See its repositories on GitHub and choose what you want to work on. Nothing is downloaded before that.</p>
      {isFetching && <p role="status" className="mt-4 text-muted-foreground">Asking GitHub for your organizations…</p>}
      {data && !error && (
        <section aria-label="Organizations" className="mt-4">
          <p className="text-xs text-muted-foreground">
            {data.organizations.length > 0 ? `Organizations of ${data.account}` : `GitHub names no organization of ${data.account}.`}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {data.organizations.map(({ login, name }) => (
              <RowButton key={login} onClick={() => openOrganizationPage(login)}>{name || login}</RowButton>
            ))}
          </div>
        </section>
      )}
      {error && <ProblemNote error={error} org={null} onTryAgain={() => void refetch()} isReading={isFetching} />}
      <OrganizationField />
      {data?.organizations.length === 0 && <div className="mt-4"><OtherWays /></div>}
    </>
  );
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

function Summary({ first }: { first: RepositoriesPage }) {
  const hidden = first.all - first.total;
  return (
    <p className="mt-2 text-muted-foreground">
      {count(first.total, 'repository', 'repositories')}. Nothing is downloaded and nothing is checked until you choose one.
      {hidden > 0 && ` ${count(hidden, 'archived or fork is', 'archived or forks are')} hidden.`}
    </p>
  );
}

function notSearched(archived: boolean, forks: boolean): string {
  if (archived && forks) return '';
  return archived ? ' Forks are not searched.' : forks ? ' Archived repositories are not searched.' : ' Archived and forks are not searched.';
}

/** The projects here, by their repository. With several projects of one repository, the first one. */
function useProjectsByRepository(): ReadonlyMap<string, RegisteredProject> {
  const { data: projects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 });
  const byRepository = new Map<string, RegisteredProject>();
  for (const project of projects ?? []) {
    const repository = project.githubRepo?.toLowerCase();
    if (repository && !byRepository.has(repository)) byRepository.set(repository, project);
  }
  return byRepository;
}

function Repositories({ org }: { org: string }) {
  const [archived, setArchived] = useState(false);
  const [forks, setForks] = useState(false);
  const [shown, setShown] = useState(ROWS_AT_ONCE);
  // `upTo`: how many pages this search may bring the list to.
  const [search, setSearch] = useState({ text: '', upTo: 0 });
  const [settledText, setSettledText] = useState('');
  const { pages, error, refused, isReading, hasMore, readNext, refresh, tryAgain } = useOrganizationRepositories(org, { archived, forks });
  const first = pages.at(0);
  const projects = useProjectsByRepository();
  const projectOf = ({ nameWithOwner }: CatalogRepository) => projects.get(nameWithOwner.toLowerCase());
  const projectStars = useProjectPersonal(projects.size > 0);
  const setProjectStar = useToggleProjectStar();
  const { isStarred, setStar } = useRepositoryStars(first?.starredIds ?? []);
  const { selectProject } = useDeckNavigation();

  // As the first page brought them: a click fills or empties a star, and moves no row. A project's star is not here.
  const starred = (first?.starred ?? []).filter((repository) => !projectOf(repository));
  const above = new Set(starred.map(({ id }) => id));
  // A repository that changes between two reads moves up, and can come twice.
  const read = new Map(pages.flatMap((page) => page.repositories).map((entry) => [entry.id, entry]));
  const readCount = read.size;
  const repositories = [...read.values()].filter(({ id }) => !above.has(id));

  const text = search.text.trim();
  const link = isGithubLink(text) ? text : undefined;
  const found = text ? searchRepositories([...starred, ...repositories], text) : [];
  // The one repository of a link is all there is to find.
  const isSearchedOut = !hasMore || (link !== undefined && found.length > 0);
  const mayReadOn = text.length >= SEARCH_FROM_LETTERS && !isSearchedOut && error === null && pages.length < search.upTo;

  useEffect(() => {
    const timer = setTimeout(() => setSettledText(text), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  const readsOn = mayReadOn && settledText === text && first !== undefined && !isReading;
  useEffect(() => {
    if (readsOn) void readNext();
    // One read for each page that came: `readNext` is another function in each render.
  }, [readsOn, pages.length]);

  const rows = text ? found : repositories;
  /** The list begins anew with its first page. */
  const startOver = () => {
    setShown(ROWS_AT_ONCE);
    setSearch({ ...search, upTo: 1 + PAGES_FOR_A_SEARCH });
  };
  const filter = (set: (on: boolean) => void) => (on: boolean) => {
    set(on);
    startOver();
  };
  const showMore = () => {
    if (!text && repositories.length <= shown) void readNext();
    setShown(shown + ROWS_AT_ONCE);
  };

  const starOf = (repository: CatalogRepository) => {
    const project = projectOf(repository);
    if (!project) {
      const on = isStarred(repository.id);
      return { starred: on, onToggle: () => setStar(repository, !on) };
    }
    if (!projectStars.canStar(project.key)) return undefined;
    const on = projectStars.stars.has(project.key);
    return { starred: on, onToggle: () => setProjectStar(project.key, !on) };
  };
  const workHere = (repository: CatalogRepository) => {
    useAddProjectDialog.getState().show('clone', undefined, {
      initialUrl: repository.cloneUrl,
      // The app leaves this page for the new project before this runs.
      onCreated: (project) => {
        if (!isStarred(repository.id)) return;
        setProjectStar(project.key, true);
        setStar(repository, false);
      },
    });
  };
  const openerOf = (repository: CatalogRepository) => {
    const project = projectOf(repository);
    return project && (() => selectProject(projectDeckKey(project)));
  };
  const list = (label: string, entries: CatalogRepository[], readAt: string) => (
    <ul aria-label={label} className="mt-2 rounded-md border border-border bg-card">
      {entries.map((repository) => (
        <RepositoryRow
          key={repository.id}
          repository={repository}
          readAt={readAt}
          star={starOf(repository)}
          onOpen={openerOf(repository)}
          onWorkHere={() => workHere(repository)}
        />
      ))}
    </ul>
  );

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <h1 className={HEADING}>{first?.organization.name || first?.organization.login || org} on GitHub</h1>
        <RowButton variant="quiet" onClick={() => openOrganizationPage()}>Another organization</RowButton>
      </div>
      {first && <Summary first={first} />}
      {!refused && (
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <input
            type="search"
            value={search.text}
            onChange={(event) => { setSearch({ text: event.target.value, upTo: pages.length + PAGES_FOR_A_SEARCH }); setShown(ROWS_AT_ONCE); }}
            placeholder="Search the organization"
            aria-label="Search the organization"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className={INPUT}
          />
          <FilterBox label="Archived" checked={archived} onChange={filter(setArchived)} />
          <FilterBox label="Forks" checked={forks} onChange={filter(setForks)} />
          {first && (
            <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground">
              Read at {clockTime(first.readAt)}
              <RowButton variant="quiet" disabled={isReading} onClick={() => { startOver(); refresh(); }}>Refresh</RowButton>
            </span>
          )}
        </div>
      )}
      {error && <ProblemNote error={error} org={org} onTryAgain={tryAgain} isReading={isReading} link={link} />}
      {refused && <OrganizationField />}
      {!first && isReading && <p role="status" className="mt-4 text-muted-foreground">Asking GitHub for the repositories…</p>}
      {pages.some((page) => page.withheld) && (
        <p className="mt-4 text-muted-foreground">GitHub keeps some repositories of this organization back from this account.</p>
      )}
      {first && text && (
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <p role="status" className="text-muted-foreground">
            {isSearchedOut && found.length === 0
              ? `Nothing found.${notSearched(archived, forks)}`
              : `${found.length} found${isSearchedOut ? '' : ` in ${readCount} of ${first.total}${mayReadOn ? ', reading the rest…' : ''}`}`}
          </p>
          {!isSearchedOut && !mayReadOn && !isReading && error === null && text.length >= SEARCH_FROM_LETTERS && (
            <RowButton onClick={() => setSearch({ ...search, upTo: pages.length + PAGES_FOR_A_SEARCH })}>Search more</RowButton>
          )}
          {!error && (link !== undefined || (isSearchedOut && found.length === 0)) && <OtherWays link={link} />}
        </div>
      )}
      {first && !text && starred.length > 0 && (
        <section className="mt-4">
          <h2 className="text-xs text-muted-foreground">Starred</h2>
          {list('Starred', starred, first.readAt)}
        </section>
      )}
      {first && !text && starred.length + repositories.length === 0 && (
        <div className="mt-4">
          <p className="mb-3 text-muted-foreground">There is no repository to show.</p>
          <OtherWays />
        </div>
      )}
      {first && rows.length > 0 && (
        <section className="mt-4">
          {!text && <h2 className="text-xs text-muted-foreground">All repositories</h2>}
          {list(text ? 'Found repositories' : 'All repositories', rows.slice(0, shown), first.readAt)}
        </section>
      )}
      {first && (rows.length > shown || (hasMore && !text)) && (
        <div className="mt-3 flex justify-center">
          <RowButton onClick={showMore} disabled={isReading && !text}>{isReading && !text ? 'Asking GitHub…' : 'Show more'}</RowButton>
        </div>
      )}
    </>
  );
}

function FilterBox({ label, checked, onChange }: { label: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="inline-flex items-center gap-1.5 text-foreground">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="accent-primary" />
      {label}
    </label>
  );
}
