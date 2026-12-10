import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientReact, PluginSettingsView, RemoteStatus } from '../src/client/types.js'
import type { ClientModeRuntime, HostAuthorizationControl, HostConnectionHandle } from '../src/client-runtime.js'
import { resolveConfig, type Config } from '../src/config.js'
import type { ControlResult } from '../src/control-result.js'
import { CONTROL_RPC_PREFIX } from '../src/control-route.js'
import { PluginControlRuntime, type PluginSettingsBinding } from '../src/control-runtime.js'
import { IdentityStore } from '../src/identity-store.js'
import { HostServerApi } from '../src/server-api.js'
import { ServerCredentialStore } from '../src/server-credentials.js'

const directories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-host-recovery-'))
  directories.push(directory)
  return directory
}

describe('HostServerApi startup authorization hydration', () => {
  it('restores stored authorization during loadStoredPolicy and preserves it when refresh fails', async () => {
    const directory = await temporaryDirectory()
    const identity = await new IdentityStore({ directory, role: 'host' }).loadOrCreate('test-host')
    const store = new ServerCredentialStore(directory)
    await store.save({
      serverUrl: 'https://api.birdcoder.com',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      account: 'host@example.com',
      accessToken: 'expired-access-token-value',
      accessTokenExpiresAt: 1,
      refreshToken: 'valid-refresh-token-value',
      refreshTokenExpiresAt: Date.now() + 3_600_000,
    })

    const offlineFetch = vi.fn<typeof fetch>(async () => {
      throw new Error('network down')
    })
    const api = new HostServerApi('https://api.birdcoder.com', store, offlineFetch, 'host')
    api.bindIdentity(identity)
    await api.loadStoredPolicy()

    expect(api.currentAuthorization()).toEqual({
      method: 'account',
      account: 'host@example.com',
    })

    await expect(api.authenticate(identity)).rejects.toMatchObject({ code: 'CONNECTION_FAILED' })
    expect(api.currentAuthorization()).toEqual({
      method: 'account',
      account: 'host@example.com',
    })
  })

  it('does not hydrate credentials whose refresh token has already expired', async () => {
    const directory = await temporaryDirectory()
    const identity = await new IdentityStore({ directory, role: 'host' }).loadOrCreate('test-host')
    const store = new ServerCredentialStore(directory)
    await store.save({
      serverUrl: 'https://api.birdcoder.com',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      account: 'expired@example.com',
      accessToken: 'expired-access-token-value',
      accessTokenExpiresAt: 1,
      refreshToken: 'expired-refresh-token-value',
      refreshTokenExpiresAt: 1,
    })

    const api = new HostServerApi('https://api.birdcoder.com', store, fetch, 'host')
    api.bindIdentity(identity)
    await api.loadStoredPolicy()

    expect(api.currentAuthorization()).toBeUndefined()
  })
})

describe('PluginControlRuntime host.reconnect recovery', () => {
  it('restores persisted hostControl when host.reconnect is invoked while disabled', async () => {
    const directory = await temporaryDirectory()
    const settings = settingsBinding({
      serverUrl: 'https://api.birdcoder.com',
      role: 'host',
      hostControl: { enabled: false },
    })
    const replaceSpy = vi.spyOn(settings, 'replace')
    const setHostControlEnabled = vi.fn()
    const reconnectHost = vi.fn()
    const client = { setHostControlEnabled } as unknown as ClientModeRuntime
    const host = {
      reconnectHost,
      hostStatus: () => ({
        configured: true,
        online: false,
        reconnecting: true,
        authorized: true,
        accountRequired: false,
      }),
    } as unknown as HostAuthorizationControl

    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, client, host))
    const first = await handler('host.reconnect', {}, signal())
    expect(first).toMatchObject({ ok: true })
    expect(settings.get().hostControl).toEqual({ enabled: true })
    expect(replaceSpy).toHaveBeenCalledOnce()
    expect(setHostControlEnabled).toHaveBeenCalledWith(true)
    expect(reconnectHost).toHaveBeenCalledOnce()

    const second = await handler('host.reconnect', {}, signal())
    expect(second).toMatchObject({ ok: true })
    expect(replaceSpy).toHaveBeenCalledOnce()
    expect(reconnectHost).toHaveBeenCalledTimes(2)
  })
})


function register(runtime: PluginControlRuntime) {
  let handler: ((endpoint: string, payload: unknown, signal: AbortSignal) => Promise<ControlResult<unknown>>) | undefined
  let channel: string | undefined
  runtime.register({
    rpc: {
      handle: (registeredChannel, next) => {
        channel = registeredChannel
        handler = next
        return async () => undefined
      },
    },
  } satisfies HostConnectionHandle)
  expect(channel).toBe(CONTROL_RPC_PREFIX)
  if (handler === undefined) throw new Error('control handler was not registered')
  return handler
}

function settingsBinding(initial: Config): PluginSettingsBinding {
  let value = structuredClone(initial)
  return {
    get: () => structuredClone(value),
    replace: async section => { value = structuredClone(section) },
  }
}

function signal(): AbortSignal {
  return new AbortController().signal
}
