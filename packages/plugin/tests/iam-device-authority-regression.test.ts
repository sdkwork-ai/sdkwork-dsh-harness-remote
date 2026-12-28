/**
 * Regression tests for the SDKWork IAM device authority hand-off.
 *
 * These reproduce the exact console failure reported by the Host:
 *
 *   client: IAM session forwarding { authenticated: true, hasAuth: true, hasAccess: true }
 *   host log: device registration rejected { status: 401, code: 'AUTH_INVALID', retryable: false }
 *   client: IAM session forward failed; retrying { code: 'AUTH_INVALID', retryable: true, retryInMs: 5000 }
 *
 * The defect was that a definitive `AUTH_INVALID` (details.retryable === false)
 * was treated as retryable and the exact same rejected IAM token pair was
 * replayed every 5s forever. A fresh token snapshot from the embedding app's
 * TokenManager is the only re-authorization boundary.
 *
 * All backend APIs are mocked with fetch doubles that speak the sdkwork-agents
 * device authority contract (`/app/v3/api/ai/devices/*`), so the full call chain
 * is exercised without a live server.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair } from '@ds-harness-remote/crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ControlRouteUnavailableError,
  classifyIamForwardFailure,
  isNonRetryableControlError,
  unwrapControlResult,
} from '../src/client/control-result.js'
import { IdentityStore, type HostIdentity } from '../src/identity-store.js'
import type { SafeLogger } from '../src/logging.js'
import { HostServerApi } from '../src/server-api.js'
import { ServerCredentialStore } from '../src/server-credentials.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

const dshError = (code: string, message = 'rejected', status = 401, retryable = false): Response =>
  json({ error: { code, message, retryable } }, status)

const sdkworkEnvelope = <T,>(data: T): Response => json({ code: 0, message: 'ok', data })

const testTokens = (overrides: Partial<ReturnType<typeof baseTokens>> = {}) => ({
  ...baseTokens(),
  ...overrides,
})

const baseTokens = () => {
  const now = Date.now()
  return {
    accessToken: 'device-access-token-value',
    accessTokenExpiresAt: now + 600_000,
    refreshToken: 'device-refresh-token-value',
    refreshTokenExpiresAt: now + 86_400_000,
  }
}

const hostIdentity = (): HostIdentity => ({
  schemaVersion: 1,
  deviceId: '0198a2d0-0000-7000-8000-000000000001',
  name: 'Regression Host',
  fingerprint: '0000 0000 0000',
  ...generateKeyPair(new Uint8Array(32).fill(9)),
})

const freshApi = async (fetchMock: typeof fetch) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-iam-regression-'))
  directories.push(directory)
  const identity = hostIdentity()
  const store = new ServerCredentialStore(directory)
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const api = new HostServerApi('https://api.birdcoder.com', store, fetchMock, 'host', [], logger as unknown as SafeLogger)
  return { api, identity, store, logger }
}

describe('IAM session forward failure policy (AUTH_INVALID storm regression)', () => {
  it('treats a definitive AUTH_INVALID from the Host control route as non-replayable', () => {
    // This is the exact shape produced by control-runtime fail() -> unwrapControlResult()
    // when the device authority returns 401 AUTH_INVALID with retryable: false.
    const controlResult = {
      ok: false as const,
      error: {
        code: 'internal',
        message: 'AUTH_INVALID',
        details: { remoteCode: 'AUTH_INVALID', retryable: false },
      },
    }
    let thrown: unknown
    try {
      unwrapControlResult(controlResult, 'The Remote request failed.')
    } catch (reason) {
      thrown = reason
    }
    expect(isNonRetryableControlError(thrown)).toBe(true)
    expect(classifyIamForwardFailure(thrown)).toEqual({
      code: 'AUTH_INVALID',
      retryable: false,
      replaySnapshot: false,
    })
  })

  it('replays transient control-route and retryable failures', () => {
    const routeUnavailable = new ControlRouteUnavailableError('Remote control is unavailable.')
    expect(classifyIamForwardFailure(routeUnavailable)).toEqual({
      code: 'CONTROL_ROUTE_UNAVAILABLE',
      retryable: true,
      replaySnapshot: true,
    })
    const retryable = Object.assign(new Error('temporarily unavailable'), {
      code: 'CONNECTION_FAILED',
      details: { remoteCode: 'CONNECTION_FAILED', retryable: true },
    })
    expect(classifyIamForwardFailure(retryable)).toEqual({
      code: 'CONNECTION_FAILED',
      retryable: true,
      replaySnapshot: true,
    })
    expect(classifyIamForwardFailure(new Error('boom'))).toEqual({
      code: 'UNKNOWN',
      retryable: true,
      replaySnapshot: true,
    })
  })

  it('does not replay other definitive authorization rejections', () => {
    for (const code of ['ACCOUNT_AUTH_REQUIRED', 'TOKEN_EXPIRED', 'DEVICE_REVOKED', 'DEVICE_OWNERSHIP_REQUIRED']) {
      const reason = Object.assign(new Error(code), { code, details: { remoteCode: code, retryable: false } })
      expect(classifyIamForwardFailure(reason)).toEqual({ code, retryable: false, replaySnapshot: false })
    }
  })
})

describe('sdkwork-agents device authority mocked API chain', () => {
  it('rejects a 401 AUTH_INVALID register without persisting credentials and stays non-retryable', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      dshError('AUTH_INVALID', 'a verified SDKWork IAM dual-token session is required', 401, false),
    )
    const { api, identity, store, logger } = await freshApi(fetchMock)
    try {
      api.setIamSession({ authToken: 'iam-auth-token', accessToken: 'iam-access-token' })
      await expect(api.authorizeWithIamSession(identity)).rejects.toMatchObject({
        code: 'AUTH_INVALID',
        status: 401,
        retryable: false,
        reason: 'http_error',
      })
      expect(await store.load('https://api.birdcoder.com', identity.deviceId)).toBeUndefined()
      expect(logger.warn).toHaveBeenCalledWith('device registration rejected', expect.objectContaining({
        role: 'host',
        code: 'AUTH_INVALID',
        status: 401,
        retryable: false,
      }))
      const [url, init] = fetchMock.mock.calls[0]!
      expect(String(url)).toBe('https://api.birdcoder.com/app/v3/api/ai/devices/register')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer iam-auth-token')
      expect(new Headers(init?.headers).get('Access-Token')).toBe('iam-access-token')
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain('iam-auth-token')
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain('iam-access-token')
    } finally {
      api.close()
    }
  })

  it('maps SDKWork numeric 401 codes, 429, 403 and 5xx to the canonical client codes', async () => {
    const cases: Array<[Response, string, number, boolean]> = [
      [json({ code: 40101, detail: 'AuthenticationRequired' }, 401), 'AUTH_INVALID', 401, false],
      [dshError('RATE_LIMITED', 'slow down', 429, true), 'RATE_LIMITED', 429, true],
      [dshError('DEVICE_OWNERSHIP_REQUIRED', 'belongs to another account', 403), 'DEVICE_OWNERSHIP_REQUIRED', 403, false],
      [json({ error: { code: 'CONNECTION_FAILED', message: 'upstream', retryable: true } }, 503), 'CONNECTION_FAILED', 503, true],
    ]
    for (const [response, code, status, retryable] of cases) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response)
      const { api, identity } = await freshApi(fetchMock)
      try {
        api.setIamSession({ authToken: 'iam-auth-token', accessToken: 'iam-access-token' })
        await expect(api.authorizeWithIamSession(identity)).rejects.toMatchObject({ code, status, retryable })
      } finally {
        api.close()
      }
    }
  })

  it('registers, lists, reads a peer and checks presence over the IAM authority', async () => {
    const issued = testTokens()
    const identityKey = generateKeyPair(new Uint8Array(32).fill(7)).publicKey
    const host = {
      deviceId: '0198a2d0-0000-7000-8000-000000000001',
      role: 'host',
      name: 'Regression Host',
      platform: 'linux',
      membershipId: 'tenant:100001',
      online: true,
      lastSeenAt: Date.now(),
    }
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/app/v3/api/ai/devices/register')) return json(issued)
      if (url.includes('/app/v3/api/ai/devices?')) return json({ items: [host], nextCursor: null })
      if (url.endsWith('/app/v3/api/ai/devices/' + host.deviceId)) return json({ ...host, identityKey })
      throw new Error('unexpected request: ' + url)
    })
    const { api, identity } = await freshApi(fetchMock)
    try {
      api.setIamSession({ authToken: 'iam-auth-token', accessToken: 'iam-access-token' })
      await expect(api.authorizeWithIamSession(identity)).resolves.toMatchObject({ method: 'iam_session' })
      const registerHeaders = new Headers(fetchMock.mock.calls[0]![1]?.headers)
      expect(registerHeaders.get('Authorization')).toBe('Bearer iam-auth-token')
      expect(registerHeaders.get('Access-Token')).toBe('iam-access-token')
      const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as { v: number; device: Record<string, unknown> }
      expect(body.v).toBe(1)
      expect(body.device).toMatchObject({ deviceId: identity.deviceId, role: 'host', identityKey: identity.publicKey })

      await expect(api.listDevices()).resolves.toMatchObject([{ deviceId: host.deviceId, online: true }])
      await expect(api.deviceFor(host.deviceId)).resolves.toMatchObject({ deviceId: host.deviceId, identityKey })
      await expect(api.presenceFor(host.deviceId)).resolves.toMatchObject({ online: true, lastSeenAt: host.lastSeenAt })
      for (const [, init] of fetchMock.mock.calls) {
        const headers = new Headers(init?.headers)
        expect(headers.get('Authorization')).toBe('Bearer iam-auth-token')
        expect(headers.get('Access-Token')).toBe('iam-access-token')
      }
    } finally {
      api.close()
    }
  })

  it('unwraps SDKWork {code,data} envelopes on IAM reads', async () => {
    const host = {
      deviceId: '0198a2d0-0000-7000-8000-000000000002',
      role: 'host',
      name: 'Envelope Host',
      platform: 'darwin',
      membershipId: 'tenant:100001',
      online: false,
    }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(sdkworkEnvelope({ items: [host], nextCursor: null }))
    const { api } = await freshApi(fetchMock)
    try {
      api.setIamSession({ authToken: 'iam-auth-token', accessToken: 'iam-access-token' })
      await expect(api.listDevices()).resolves.toMatchObject([{ deviceId: host.deviceId, online: false }])
    } finally {
      api.close()
    }
  })

  it('rotates a device token from a fresh IAM session after a 401 refresh rejection', async () => {
    const issued = testTokens()
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(issued))
      .mockResolvedValueOnce(dshError('AUTH_INVALID', 'refresh token rejected', 401, false))
      .mockResolvedValueOnce(json(testTokens({ accessToken: 'renewed-access-token', refreshToken: 'renewed-refresh-token' })))
    const { api, identity, store } = await freshApi(fetchMock)
    try {
      api.setIamSession({ authToken: 'iam-auth-token', accessToken: 'iam-access-token' })
      await api.authorizeWithIamSession(identity)
      const saved = await store.load('https://api.birdcoder.com', identity.deviceId)
      expect(saved?.refreshToken).toBe(issued.refreshToken)
      // Force a refresh that the server rejects, then expect IAM re-enrollment.
      await store.save({ serverUrl: 'https://api.birdcoder.com', deviceId: identity.deviceId,
        authorizationMethod: 'iam_session', ...issued, accessTokenExpiresAt: Date.now() - 1 })
      api.resetCachedCredentials()
      const refreshed = await api.authenticate(identity)
      expect(refreshed.accessToken).toBe('renewed-access-token')
      expect(refreshed.refreshToken).toBe('renewed-refresh-token')
      expect(String(fetchMock.mock.calls[1]![0])).toBe('https://api.birdcoder.com/app/v3/api/ai/devices/refresh')
      expect(String(fetchMock.mock.calls[2]![0])).toBe('https://api.birdcoder.com/app/v3/api/ai/devices/register')
    } finally {
      api.close()
    }
  })
})
