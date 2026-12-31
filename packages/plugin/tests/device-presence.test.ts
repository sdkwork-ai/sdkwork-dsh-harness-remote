import { afterEach, describe, expect, it, vi } from 'vitest'
import { DevicePresenceConnection, deviceRealtimeUrl, type PresenceSocketLike } from '../src/device-presence.js'

class FakePresenceSocket implements PresenceSocketLike {
  readyState = 0
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  readonly sent: string[] = []
  closedWith?: number

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number): void {
    this.closedWith = code ?? 1000
    this.readyState = 3
  }

  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }

  message(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) })
  }

  drop(): void {
    this.readyState = 3
    this.onclose?.({ code: 1006, reason: '' })
  }
}

afterEach(() => {
  vi.useRealTimers()
})

function createPresence(overrides: Partial<ConstructorParameters<typeof DevicePresenceConnection>[0]> = {}) {
  const sockets: FakePresenceSocket[] = []
  const tokens: Array<Promise<string>> = []
  const options = {
    serverUrl: 'https://api.example.com',
    role: 'host' as const,
    deviceId: () => 'host-device-1',
    accessToken: vi.fn((forceRefresh: boolean) => {
      const pending = Promise.resolve(forceRefresh ? 'refreshed-token' : 'device-token')
      tokens.push(pending)
      return pending
    }),
    enabled: () => true,
    createWebSocket: (url: string) => {
      const socket = new FakePresenceSocket(url)
      sockets.push(socket)
      return socket
    },
    reconnectMinMs: 1_000,
    reconnectMaxMs: 10_000,
    ...overrides,
  }
  const presence = new DevicePresenceConnection(options)
  return { presence, sockets, options }
}

