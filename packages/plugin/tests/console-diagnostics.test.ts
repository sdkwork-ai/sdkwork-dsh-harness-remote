import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createConsoleDiagnostics,
  HOST_LOG_POLL_INTERVAL_MS,
  installWebSocketDiagnostics,
} from '../src/client/console-diagnostics.js'
import type { ClientLogger } from '../src/client/logger.js'
import type { RemoteStatus } from '../src/client/types.js'

interface RecordedLine {
  level: string
  event: string
  fields?: Record<string, unknown>
}

function recordingLogger(): { log: ClientLogger; lines: RecordedLine[] } {
  const lines: RecordedLine[] = []
  const push = (level: string) => (event: string, fields?: Record<string, unknown>) => {
    lines.push({ level, event, fields })
  }
  return {
    log: {
      debug: push('debug'),
      info: push('info'),
      warn: push('warn'),
      error: push('error'),
      enabled: () => true,
    },
    lines,
  }
}

function events(lines: RecordedLine[], event: string): RecordedLine[] {
  return lines.filter(line => line.event === event)
}

function hostRow(level: string, text: string, timestamp = '2026-12-11T05:31:00.000Z'): Record<string, unknown> {
  return { seq: 1, timestamp, level, line: `${timestamp} [${level.toUpperCase()}] ${text}` }
}

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeSocket[] = []
  readonly url: string
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  constructor(url: string) {
    this.url = url
    FakeSocket.instances.push(this)
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }
  emit(type: string, event?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event ?? {})
  }
}

function fakePage(): { page: Record<string, unknown>; addEventListener: ReturnType<typeof vi.fn> } {
  const addEventListener = vi.fn()
  return { page: { WebSocket: FakeSocket, addEventListener, removeEventListener: vi.fn() }, addEventListener }
}

function remoteStatus(overrides: Partial<RemoteStatus> = {}): RemoteStatus {
  return { mode: 'local', available: true, hostAuthorizationAvailable: true, ...overrides }
}

afterEach(() => {
  vi.useRealTimers()
  FakeSocket.instances = []
})

