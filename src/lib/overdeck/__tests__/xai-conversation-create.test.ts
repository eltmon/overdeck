/**
 * PAN-8570: a conversation with a model of the xAI API that names no harness starts on pi, with a project and
 * without one. The resolver and the policy are real; only the start of the runtime is faked.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));
vi.mock('../../../dashboard/server/event-store.js', () => ({ getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })) }));

const HOME = process.env.OVERDECK_HOME!;
const PROJECT = join(homedir(), 'pan-8570', 'demo'); // the test home, so the cwd check passes

const { createOverdeckDatabase } = await import('../../../../scripts/create-overdeck-db.js');
const { getConversationByName } = await import('../conversations.js');
const { handleConversationCreate } = await import('../conversation-runtime.js');

beforeAll(() => {
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(join(HOME, 'projects.yaml'), ['projects:', '  demo:', '    name: Demo', `    path: ${PROJECT}`, ''].join('\n'));
  createOverdeckDatabase({ dbPath: join(HOME, 'overdeck.db') });
});

describe('a conversation with a model of the xAI API starts on pi (PAN-8570)', () => {
  it.each([['in a project', 'demo'], ['without a project', undefined]])('%s', async (_name, projectKey) => {
    const startRuntime = vi.fn(async () => undefined);
    const response = await handleConversationCreate(
      { model: 'grok-4.7', message: 'hello', ...(projectKey ? { projectKey } : {}) },
      { generateAiTitle: async () => undefined, startRuntime },
    );

    expect(response.status).toBe(201);
    expect(startRuntime).toHaveBeenCalledWith(expect.objectContaining({ harness: 'pi', model: 'grok-4.7' }));
    const name = (startRuntime.mock.calls[0] as unknown as [{ conv: { name: string } }])[0].conv.name;
    expect(getConversationByName(name)).toMatchObject({ harness: 'pi', model: 'grok-4.7', projectKey: projectKey ?? null });
  });
});
