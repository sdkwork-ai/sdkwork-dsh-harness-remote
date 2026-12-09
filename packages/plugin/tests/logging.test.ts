import { describe, expect, it, vi } from 'vitest'
import { SafeLogger, type LogLevel } from '../src/logging.js'
import { createClientLogger, setClientDebug } from '../src/client/logger.js'

describe('live debug logging', () => {
  it('applies threshold changes to the existing logger and retains redaction', () => {
    let level: LogLevel = 'info'
    const sink = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const logger = new SafeLogger(sink, () => level)
    logger.debug('hidden')
    expect(sink.debug).not.toHaveBeenCalled()
    level = 'debug'
    logger.debug('connection', { token: 'private-token', nested: { prompt: 'private-prompt' }, state: 'ready' })
    expect(sink.debug).toHaveBeenCalledOnce()
    expect(sink.debug.mock.calls[0]?.[0]).toContain('ready')
    expect(sink.debug.mock.calls[0]?.[0]).not.toContain('private-')
    level = 'info'
    logger.debug('hidden again')
    expect(sink.debug).toHaveBeenCalledOnce()
  })

  it('redacts password, passphrase, credential and apiKey fields', () => {
    const sink = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const logger = new SafeLogger(sink, 'info')
    logger.info('auth', { password: 'p1', passphrase: 'p2', credential: 'c1', apiKey: 'k1', ok: 'yes' })
    const line = sink.info.mock.calls[0]?.[0] ?? ''
    expect(line).toContain('yes')
    expect(line).not.toContain('p1')
    expect(line).not.toContain('p2')
    expect(line).not.toContain('c1')
    expect(line).not.toContain('k1')
  })

  it('redacts pairing, verification, ticket, account and path fields', () => {
    const sink = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const logger = new SafeLogger(sink, 'info')
    logger.info('enrollment', {
      pairingCode: 'ABCD-EFGH',
      verificationCode: '00123456',
      ticket: 'one-time-ticket',
      account: 'user@example.com',
      url: 'https://example.com/secret',
      path: 'C:\\Users\\alice\\project',
      deviceId: '0198-visible',
    })
    const line = sink.info.mock.calls[0]?.[0] ?? ''
    expect(line).toContain('0198-visible')
    for (const leaked of ['ABCD-EFGH', '00123456', 'one-time-ticket', 'user@example.com', 'example.com/secret', 'alice']) {
      expect(line).not.toContain(leaked)
    }
  })
})

describe('client console logger', () => {
  it('gates debug behind the opt-in flag and prefixes every line', () => {
    const previousInfo = console.info
    const previousDebug = console.debug
    const info = vi.fn()
    const debug = vi.fn()
    console.info = info
    console.debug = debug
    try {
      setClientDebug(false)
      const quiet = createClientLogger('unit')
      quiet.info('ready', { deviceId: 'visible-id' })
      quiet.debug('trace', { accessToken: 'secret-token' })
      expect(info).toHaveBeenCalledOnce()
      expect(info.mock.calls[0]?.[0]).toBe('[ds-harness-remote] unit: ready')
      expect(JSON.stringify(info.mock.calls[0])).toContain('visible-id')
      expect(debug).not.toHaveBeenCalled()
      setClientDebug(true)
      quiet.debug('trace', { accessToken: 'secret-token', attempt: 2 })
      expect(debug).toHaveBeenCalledOnce()
      expect(JSON.stringify(debug.mock.calls[0])).not.toContain('secret-token')
      expect(JSON.stringify(debug.mock.calls[0])).toContain('attempt')
    } finally {
      console.info = previousInfo
      console.debug = previousDebug
      setClientDebug(false)
    }
  })
})
