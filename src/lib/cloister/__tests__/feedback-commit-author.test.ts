import { describe, expect, it, vi } from 'vitest';

vi.mock('../../projects.js', () => ({ resolveProjectFromIssueSync: () => ({ projectKey: 'overdeck', projectPath: '/repo' }) }));
vi.mock('../../project-repos.js', () => ({ resolveProjectReposForIssue: () => null }));
vi.mock('../../agents/liveness.js', () => ({ isAlive: vi.fn() }));

import { findCommitAuthorConversation, type AuthorConversation, type CommitAuthorDeps } from '../feedback-commit-author.js';

const conversation = (name: string, projectKey: string | null = 'overdeck'): AuthorConversation =>
  ({ name, tmuxSession: `conv-${name}`, harness: null, projectKey });

function deps(options: { trailers: string[]; live: string[]; rows?: AuthorConversation[]; starters?: Record<string, AuthorConversation> }): CommitAuthorDeps {
  const rows = options.rows ?? options.trailers.map((trailer) => conversation(trailer.replace(/^conv-/, '')));
  return {
    readTrailers: async () => options.trailers,
    findConversation: async (trailer) => rows.find((row) => row.tmuxSession === trailer) ?? null,
    findStarter: async (name) => options.starters?.[name] ?? null,
    alive: async (session) => options.live.includes(session),
  };
}

describe('findCommitAuthorConversation (PAN-7222)', () => {
  it('answers the live conversation that made the newest commit', async () => {
    await expect(findCommitAuthorConversation('PAN-7255', deps({ trailers: ['conv-new', 'conv-old'], live: ['conv-new', 'conv-old'] }))).resolves.toBe('conv-new');
  });

  it('goes on to an earlier author when the newest one is gone', async () => {
    await expect(findCommitAuthorConversation('PAN-7255', deps({ trailers: ['conv-new', 'conv-old'], live: ['conv-old'] }))).resolves.toBe('conv-old');
  });

  it('answers the conversation that started the author when every author is gone', async () => {
    const starters = { worker: conversation('lead'), lead: conversation('flywheel') };
    await expect(findCommitAuthorConversation('PAN-7255', deps({ trailers: ['conv-worker'], live: ['conv-flywheel'], starters }))).resolves.toBe('conv-flywheel');
  });

  it.each([['another project', 'other'], ['no project', null]])('never answers a conversation of %s, whatever a commit says', async (_name, key) => {
    await expect(findCommitAuthorConversation('PAN-7255', deps({ trailers: ['conv-x'], live: ['conv-x'], rows: [conversation('x', key)] }))).resolves.toBeNull();
  });

  it('ends when two conversations name each other as starter', async () => {
    const starters = { a: conversation('b'), b: conversation('a') };
    await expect(findCommitAuthorConversation('PAN-7255', deps({ trailers: ['conv-a'], live: [], starters }))).resolves.toBeNull();
  });

  it('answers null when the commits cannot be read', async () => {
    await expect(findCommitAuthorConversation('PAN-7255', { readTrailers: async () => { throw new Error('unknown revision'); } })).resolves.toBeNull();
  });
});
