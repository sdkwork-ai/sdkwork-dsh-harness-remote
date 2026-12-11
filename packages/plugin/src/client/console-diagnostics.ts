/**
 * Page-console diagnostics for `ds-harness-remote`.
 *
 * The plugin renders no UI, so the page console is where an operator diagnoses
 * connectivity. Three sources feed it, all through the shared client logger
 * (`[ds-harness-remote] ...` prefix):
 *
 *  1. the page's own WebSocket lifecycle (the Harness stream and anything else
 *     the page opens) by subclassing the page's `WebSocket` constructor;
 *  2. connection-state transitions pushed over the status event stream;
 *  3. the Host plugin log tail, polled over the loopback control route, so the
 *     Server control socket (`server control ...`) and client-mode gateway
 *     events — which happen inside the Host process — stay visible in the page.
 *
 * Instrumentation never changes behaviour: the WebSocket class is subclassed
 * transparently, every observer is guarded, and the Host tail is read-only.
 * URLs are reduced to origin plus pathname (never a query string that may carry
 * a ticket), and Host levels map onto info/warn/error so connection events are
 * not hidden behind the opt-in debug flag.
 */
import type { ClientLogger } from './logger.js'
import type { RemoteStatus } from './types.js'

/** How often the Host plugin log tail is read while the page is open. */
export const HOST_LOG_POLL_INTERVAL_MS = 2_000
/** Rows requested from the Host log per read; one read also covers small bursts. */
const HOST_LOG_LIMIT = 100
/** Rows mirrored on the first read, so activation shows recent context only. */
const HOST_LOG_FIRST_READ_ROWS = 20
/** Cap per read; a burst must not flood the console. */
const HOST_LOG_MAX_ROWS_PER_READ = 50
/** Dedupe window across reads, and across Host restarts where `seq` restarts too. */
const HOST_LOG_SEEN_LIMIT = 2_000
/** Console line cap; the Host log already caps its own rows. */
const HOST_LOG_LINE_MAX = 2_000
/** Close reasons and error text cap. */
const TEXT_MAX = 160

/** Marks the subclass this module installs, so HMR re-activation stays idempotent. */
const PATCHED = Symbol.for('ds-harness-remote/websocket-diagnostics')

/** Options for {@link createConsoleDiagnostics}. */
export interface ConsoleDiagnosticsOptions {
  log: ClientLogger
  /**
   * Page whose `WebSocket` constructor is instrumented and whose `online` /
   * `offline` events are logged. Pass the Harness page (`window`).
   */
  page?: unknown
  /**
   * Read the Host plugin log tail over the loopback control route. Omit when
   * the carrier has no loopback control (a HostC tunnel page) or when the Host
   * predates the log endpoint.
   */
  readHostLogs?: () => Promise<unknown>
  pollIntervalMs?: number
  firstReadRows?: number
  now?: () => number
}

/** Browser-side console diagnostics installed by the plugin client half. */
export interface ConsoleDiagnostics {
  /** Install the WebSocket observer and start mirroring the Host log. Returns a disposer. */
  start(): () => void
  /** Mirror a pushed status frame; identical connection state logs nothing twice. */
  observeStatus(status: RemoteStatus | undefined): void
}

interface PageLike {
  WebSocket?: unknown
  addEventListener?(type: string, listener: () => void): void
  removeEventListener?(type: string, listener: () => void): void
}

interface WebSocketLike {
  readonly url?: unknown
  addEventListener?(type: string, listener: (event: unknown) => void): void
}

interface HostLogRow {
  level: 'debug' | 'info' | 'warn' | 'error'
  text: string
  fingerprint: string
}

/**
 * Create the diagnostics facade. Nothing is observed until {@link ConsoleDiagnostics.start}
 * runs, and every failure degrades to a single console warning instead of
 * breaking the page.
 */
