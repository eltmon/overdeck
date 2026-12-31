/** PAN-8037: the page Loop ended, and its two addresses lead to Home. */
import { useEffect, useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useWorkRoute } from '../lib/work/workRoute';
import { LAST_TAB_STORAGE_KEY, TAB_PATHS, getLastTab, getTabFromPath, normalizeCurrentRoute } from './routes';

const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

/** Reads the address as `main.tsx` and `App` do. */
function Page() {
  const [tab, setTab] = useState(getTabFromPath);
  const { project } = useWorkRoute();
  useEffect(() => {
    const onPopState = () => { normalizeCurrentRoute(); setTab(getTabFromPath()); };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  return <p>{`${tab} of ${project ?? 'all projects'}`}</p>;
}

afterEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('the old addresses of Loop', () => {
  it.each(['/loop?project=overdeck&q=x', '/work/loop?project=overdeck#queue'])('%s opens Home for that project', (path) => {
    window.history.replaceState(null, '', path);
    expect(getTabFromPath()).toBe('home');
    normalizeCurrentRoute();
    expect(address()).toBe('/?project=overdeck');
    render(<Page />);
    expect(screen.getByText('home of overdeck')).toBeInTheDocument();
  });

  it('Back to one of them shows Home, and one more Back goes on', async () => {
    window.history.replaceState(null, '', '/work/list');
    window.history.pushState(null, '', '/work/loop?project=overdeck');
    window.history.pushState(null, '', '/settings');
    render(<Page />);
    act(() => window.history.back());
    expect(await screen.findByText('home of overdeck')).toBeInTheDocument();
    await waitFor(() => expect(address()).toBe('/?project=overdeck'));
    act(() => window.history.back());
    expect(await screen.findByText('pipeline of all projects')).toBeInTheDocument();
  });

  it('no tab is named loop, also not a remembered one', () => {
    expect(Object.keys(TAB_PATHS)).not.toContain('loop');
    localStorage.setItem(LAST_TAB_STORAGE_KEY, 'loop');
    expect(getLastTab()).toBeNull();
  });
});
