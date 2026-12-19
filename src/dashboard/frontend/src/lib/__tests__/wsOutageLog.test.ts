import { describe, expect, it, vi } from 'vitest'
import { WsOutageLog } from '../wsOutageLog'

function makeClock(start = 0) {
  let current = start
  return {
    now: () => current,
    advanceTo: (t: number) => {
      current = t
    },
  }
}

function makeSink() {
  return { warn: vi.fn(), info: vi.fn() }
}

describe('WsOutageLog (PAN-6720)', () => {
  it('logs the first failure once and counts 55 repeats', () => {
    const sink = makeSink()
    const log = new WsOutageLog(() => 0, sink)
    for (let i = 0; i < 56; i++) log.recordFailure('boom')
    expect(sink.warn).toHaveBeenCalledTimes(1)
    expect(sink.info).not.toHaveBeenCalled()
  })

  it('logs one reconnected line with the elapsed seconds after a 30 s outage', () => {
    const clock = makeClock(0)
    const sink = makeSink()
    const log = new WsOutageLog(clock.now, sink)
    log.recordFailure('boom')
    clock.advanceTo(30_000)
    log.recordRecovered()
    expect(sink.info).toHaveBeenCalledTimes(1)
    expect(sink.info.mock.calls[0]![0]).toMatch(/^\[WsTransport\] reconnected after 30\.0 s \(0 repeated/)
  })

  it('recordConnected closes an open outage without a silent-reconnect line', () => {
    const sink = makeSink()
    const log = new WsOutageLog(() => 0, sink)
    log.recordFailure('boom')
    log.recordConnected(3)
    expect(sink.info).toHaveBeenCalledTimes(1)
    expect(sink.warn).toHaveBeenCalledTimes(1)
  })

  it('recordConnected with no outage logs one silent re-issue line naming the count', () => {
    const sink = makeSink()
    const log = new WsOutageLog(() => 0, sink)
    log.recordConnected(5)
    expect(sink.warn).toHaveBeenCalledTimes(1)
    expect(sink.warn.mock.calls[0]![0]).toContain('re-issuing 5 subscription(s)')
    sink.warn.mockClear()
    log.recordConnected(0)
    expect(sink.warn).not.toHaveBeenCalled()
  })

  it('a second outage after recovery logs its own first line', () => {
    const sink = makeSink()
    const log = new WsOutageLog(() => 0, sink)
    log.recordFailure('boom')
    log.recordRecovered()
    log.recordFailure('boom again')
    expect(sink.warn).toHaveBeenCalledTimes(2)
    expect(sink.info).toHaveBeenCalledTimes(1)
  })

  it('recordRecovered with no outage logs nothing', () => {
    const sink = makeSink()
    const log = new WsOutageLog(() => 0, sink)
    log.recordRecovered()
    expect(sink.warn).not.toHaveBeenCalled()
    expect(sink.info).not.toHaveBeenCalled()
  })
})