export function createConsoleDiagnostics(options: ConsoleDiagnosticsOptions): ConsoleDiagnostics {
  const log = options.log
  const page = normalizePage(options.page)
  const pollIntervalMs = Math.max(250, options.pollIntervalMs ?? HOST_LOG_POLL_INTERVAL_MS)
  const firstReadRows = Math.max(0, options.firstReadRows ?? HOST_LOG_FIRST_READ_ROWS)
  const now = options.now ?? (() => Date.now())
  const readHostLogs = options.readHostLogs

  const seen = new Map<string, true>()
  let firstReadPending = true
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let polling = false
  let failureCount = 0
  let nextAttemptAt = 0
  let started = false
  let removeWebSocketObserver: (() => void) | undefined
  let lastStatusSignature: string | undefined

  const remember = (fingerprint: string): void => {
    seen.set(fingerprint, true)
    while (seen.size > HOST_LOG_SEEN_LIMIT) {
      const oldest = seen.keys().next().value
      if (oldest === undefined) break
      seen.delete(oldest)
    }
  }

  const printRow = (row: HostLogRow): void => {
    const fields = { level: row.level.toUpperCase(), line: row.text }
    if (row.level === 'error') log.error('host log', fields)
    else if (row.level === 'warn') log.warn('host log', fields)
    else log.info('host log', fields)
  }

  const applySnapshot = (snapshot: unknown): void => {
    if (typeof snapshot !== 'object' || snapshot === null) return
    const record = snapshot as { entries?: unknown; totalBuffered?: unknown; logLevel?: unknown }
    const rows = readHostLogRows(record.entries)
    if (rows.length === 0 && firstReadPending) {
      firstReadPending = false
      log.info('following Host diagnostics in the page console', { buffered: 0 })
      return
    }
    if (firstReadPending) {
      firstReadPending = false
      const buffered = typeof record.totalBuffered === 'number' ? record.totalBuffered : rows.length
      const logLevel = typeof record.logLevel === 'string' ? sanitizeText(record.logLevel) : undefined
      log.info('following Host diagnostics in the page console', {
        buffered,
        ...(logLevel === undefined ? {} : { logLevel }),
      })
      for (const row of firstReadRows === 0 ? [] : rows.slice(-firstReadRows)) printRow(row)
      for (const row of rows) remember(row.fingerprint)
      return
    }
    let printed = 0
    let dropped = 0
    for (const row of rows) {
      if (seen.has(row.fingerprint)) continue
      remember(row.fingerprint)
      if (printed >= HOST_LOG_MAX_ROWS_PER_READ) {
        dropped += 1
        continue
      }
      printed += 1
      printRow(row)
    }
    if (dropped > 0) log.warn('Host diagnostics dropped from the page console', { dropped })
  }

  const poll = async (): Promise<void> => {
    if (readHostLogs === undefined || polling) return
    if (now() < nextAttemptAt) return
    polling = true
    try {
      const snapshot = await readHostLogs()
      applySnapshot(snapshot)
      failureCount = 0
      nextAttemptAt = 0
    } catch (error) {
      failureCount += 1
      const backoffMs = Math.min(30_000, pollIntervalMs * 2 ** Math.min(failureCount - 1, 4))
      nextAttemptAt = now() + backoffMs
      // The first failure is usually the page connecting before the control
      // route answers, so it stays at debug; a Host that cannot serve the
      // endpoint warns once per five attempts instead of owning the console.
      if (failureCount === 1) {
        log.debug('Host diagnostics read failed; retrying', { code: errorCode(error), retryInMs: backoffMs })
      } else if (failureCount % 5 === 0) {
        log.warn('Host diagnostics unavailable in the page console; retrying', {
          attempts: failureCount,
          retryInMs: backoffMs,
          code: errorCode(error),
        })
      }
    } finally {
      polling = false
    }
  }

  const observeStatus = (status: RemoteStatus | undefined): void => {
    if (status === undefined || typeof status !== 'object') return
    const rtc = status.network?.webRtc
    const hostError = status.host?.error === undefined ? undefined : sanitizeText(status.host.error)
    const startupError = status.startupError?.code === undefined ? undefined : sanitizeText(status.startupError.code)
    const target = status.target?.deviceId === undefined ? undefined : shortId(status.target.deviceId)
    const fields = {
      mode: status.mode,
      connected: status.connected === true,
      available: status.available,
      transport: status.transport,
      controlChannelState: status.network?.controlChannelState,
      phase: status.connectionProgress?.phase,
      rtcMode: rtc?.mode,
      rtcConnectionState: rtc?.connectionState,
      hostOnline: status.host?.online,
      hostReconnecting: status.host?.reconnecting,
      ...(hostError === undefined ? {} : { hostError }),
      ...(startupError === undefined ? {} : { startupError }),
      ...(target === undefined ? {} : { target }),
    }
    const signature = JSON.stringify(fields)
    if (signature === lastStatusSignature) return
    const first = lastStatusSignature === undefined
    lastStatusSignature = signature
    const event = first ? 'remote status observed' : 'remote status changed'
    if (hostError !== undefined || startupError !== undefined) log.warn(event, fields)
    else log.info(event, fields)
  }

  const start = (): (() => void) => {
    if (started) return () => undefined
    started = true
    removeWebSocketObserver = installWebSocketDiagnostics(log, page, now)
    const onOnline = (): void => { log.info('page network online') }
    const onOffline = (): void => { log.warn('page network offline') }
    try {
      page.addEventListener?.('online', onOnline)
      page.addEventListener?.('offline', onOffline)
    } catch {
      // A page without window events still gets the WebSocket observer.
    }
    if (readHostLogs !== undefined) {
      pollTimer = setInterval(() => { void poll() }, pollIntervalMs)
      void poll()
    }
    log.info('page console diagnostics active', {
      pageWebSocket: removeWebSocketObserver !== undefined,
      hostLogMirror: readHostLogs !== undefined,
    })
    return () => {
      if (pollTimer !== undefined) {
        clearInterval(pollTimer)
        pollTimer = undefined
      }
      try {
        page.removeEventListener?.('online', onOnline)
        page.removeEventListener?.('offline', onOffline)
      } catch {
        // Best effort: a stale listener only logs network transitions.
      }
      removeWebSocketObserver?.()
      removeWebSocketObserver = undefined
      started = false
    }
  }

  return { start, observeStatus }
}

