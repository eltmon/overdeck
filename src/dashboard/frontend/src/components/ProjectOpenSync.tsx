/**
 * ProjectOpenSync (PAN-7679): tells the server which projects this page names
 * while it is visible, and which of them a person uses (`lib/openProjects.ts`).
 * Mounted once per page, beside the app. Renders nothing.
 *
 * Plain HTTP on purpose. A `pan.*` stream would count as a page opening, which
 * wakes the GitHub reader, and an older server ends every stream of a newer
 * phone app that calls a method it does not know.
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';

import { fetchWithTimeout } from '../lib/apiFetch';
import { useIssueHomes } from '../lib/issueHomes';
import { createOpenReporter, openProjectKeys, useOpenClaims, type OpenBody, type OpenReporter } from '../lib/openProjects';
import { applyProjectPersonal, isPersonalRefusal, readProjectPersonalBody } from '../lib/projectPersonal';
import { fetchRegisteredProjects } from '../lib/registeredProjects';
import { isTabVisible } from '../lib/tabVisible';
import type { RegisteredProjectLite } from './CommandDeck/projectsData';

function createPageReporter(queryClient: QueryClient): OpenReporter {
  const send = async (body: OpenBody) => {
    try {
      const answer = await readProjectPersonalBody(await fetchWithTimeout('/api/registered-projects/personal/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        // The last note of a page that closes must outlive it.
        keepalive: body.projects.length === 0,
      }));
      applyProjectPersonal(queryClient, answer);
    } catch (error) {
      // This page may not report, or the server is older: asking again changes nothing. Any other failure waits for the next renewal.
      if (isPersonalRefusal(error)) reporter.stop();
    }
  };
  const reporter = createOpenReporter({ send: (body) => void send(body), now: Date.now });
  return reporter;
}

export function ProjectOpenSync() {
  const queryClient = useQueryClient();
  const [reporter] = useState(() => createPageReporter(queryClient));
  const claims = useOpenClaims((state) => state.claims);
  const { data: projects } = useQuery<RegisteredProjectLite[]>({
    queryKey: ['registered-projects'],
    queryFn: fetchRegisteredProjects,
    staleTime: 60_000,
    refetchInterval: false,
    enabled: claims.length > 0,
  });
  const homes = useIssueHomes(claims.length > 0 ? projects : undefined);
  const names = openProjectKeys(claims, projects ?? [], homes).join('\n');

  useEffect(() => {
    const keys = names ? names.split('\n') : [];
    const update = () => reporter.update(keys, isTabVisible());
    const onPageHide = () => reporter.update([], false);
    update();
    document.addEventListener('visibilitychange', update);
    window.addEventListener('pageshow', update);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('pageshow', update);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [names, reporter]);

  useEffect(() => {
    const onInput = () => reporter.input();
    const options = { capture: true, passive: true };
    window.addEventListener('pointerdown', onInput, options);
    window.addEventListener('keydown', onInput, options);
    window.addEventListener('wheel', onInput, options);
    return () => {
      window.removeEventListener('pointerdown', onInput, options);
      window.removeEventListener('keydown', onInput, options);
      window.removeEventListener('wheel', onInput, options);
      reporter.update([], false);
    };
  }, [reporter]);

  return null;
}
