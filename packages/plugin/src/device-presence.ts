/**
 * Presence socket for a device registered on the SDKWork app-api authority.
 *
 * The app-api device directory derives `online` from the realtime client
 * instance store (`GET /app/v3/api/ai/devices`), not from the DSH Control
 * WebSocket. A Host registered through `iam_session` must therefore keep the
 * device-authenticated realtime socket (`/app/v3/api/ai/devices/realtime/ws`)
 * alive; otherwise every client sees it as offline and refuses to connect.
 *
 * Memory only: the device access token is read from the existing credential
 * store and sent only inside the authenticated `auth.init` frame.
 */
import { uuidV7 } from './ids.js'
import type { SafeLogger } from './logging.js'
import { createNodeWebSocket } from './node-websocket.js'

export const DEVICE_REALTIME_WS_PATH = '/app/v3/api/ai/devices/realtime/ws'
const MIN_HEARTBEAT_MS = 5_000
const DEFAULT_HEARTBEAT_MS = 15_000
const MAX_HEARTBEAT_MS = 60_000
const HANDSHAKE_TIMEOUT_MS = 15_000
const DEFAULT_RECONNECT_MIN_MS = 1_000
const DEFAULT_RECONNECT_MAX_MS = 30_000
const AUTH_RETRY_CODES = new Set(['AUTH_INVALID', 'TOKEN_EXPIRED', 'DEVICE_REVOKED', 'PEER_IDENTITY_MISMATCH'])
const TERMINAL_AUTH_CODES = new Set([
  'ACCOUNT_AUTH_REQUIRED',
  'AUTH_INVALID',
  'CONNECTION_REPLACED',
  'DEVICE_OWNERSHIP_REQUIRED',
  'DEVICE_REVOKED',
  'IAM_SESSION_REQUIRED',
  'PEER_IDENTITY_MISMATCH',
  'TOKEN_EXPIRED',
])

export interface PresenceSocketLike {
  readonly readyState: number
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: { code: number; reason: string }) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface DevicePresenceOptions {
  serverUrl: string
  role: 'host' | 'client'
  deviceId: () => string | undefined
  accessToken: (forceRefresh: boolean) => Promise<string>
  enabled: () => boolean
  createWebSocket?: (url: string) => PresenceSocketLike
  logger?: SafeLogger
  reconnectMinMs?: number
  reconnectMaxMs?: number
}