/**
 * Subclass the page's `WebSocket` to log open/close/error without changing the
 * instance the page receives. Returns a disposer that restores the original
 * constructor.
 */
export function installWebSocketDiagnostics(
  log: ClientLogger,
  page: unknown,
  now: () => number = () => Date.now(),
): (() => void) | undefined {
  const target = normalizePage(page)
  const Original = target.WebSocket
  if (typeof Original !== 'function') {
    log.debug('page WebSocket unavailable; connection lifecycle logging skipped')
    return undefined
  }
  if ((Original as unknown as Record<symbol, unknown>)[PATCHED] === true) return undefined
  const OriginalConstructor = Original as unknown as new (...args: unknown[]) => WebSocketLike
  const attempts = new Map<string, number>()

  const observe = (socket: WebSocketLike): void => {
    const url = socket.url
    if (typeof url !== 'string') return
    const described = describeWebSocketUrl(url)
    if (described === undefined) return
    const attempt = (attempts.get(described.origin) ?? 0) + 1
    attempts.set(described.origin, attempt)
    const startedAt = now()
    let openedAt: number | undefined
    const listen = (type: string, listener: (event: unknown) => void): void => {
      try {
        socket.addEventListener?.(type, listener)
      } catch {
        // A foreign WebSocket shim without addEventListener keeps working.
      }
    }
    if (attempt === 1) log.debug('websocket connecting', { ...described, attempt })
    else log.info('websocket reconnect attempt', { ...described, attempt })
    listen('open', () => {
      openedAt = now()
      log.info('websocket open', { ...described, attempt, connectMs: openedAt - startedAt })
    })
    listen('error', () => {
      log.warn('websocket error', { ...described, attempt, elapsedMs: now() - startedAt })
    })
    listen('close', event => {
      const detail = typeof event === 'object' && event !== null
        ? event as { code?: unknown; reason?: unknown }
        : {}
      const code = typeof detail.code === 'number' && Number.isInteger(detail.code) ? detail.code : undefined
      const reason = typeof detail.reason === 'string' && detail.reason.length > 0
        ? sanitizeText(detail.reason)
        : undefined
      const fields = {
        ...described,
        attempt,
        wasOpen: openedAt !== undefined,
        ...(code === undefined ? {} : { code }),
        ...(reason === undefined ? {} : { reason }),
        elapsedMs: now() - startedAt,
      }
      // 1000/1001/1005 are normal page navigation and socket shutdown.
      if (code === undefined || code === 1000 || code === 1001 || code === 1005) log.info('websocket closed', fields)
      else log.warn('websocket closed', fields)
    })
  }

  class DiagnosticWebSocket extends OriginalConstructor {
    constructor(...args: unknown[]) {
      super(...args)
      try {
        observe(this)
      } catch {
        // Observing must never break the socket the page just created.
      }
    }
  }
  try {
    Object.defineProperty(DiagnosticWebSocket, 'name', { value: 'WebSocket', configurable: true })
    Object.defineProperty(DiagnosticWebSocket, PATCHED, { value: true })
  } catch {
    // Non-configurable names are cosmetic only.
  }
  try {
    target.WebSocket = DiagnosticWebSocket
  } catch {
    log.warn('page WebSocket is read-only; connection lifecycle logging skipped')
    return undefined
  }
  return () => {
    if (target.WebSocket === DiagnosticWebSocket) target.WebSocket = Original
  }
}

function normalizePage(value: unknown): PageLike {
  if (typeof value === 'object' && value !== null) return value as PageLike
  return {}
}

/** Origin plus pathname only: a query string can carry a one-time ticket. */
function describeWebSocketUrl(raw: string): { origin: string; route: string } | undefined {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return undefined
    const origin = url.origin === 'null' ? `${url.protocol}//${url.host}` : url.origin
    return { origin, route: sanitizeText(url.pathname) }
  } catch {
    return undefined
  }
}

function readHostLogRows(value: unknown): HostLogRow[] {
  if (!Array.isArray(value)) return []
  const rows: HostLogRow[] = []
  for (const raw of value.slice(-HOST_LOG_LIMIT)) {
    if (typeof raw !== 'object' || raw === null) continue
    const record = raw as { level?: unknown; line?: unknown; timestamp?: unknown }
    if (typeof record.line !== 'string' || record.line.length === 0) continue
    const level = record.level === 'debug' || record.level === 'warn' || record.level === 'error'
      ? record.level
      : 'info'
    const timestamp = typeof record.timestamp === 'string' ? record.timestamp : ''
    rows.push({
      level,
      text: truncate(record.line.replace(/[\r\n]+/g, ' ').trimEnd(), HOST_LOG_LINE_MAX),
      // `seq` restarts with the Host process, so the timestamp and text pair the
      // dedupe key instead; it survives restarts and log rotation.
      fingerprint: `${timestamp}\u0000${record.line}`,
    })
  }
  return rows
}

function sanitizeText(value: string): string {
  return truncate(value.replace(/[\r\n\t]+/g, ' ').trim(), TEXT_MAX)
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`
}

function shortId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 8)}…`
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0 && code.length <= 64) return code
  }
  return 'UNKNOWN'
}