describe('device realtime presence', () => {
  it('authenticates the host device socket and keeps it alive with application pings', async () => {
    vi.useFakeTimers()
    const { presence, sockets } = createPresence()
    presence.apply()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.url).toBe(deviceRealtimeUrl('https://api.example.com'))
    expect(sockets[0]!.url).toBe('wss://api.example.com/app/v3/api/ai/devices/realtime/ws')

    sockets[0]!.open()
    expect(JSON.parse(sockets[0]!.sent[0]!)).toMatchObject({
      v: 1,
      type: 'auth.init',
      deviceId: 'host-device-1',
      accessToken: 'device-token',
      protocolVersion: 1,
      surface: 'host',
    })
    expect(JSON.parse(sockets[0]!.sent[0]!).instanceId).toMatch(/^[0-9a-f-]{36}$/u)

    sockets[0]!.message({ v: 1, seq: 0, type: 'auth.ok', heartbeatIntervalMs: 5_000 })
    expect(JSON.parse(sockets[0]!.sent[1]!)).toEqual({ v: 1, type: 'ping' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(JSON.parse(sockets[0]!.sent[2]!)).toEqual({ v: 1, type: 'ping' })

    presence.stop()
    expect(sockets[0]!.closedWith).toBe(1000)
  })

  it('does not connect when the Host has no IAM authority', async () => {
    const { presence, sockets } = createPresence({ enabled: () => false })
    presence.apply()
    await Promise.resolve()
    expect(sockets).toHaveLength(0)
  })

  it('refreshes the device token once after an authentication rejection', async () => {
    const { presence, sockets, options } = createPresence()
    presence.apply()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(1)
    sockets[0]!.open()
    sockets[0]!.message({ type: 'error', code: 'AUTH_INVALID', message: 'expired', retryable: false })
    sockets[0]!.drop()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(2)
    expect(options.accessToken).toHaveBeenCalledTimes(2)
    expect(options.accessToken).toHaveBeenLastCalledWith(true)
    sockets[1]!.open()
    expect(JSON.parse(sockets[1]!.sent[0]!)).toMatchObject({ accessToken: 'refreshed-token' })
    presence.stop()
  })

  it('stops automatic reconnects when the forced refresh is definitively rejected', async () => {
    vi.useFakeTimers()
    const rejected = Object.assign(new Error('refresh rejected'), { code: 'AUTH_INVALID', retryable: false })
    const accessToken = vi.fn()
      .mockResolvedValueOnce('device-token')
      .mockRejectedValueOnce(rejected)
    const { presence, sockets } = createPresence({ accessToken })
    presence.apply()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(1)

    sockets[0]!.open()
    sockets[0]!.message({ type: 'error', code: 'AUTH_INVALID', message: 'expired', retryable: false })
    sockets[0]!.drop()
    await Promise.resolve()
    await Promise.resolve()

    expect(accessToken).toHaveBeenCalledTimes(2)
    expect(accessToken).toHaveBeenLastCalledWith(true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sockets).toHaveLength(1)
    expect(accessToken).toHaveBeenCalledTimes(2)

    accessToken.mockResolvedValueOnce('fresh-iam-device-token')
    presence.restart()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(2)
    expect(accessToken).toHaveBeenLastCalledWith(false)
    sockets[1]!.open()
    expect(JSON.parse(sockets[1]!.sent[0]!)).toMatchObject({ accessToken: 'fresh-iam-device-token' })
    presence.stop()
  })

  it('does not reconnect when the initial credential lookup is definitively rejected', async () => {
    vi.useFakeTimers()
    const rejected = Object.assign(new Error('credentials rejected'), { code: 'AUTH_INVALID', retryable: false })
    const accessToken = vi.fn()
      .mockRejectedValueOnce(rejected)
      .mockResolvedValueOnce('fresh-iam-device-token')
    const { presence, sockets } = createPresence({ accessToken })
    presence.apply()
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sockets).toHaveLength(0)
    expect(accessToken).toHaveBeenCalledTimes(1)
    expect(accessToken).toHaveBeenLastCalledWith(false)

    presence.restart()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(1)
    sockets[0]!.open()
    expect(JSON.parse(sockets[0]!.sent[0]!)).toMatchObject({ accessToken: 'fresh-iam-device-token' })
    presence.stop()
  })

  it('stops after the refreshed socket is rejected again', async () => {
    vi.useFakeTimers()
    const accessToken = vi.fn()
      .mockResolvedValueOnce('device-token')
      .mockResolvedValueOnce('refreshed-token')
    const { presence, sockets } = createPresence({ accessToken })
    presence.apply()
    await Promise.resolve()
    await Promise.resolve()
    sockets[0]!.open()
    sockets[0]!.message({ type: 'error', code: 'AUTH_INVALID', message: 'expired', retryable: false })
    sockets[0]!.drop()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(2)

    sockets[1]!.open()
    expect(JSON.parse(sockets[1]!.sent[0]!)).toMatchObject({ accessToken: 'refreshed-token' })
    sockets[1]!.message({ type: 'error', code: 'AUTH_INVALID', message: 'still rejected', retryable: false })
    sockets[1]!.drop()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sockets).toHaveLength(2)
    expect(accessToken).toHaveBeenCalledTimes(2)
    presence.stop()
  })

  it('keeps refreshing, rather than replaying the rejected token, across transient renewal failures', async () => {
    vi.useFakeTimers()
    const transient = Object.assign(new Error('temporarily offline'), { code: 'CONNECTION_FAILED', retryable: true })
    const accessToken = vi.fn()
      .mockResolvedValueOnce('device-token')
      .mockRejectedValueOnce(transient)
      .mockResolvedValueOnce('refreshed-token')
    const { presence, sockets } = createPresence({ accessToken })
    presence.apply()
    await Promise.resolve()
    await Promise.resolve()
    sockets[0]!.open()
    sockets[0]!.message({ type: 'error', code: 'AUTH_INVALID', message: 'expired', retryable: false })
    sockets[0]!.drop()
    await Promise.resolve()
    await Promise.resolve()
    expect(sockets).toHaveLength(1)
    expect(accessToken).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1_000)
    await Promise.resolve()
    await Promise.resolve()
    expect(accessToken).toHaveBeenCalledTimes(3)
    expect(accessToken).toHaveBeenLastCalledWith(true)
    expect(sockets).toHaveLength(2)
    sockets[1]!.open()
    expect(JSON.parse(sockets[1]!.sent[0]!)).toMatchObject({ accessToken: 'refreshed-token' })
    presence.stop()
  })
})