export function deviceRealtimeUrl(serverUrl: string): string {
  const url = new URL(serverUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname.replace(/\/$/, '')}${DEVICE_REALTIME_WS_PATH}`
  return url.toString()
}

function safeCloseSocket(socket: PresenceSocketLike | undefined, code = 1000): void {
  if (socket === undefined) return
  try {
    if (socket.readyState === 0 || socket.readyState === 1) socket.close(code)
  } catch {
    // Closing a socket that is already gone is not an error.
  }
}

/**
 * Maintains one device-authenticated realtime socket with heartbeat pings.
 * The caller owns the credential source and the start/stop lifecycle.
 */
export class DevicePresenceConnection {
  private readonly createWebSocket: (url: string) => PresenceSocketLike
  private readonly reconnectMinMs: number
  private readonly reconnectMaxMs: number
  private readonly instanceId = uuidV7()
  private stopped = true
  private socket?: PresenceSocketLike
  private generation = 0
  private heartbeat?: ReturnType<typeof setInterval>
  private handshakeTimer?: ReturnType<typeof setTimeout>
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private retryAttempt = 0
  private authRetry = false
  private refreshRequired = false
  private pendingAuthRetry = false
  private connecting = false
  private authenticated = false

  constructor(private readonly options: DevicePresenceOptions) {
    this.createWebSocket = options.createWebSocket ?? (url => createNodeWebSocket(url) as unknown as PresenceSocketLike)
    this.reconnectMinMs = options.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS)
  }

  /** Start or reconcile with the current credential authority. */
  apply(): void {
    if (!this.options.enabled()) {
      this.stop()
      return
    }
    if (!this.stopped) return
    this.stopped = false
    this.retryAttempt = 0
    this.authRetry = false
    this.refreshRequired = false
    this.pendingAuthRetry = false
    void this.connect(false)
  }

  /** Drop the current socket and immediately reconnect with the current identity. */
  restart(): void {
    this.stop()
    this.apply()
  }

  stop(): void {
    this.stopped = true
    this.generation += 1
    this.connecting = false
    this.authenticated = false
    this.pendingAuthRetry = false
    this.refreshRequired = false
    this.clearTimers()
    const socket = this.socket
    this.socket = undefined
    safeCloseSocket(socket)
  }

  private clearTimers(): void {
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
    if (this.handshakeTimer !== undefined) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = undefined
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  private async connect(forceRefresh: boolean): Promise<void> {
    if (this.stopped || this.connecting) return
    if (!this.options.enabled()) {
      this.stop()
      return
    }
    const deviceId = this.options.deviceId()
    if (deviceId === undefined || deviceId.length === 0) return
    this.connecting = true
    let accessToken: string
    const shouldRefresh = forceRefresh || this.refreshRequired
    try {
      accessToken = await this.options.accessToken(shouldRefresh)
      this.refreshRequired = false
    } catch (error) {
      this.connecting = false
      if (this.stopped) return
      this.options.logger?.debug('device presence authentication unavailable', {
        code: error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'UNKNOWN',
      })
      if (isDefinitiveAuthRejection(error)) {
        this.stop()
        return
      }
      this.refreshRequired = shouldRefresh
      this.scheduleReconnect()
      return
    }
    this.connecting = false
    if (this.stopped) return
    if (!this.options.enabled()) {
      this.stop()
      return
    }
    if (this.options.deviceId() !== deviceId) {
      this.scheduleReconnect()
      return
    }
    const generation = ++this.generation
    let socket: PresenceSocketLike
    try {
      socket = this.createWebSocket(deviceRealtimeUrl(this.options.serverUrl))
    } catch {
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    this.handshakeTimer = setTimeout(() => {
      if (this.generation !== generation || this.socket !== socket) return
      safeCloseSocket(socket, 1000)
    }, HANDSHAKE_TIMEOUT_MS)
    socket.onopen = () => {
      if (this.generation !== generation || this.socket !== socket || this.stopped) return
      try {
        socket.send(JSON.stringify({
          v: 1,
          type: 'auth.init',
          deviceId,
          accessToken,
          protocolVersion: 1,
          instanceId: this.instanceId,
          surface: this.options.role,
        }))
      } catch {
        safeCloseSocket(socket, 1000)
      }
    }
    socket.onmessage = event => {
      if (this.generation !== generation || this.socket !== socket) return
      const frame = parseFrame(event.data)
      if (frame === undefined) return
      if (frame.type === 'auth.ok') {
        this.authenticated = true
        this.authRetry = false
        this.refreshRequired = false
        this.pendingAuthRetry = false
        this.retryAttempt = 0
        this.startHeartbeat(socket, generation, frame.payload.heartbeatIntervalMs)
      } else if (frame.type === 'error') {
        if (typeof frame.payload.code === 'string' && AUTH_RETRY_CODES.has(frame.payload.code)) {
          this.pendingAuthRetry = true
        }
      }
    }
    socket.onerror = () => {
      // The close handler owns reconnection.
    }
    socket.onclose = () => {
      if (this.generation !== generation || this.socket !== socket) return
      this.socket = undefined
      this.authenticated = false
      if (this.heartbeat !== undefined) {
        clearInterval(this.heartbeat)
        this.heartbeat = undefined
      }
      if (this.handshakeTimer !== undefined) {
        clearTimeout(this.handshakeTimer)
        this.handshakeTimer = undefined
      }
      if (this.stopped) return
      const authRejected = this.pendingAuthRetry
      this.pendingAuthRetry = false
      if (!authRejected) {
        this.scheduleReconnect()
      } else if (this.authRetry) {
        this.stop()
      } else {
        this.authRetry = true
        this.refreshRequired = true
        void this.connect(true)
      }
    }
  }

  private startHeartbeat(socket: PresenceSocketLike, generation: number, intervalMs: unknown): void {
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
    if (this.handshakeTimer !== undefined) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = undefined
    }
    const interval = typeof intervalMs === 'number' && Number.isFinite(intervalMs)
      ? Math.min(MAX_HEARTBEAT_MS, Math.max(MIN_HEARTBEAT_MS, Math.floor(intervalMs)))
      : DEFAULT_HEARTBEAT_MS
    const ping = (): void => {
      if (this.generation !== generation || this.socket !== socket || this.stopped || !this.authenticated) return
      if (socket.readyState !== 1) return
      try {
        socket.send(JSON.stringify({ v: 1, type: 'ping' }))
      } catch {
        // The close handler reconnects.
      }
    }
    ping()
    this.heartbeat = setInterval(ping, interval)
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined) return
    const exponent = Math.min(this.retryAttempt, 5)
    const delay = Math.min(this.reconnectMaxMs, this.reconnectMinMs * 2 ** exponent)
    this.retryAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.connect(false)
    }, delay)
  }
}

function isDefinitiveAuthRejection(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error) || typeof error.code !== 'string') return false
  if (!TERMINAL_AUTH_CODES.has(error.code)) return false
  return !('retryable' in error) || error.retryable !== true
}

function parseFrame(data: unknown): { type: string; payload: Record<string, unknown> } | undefined {
  if (typeof data !== 'string') return undefined
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.type !== 'string') return undefined
  const payload = typeof record.payload === 'object' && record.payload !== null && !Array.isArray(record.payload)
    ? record.payload as Record<string, unknown>
    : record
  return { type: record.type, payload }
}
