import { createServer, type Server, type Socket } from 'node:net'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const opened = vi.hoisted(() => [] as string[])
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const readFileSync = ((path: string, ...rest: [never]) => {
    opened.push(String(path))
    return fs.readFileSync(path, ...rest)
  }) as typeof fs.readFileSync
  return { ...fs, readFileSync }
})

import { parseAnswer, post } from '../../../sync-sources/hooks/lib/http.js'
import { deadUrl, hookBench, type HookBench } from '../support/hook-server.js'

let bench: HookBench

beforeEach(async () => {
  bench = await hookBench()
  opened.length = 0
})

afterEach(async () => {
  vi.useRealTimers()
  await bench.end()
})

const sender = (env: NodeJS.ProcessEnv = {}) => ({ overdeckHome: bench.home, env: { OVERDECK_DASHBOARD_URL: bench.server.url, ...env } })

describe('post', () => {
  it('sends the body and returns status and text of the answer', async () => {
    bench.responses['/api/x'] = { status: 201, body: { note: 'größer' } }
    const body = JSON.stringify({ text: 'ü'.repeat(200_000) })

    expect(await post(sender(), '/api/x', body, 5000)).toEqual({ status: 201, body: '{"note":"größer"}' })
    expect(bench.requests).toEqual([{ path: '/api/x', auth: '', body: JSON.parse(body) }])
  })

  it('returns null when nothing listens, and for an address that is none', async () => {
    expect(await post(sender({ OVERDECK_DASHBOARD_URL: await deadUrl() }), '/', '{}', 5000)).toBeNull()
    expect(await post(sender({ OVERDECK_DASHBOARD_URL: 'not an address' }), '/', '{}', 5000)).toBeNull()
  })

  it('gives up at its limit when no answer comes', async () => {
    const sockets: Socket[] = []
    const silent: Server = createServer((socket) => { sockets.push(socket) })
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const { port } = silent.address() as { port: number }
    vi.useFakeTimers()

    const answer = post(sender({ OVERDECK_DASHBOARD_URL: `http://127.0.0.1:${port}` }), '/', '{}', 500)
    await vi.advanceTimersByTimeAsync(500)

    expect(await answer).toBeNull()
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => silent.close(resolve))
  })
})

describe('the credential of a request', () => {
  it('is the internal token of the home, before the one of the environment', async () => {
    writeFileSync(join(bench.home, 'internal-token'), 'from-file\n')
    await post(sender({ OVERDECK_INTERNAL_TOKEN: 'from-env' }), '/', '{}', 5000)
    expect(bench.requests[0]?.auth).toBe('internal from-file')
  })

  it('is the token of the environment in a home without the file', async () => {
    await post(sender({ OVERDECK_INTERNAL_TOKEN: 'from-env' }), '/', '{}', 5000)
    expect(bench.requests[0]?.auth).toBe('internal from-env')
  })

  it('is only the agent token when OVERDECK_AGENT_TOKEN_FILE is set, and internal-token is never opened', async () => {
    const tokenFile = join(bench.home, 'agent-token')
    writeFileSync(tokenFile, 'odk_agent\n')
    writeFileSync(join(bench.home, 'internal-token'), 'secret')

    await post(sender({ OVERDECK_AGENT_TOKEN_FILE: tokenFile, OVERDECK_INTERNAL_TOKEN: 'secret' }), '/', '{}', 5000)
    await post(sender({ OVERDECK_AGENT_TOKEN_FILE: join(bench.home, 'missing'), OVERDECK_INTERNAL_TOKEN: 'secret' }), '/', '{}', 5000)

    expect(bench.requests.map(({ auth }) => auth)).toEqual(['Bearer odk_agent', 'Bearer'])
    expect(opened).toEqual([tokenFile, join(bench.home, 'missing')])
  })
})

describe('parseAnswer', () => {
  const parse = (text: string) => parseAnswer(Buffer.from(text))

  it('reads a chunked answer, and says when a part is missing', () => {
    const head = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'
    expect(parse(`${head}5\r\n{"a":\r\n3;x=y\r\n"b"\r\n1\r\n}\r\n0\r\n\r\n`)).toEqual({ status: 200, body: '{"a":"b"}', complete: true })
    expect(parse(`${head}5\r\n{"a":\r\n3\r\n"b`)).toMatchObject({ status: 200, complete: false })
  })

  it('cuts the body at its length, counted in bytes', () => {
    expect(parse('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nü')).toEqual({ status: 200, body: 'ü', complete: true })
    expect(parse('HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nabc')).toMatchObject({ complete: false })
  })

  it('waits for the end of the connection without a length', () => {
    expect(parse('HTTP/1.1 500 Oops\r\n\r\nabc')).toEqual({ status: 500, body: 'abc', complete: false })
  })

  it('needs no body for 204, skips 100, and refuses what is no HTTP', () => {
    expect(parse('HTTP/1.1 204 No Content\r\n\r\n')).toEqual({ status: 204, body: '', complete: true })
    expect(parse('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n')).toMatchObject({ status: 204 })
    expect(parse('HTTP/1.1 200 OK\r\nContent-Le')).toBeNull()
    expect(parse('SSH-2.0-OpenSSH\r\n\r\n')).toBeNull()
  })
})
