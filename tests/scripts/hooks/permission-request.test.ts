import { expect, it } from 'vitest'

import { permissionRequest } from '../../../sync-sources/hooks/events/permission-request.js'
import { hookBench } from '../support/hook-server.js'

it('sends the raw payload with or without an agent id, and prints nothing: an output would be a decision', async () => {
  const bench = await hookBench()
  try {
    bench.responses['/api/hooks/permission-event'] = { body: { ok: true, note: 'a note' } }
    const payload = { session_id: 's1', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } }
    expect(await permissionRequest(await bench.context('PermissionRequest', payload))).toBeUndefined()
    expect(await permissionRequest(await bench.context('PermissionRequest', payload, { OVERDECK_AGENT_ID: 'agent-pan-1' }))).toBeUndefined()
    expect(bench.requests).toMatchObject([{ path: '/api/hooks/permission-event', body: payload }, { path: '/api/hooks/permission-event', body: payload }])
  } finally {
    await bench.end()
  }
})