describe('page console diagnostics', () => {
  it('logs one status line per connection-state change and warns on a host error', () => {
    const { log, lines } = recordingLogger()
    const diagnostics = createConsoleDiagnostics({ log, page: {} })
    diagnostics.observeStatus(remoteStatus({ connected: true, transport: 'Relay', host: { configured: true, online: true, reconnecting: false, authorized: true, accountRequired: false } }))
    diagnostics.observeStatus(remoteStatus({ connected: true, transport: 'Relay', host: { configured: true, online: true, reconnecting: false, authorized: true, accountRequired: false } }))
    diagnostics.observeStatus(remoteStatus({ connected: false, transport: 'Disconnected', host: { configured: true, online: false, reconnecting: true, error: 'AUTH_INVALID', authorized: false, accountRequired: true } }))

    expect(events(lines, 'remote status observed')).toHaveLength(1)
    expect(events(lines, 'remote status changed')).toHaveLength(1)
    const changed = events(lines, 'remote status changed')[0]!
    expect(changed.level).toBe('warn')
    expect(changed.fields).toMatchObject({ connected: false, hostReconnecting: true, hostError: 'AUTH_INVALID' })
  })

  it('mirrors the Host log tail once, with recent context first and dedupe after', async () => {
    vi.useFakeTimers()
    const { log, lines } = recordingLogger()
    const snapshots: unknown[] = [
      { entries: [hostRow('info', 'server control connecting'), hostRow('warn', 'server control connection failed')], totalBuffered: 2, logLevel: 'debug' },
      { entries: [hostRow('info', 'server control connecting'), hostRow('warn', 'server control connection failed'), hostRow('error', 'server control rejected')], totalBuffered: 3, logLevel: 'debug' },
      { entries: [hostRow('info', 'server control connecting'), hostRow('warn', 'server control connection failed'), hostRow('error', 'server control rejected')], totalBuffered: 3, logLevel: 'debug' },
    ]
    let reads = 0
    const diagnostics = createConsoleDiagnostics({
      log,
      page: {},
      readHostLogs: async () => snapshots[Math.min(reads++, snapshots.length - 1)],
    })
    const dispose = diagnostics.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(events(lines, 'following Host diagnostics in the page console')).toHaveLength(1)
    expect(events(lines, 'following Host diagnostics in the page console')[0]!.fields).toMatchObject({ buffered: 2, logLevel: 'debug' })
    expect(events(lines, 'host log')).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(HOST_LOG_POLL_INTERVAL_MS)
    expect(events(lines, 'host log')).toHaveLength(3)
    const newest = events(lines, 'host log')[2]!
    expect(newest.level).toBe('error')
    expect(newest.fields).toMatchObject({ level: 'ERROR' })

    await vi.advanceTimersByTimeAsync(HOST_LOG_POLL_INTERVAL_MS)
    expect(events(lines, 'host log')).toHaveLength(3)
    dispose()
  })

  it('degrades quietly when the Host log endpoint is unavailable, then warns periodically', async () => {
    vi.useFakeTimers()
    const { log, lines } = recordingLogger()
    let now = 0
    const diagnostics = createConsoleDiagnostics({
      log,
      page: {},
      now: () => now,
      readHostLogs: async () => { throw Object.assign(new Error('no route'), { code: 'METHOD_NOT_ALLOWED' }) },
    })
    const dispose = diagnostics.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(events(lines, 'Host diagnostics read failed; retrying')).toHaveLength(1)
    expect(events(lines, 'Host diagnostics unavailable in the page console; retrying')).toHaveLength(0)

    // Advance past the backoff steps until the fifth failure reports a warning.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      now += 30_000
      await vi.advanceTimersByTimeAsync(HOST_LOG_POLL_INTERVAL_MS)
    }
    expect(events(lines, 'Host diagnostics unavailable in the page console; retrying')[0]!.fields).toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    dispose()
  })

  it('logs the page WebSocket lifecycle without leaking the query string and restores the constructor', () => {
    const { log, lines } = recordingLogger()
    const { page } = fakePage()
    const dispose = installWebSocketDiagnostics(log, page)

    expect(typeof page.WebSocket).toBe('function')
    expect((page.WebSocket as unknown as { OPEN: number }).OPEN).toBe(1)
    const Socket = page.WebSocket as unknown as new (url: string) => FakeSocket
    const socket = new Socket('ws://127.0.0.1:19387/api/stream?resumeFrom=42&ticket=secret')
    expect(socket).toBeInstanceOf(FakeSocket)

    socket.emit('open')
    socket.emit('close', { code: 1006, reason: 'abnormal\nclosure' })

    const connecting = events(lines, 'websocket connecting')[0]!
    expect(connecting.level).toBe('debug')
    expect(connecting.fields).toMatchObject({ origin: 'ws://127.0.0.1:19387', route: '/api/stream', attempt: 1 })
    expect(JSON.stringify(lines)).not.toContain('secret')
    expect(JSON.stringify(lines)).not.toContain('resumeFrom')

    expect(events(lines, 'websocket open')).toHaveLength(1)
    const closed = events(lines, 'websocket closed')[0]!
    expect(closed.level).toBe('warn')
    expect(closed.fields).toMatchObject({ code: 1006, reason: 'abnormal closure', wasOpen: true })
    expect(events(lines, 'websocket error')).toHaveLength(0)

    dispose?.()
    expect(page.WebSocket).toBe(FakeSocket)
  })

  it('does not double-instrument a page WebSocket or a repeated activation', () => {
    const { log, lines } = recordingLogger()
    const { page } = fakePage()
    const first = installWebSocketDiagnostics(log, page)
    expect(first).toBeTypeOf('function')
    expect(installWebSocketDiagnostics(log, page)).toBeUndefined()

    const Socket = page.WebSocket as unknown as new (url: string) => FakeSocket
    const socket = new Socket('ws://127.0.0.1:19387/api/stream')
    socket.emit('open')
    expect(events(lines, 'websocket open')).toHaveLength(1)
    expect(events(lines, 'websocket connecting')).toHaveLength(1)
    first?.()
  })

  it('skips WebSocket instrumentation when the page has no constructor', () => {
    const { log, lines } = recordingLogger()
    expect(installWebSocketDiagnostics(log, {})).toBeUndefined()
    expect(events(lines, 'page WebSocket unavailable; connection lifecycle logging skipped')).toHaveLength(1)
  })
})
