/**
 * Browser-side console logger for `ds-harness-remote`.
 *
 * The plugin renders no UI, so the browser console is the only place a user or
 * support engineer can observe the SDKWork IAM session hand-off, the loopback
 * control route and the Host status stream. Keep every line prefixed with the
 * canonical plugin id and never log token values.
 *
 * Debug is opt-in:
 *   - `window.__DS_HARNESS_REMOTE_DEBUG__ === true`
 *   - `localStorage['ds-harness-remote:debug'] === '1'`
 *   - URL query `?dshRemoteDebug=1`
 *
 * Info/warn/error always print; debug prints only when enabled.
 */

export type ClientLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface ClientLogger {
  debug(event: string, fields?: Record<string, unknown>): void
  info(event: string, fields?: Record<string, unknown>): void
  warn(event: string, fields?: Record<string, unknown>): void
  error(event: string, fields?: Record<string, unknown>): void
  enabled(level: ClientLogLevel): boolean
}

const PREFIX = '[ds-harness-remote]'
const DEBUG_STORAGE_KEY = 'ds-harness-remote:debug'
const secretKey = /authorization|cookie|token|secret|password|passphrase|credential|apiKey|private|shared|ciphertext|payload|prompt|source|workspace|output|registrationCode|deviceCode|pairingCode|verificationCode|ticket|relayTicket|sdp|candidate|account|url|path|email|phone/i

function readDebugFlag(): boolean {
  try {
    const host = globalThis as { __DS_HARNESS_REMOTE_DEBUG__?: unknown }
    if (host.__DS_HARNESS_REMOTE_DEBUG__ === true) return true
  } catch {
    // ignore
  }
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(DEBUG_STORAGE_KEY) === '1') return true
  } catch {
    // ignore privacy-mode storage errors
  }
  try {
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('dshRemoteDebug') === '1') return true
  } catch {
    // ignore
  }
  return false
}

let debugEnabled = readDebugFlag()

/** Toggle debug at runtime (useful from the browser devtools). */
export function setClientDebug(enabled: boolean): void {
  debugEnabled = enabled
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(DEBUG_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    // ignore
  }
}

function redact(value: unknown, key = ''): unknown {
  if (secretKey.test(key)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map(item => redact(item))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redact(child, childKey)]))
}

export function createClientLogger(scope = 'client'): ClientLogger {
  const write = (level: ClientLogLevel, event: string, fields?: Record<string, unknown>): void => {
    if (level === 'debug' && !debugEnabled) return
    const line = `${PREFIX} ${scope}: ${event}`
    const payload = fields === undefined ? [] : [redact(fields)]
    const consoleFor = level === 'debug' ? console.debug : console[level]
    try {
      consoleFor.call(console, line, ...payload)
    } catch {
      // A host that replaces console must not break the plugin.
    }
  }
  return {
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
    enabled: level => level !== 'debug' || debugEnabled,
  }
}
