import { afterEach, describe, expect, it, vi } from 'vitest';

const projects = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('../../../../lib/projects.js', async (original) => ({ ...await original<object>(), listProjectsSync: projects.list }));

import { TicketReadProgress } from '../tickets-being-read.js';

afterEach(() => { vi.restoreAllMocks(); });

describe('TicketReadProgress (PAN-7690)', () => {
  it('goes on telling how much is read when projects.yaml cannot be read', () => {
    projects.list.mockImplementation(() => { throw new Error('bad YAML'); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const told = vi.fn();
    const progress = new TicketReadProgress(() => [{ repository: 'acme/shop', prefix: 'SHOP', read: 300, total: 450 }]);
    progress.onChange(told);
    progress.tell();
    expect(told).toHaveBeenCalledWith([{ repository: 'acme/shop', prefix: 'SHOP', read: 300, total: 450, projectKeys: [] }]);
  });
});
