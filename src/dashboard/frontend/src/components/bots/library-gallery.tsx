/**
 * PAN-8199: `/bots?view=library`, the ready-made jobs for managed bots: 24 starter jobs and the five specialists of Overdeck. With `job=<id>` it
 * is one job with its first result (`library-job.tsx`), `/bots?view=import` takes over a bot from another tool (`library-import.tsx`), and
 * `/bots?bot=<id>&view=job` is where a bot comes from (`library-bot.tsx`). See docs/managed-bots/library.md.
 *
 * To look costs nothing and writes nothing. Nothing on these pages gives a bot an account, a tool or a right to approve, and no rule is
 * switched on here: that happens on the page of the rules, after its own preview.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MANAGED_BOT_JOB_ROLES, type ManagedBotJobEntry, type ManagedBotJobRole } from '@overdeck/contracts';

import { BotAvatar } from './BotAvatar';
import { LibraryBotPage } from './library-bot';
import { ImportManagedBotPage } from './library-import';
import { LibraryJobPage } from './library-job';
import { BUTTON, INPUT, LibraryPage, LibrarySection, ROWS } from './library-parts';
import { goToBots, useBotsAddress } from './managedBotChatsApi';
import { libraryKey, loadLibrary } from './managedBotLibraryApi';

const textOf = ({ title, purpose, role, sources, skills, when }: ManagedBotJobEntry): string => [title, purpose, MANAGED_BOT_JOB_ROLES[role], when, ...sources, ...skills].join('\n').toLowerCase();

export function GalleryManagedBotLibrary() {
  const { bot, job, view } = useBotsAddress();
  if (bot !== null) return <LibraryBotPage key={bot} botId={bot} />;
  if (view === 'import') return <ImportManagedBotPage />;
  return job === null ? <JobList /> : <LibraryJobPage key={job} jobId={job} />;
}

function JobList() {
  const library = useQuery({ queryKey: libraryKey('jobs'), queryFn: loadLibrary, retry: false, networkMode: 'always' });
  const [search, setSearch] = useState('');
  const [role, setRole] = useState<ManagedBotJobRole | ''>('');
  const [source, setSource] = useState('');

  const jobs = library.data?.jobs ?? [];
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = jobs.filter((entry) => (role === '' || entry.role === role) && (source === '' || entry.sources.includes(source)) && words.every((word) => textOf(entry).includes(word)));
  const specialists = shown.filter(({ kind }) => kind === 'specialist');
  const starters = shown.filter(({ kind }) => kind === 'starter');
  const isFiltered = role !== '' || source !== '' || words.length > 0;
  const updates = (library.data?.bots ?? []).filter(({ hasUpdate }) => hasUpdate);

  return (
    <LibraryPage
      title="Ready-made jobs" intro="Look at a job and its first result, then make a bot from it. To look changes nothing and asks no model." back={{ label: 'Back to Bots', go: () => goToBots({}) }}
      problem={library.error && { text: library.error.message, isOld: library.data !== undefined, retry: () => void library.refetch() }}
    >
      <button type="button" className={`${BUTTON} mt-2`} onClick={() => goToBots({ view: 'import' })}>Take over a bot from another tool</button>
      {library.isPending && <p className="mt-4 text-sm text-muted-foreground">Loading the jobs…</p>}
      {library.data && (
        <>
          {updates.length > 0 && (
            <LibrarySection title="New versions" hint="The job of these bots has a newer version. What you changed yourself stays.">
              <ul aria-label="New versions" className={ROWS}>
                {updates.map(({ botId, botName }) => (
                  <li key={botId} className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-foreground">
                    <span className="min-w-0 flex-1 break-words">{botName}</span>
                    <button type="button" className={BUTTON} aria-label={`Look at it: update of ${botName}`} onClick={() => goToBots({ bot: botId, view: 'job' })}>Look at it</button>
                  </li>
                ))}
              </ul>
            </LibrarySection>
          )}
          <search className="mt-4 grid gap-3 sm:grid-cols-3">
            <label className="block text-sm text-foreground">Search
              <input type="search" className={INPUT} placeholder="Triage, release, Sentry" value={search} onChange={(event) => setSearch(event.target.value)} />
            </label>
            <label className="block text-sm text-foreground">Role
              <select className={INPUT} value={role} onChange={(event) => setRole(event.target.value as ManagedBotJobRole | '')}>
                <option value="">Every role</option>
                {(Object.entries(MANAGED_BOT_JOB_ROLES) as [ManagedBotJobRole, string][]).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
            <label className="block text-sm text-foreground">Reads
              <select className={INPUT} value={source} onChange={(event) => setSource(event.target.value)}>
                <option value="">Every source</option>
                {[...new Set(jobs.flatMap(({ sources }) => sources))].sort().map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
          </search>
          <p aria-live="polite" className="mt-3 text-sm text-muted-foreground">{shown.length === 0 ? 'No job fits.' : `${shown.length} ${shown.length === 1 ? 'job' : 'jobs'}`}</p>
          {shown.length === 0 && isFiltered && <button type="button" className={`${BUTTON} mt-2`} onClick={() => { setSearch(''); setRole(''); setSource(''); }}>Show all jobs</button>}
          {specialists.length > 0 && <Jobs title="Overdeck specialists" hint="They work with the issues, pull requests and releases of Overdeck itself." jobs={specialists} />}
          {starters.length > 0 && <Jobs title="Starter jobs" jobs={starters} />}
        </>
      )}
    </LibraryPage>
  );
}

function Jobs({ title, hint, jobs }: { title: string; hint?: string; jobs: readonly ManagedBotJobEntry[] }) {
  return (
    <LibrarySection title={title} hint={hint}>
      <ul aria-label={title} className={ROWS}>
        {jobs.map((job) => (
          <li key={job.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground"><BotAvatar avatar={job.avatar} /></span>
            <div className="min-w-0 flex-1 basis-64 break-words">
              <h3 className="font-medium text-foreground">{job.title}</h3>
              <p className="text-foreground">{job.purpose}</p>
              <p className="text-xs text-muted-foreground">{[MANAGED_BOT_JOB_ROLES[job.role], `Reads ${job.sources.join(', ')}`, ...(job.inSteps ? ['Can run in steps'] : [])].join(' · ')}</p>
            </div>
            <button type="button" className={BUTTON} aria-label={`Look at it: ${job.title}`} onClick={() => goToBots({ view: 'library', job: job.id })}>Look at it</button>
          </li>
        ))}
      </ul>
    </LibrarySection>
  );
}
