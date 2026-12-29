/**
 * SDKWork TokenManager hand-off readiness regressions.
 *
 * The browser half forwards the embedding application's IAM dual tokens over
 * `/ds-harness-remote/account.tokens.set`. A bridge result is only final when a
 * Host or Client runtime actually accepted the pair; the browser does not
 * replay a successful result, so an early "ok" during startup permanently
 * drops the session until the user re-authenticates.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { classifyIamForwardFailure, unwrapControlResult } from '../src/client/control-result.js'
import { ClientModeRuntime, type HostAuthorizationControl, type HostConnectionHandle } from '../src/client-runtime.js'
import { resolveConfig } from '../src/config.js'
import { CONTROL_RPC_PREFIX, type ControlRouteHandler } from '../src/control-route.js'
import { PluginControlRuntime } from '../src/control-runtime.js'
import { IdentityStore } from '../src/identity-store.js'
import type { SafeLogger } from '../src/logging.js'
import { HostPluginRuntime } from '../src/service.js'
import type { ClientServerApi } from '../src/server-api.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

const signal = (): AbortSignal => new AbortController().signal
const logger = (): SafeLogger => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger)

function register(runtime: PluginControlRuntime): ControlRouteHandler {
  let handler: ControlRouteHandler | undefined
  runtime.register({
    rpc: {
      handle: (channel, next) => {
        expect(channel).toBe(CONTROL_RPC_PREFIX)
        handler = next
        return async () => undefined
      },
    },
  } as HostConnectionHandle)
  if (handler === undefined) throw new Error('control handler was not registered')
  return handler
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-token-manager-'))
  directories.push(directory)
  return directory
}

describe('SDKWork TokenManager hand-off', () => {
  it('keeps the browser snapshot retryable until a runtime can accept it', async () => {
    const handler = register(new PluginControlRuntime(
      resolveConfig({ serverUrl: 'https://api.birdcoder.com' }), '/unused', undefined, undefined, undefined,
    ))
    const result = await handler('account.tokens.set', {
      authToken: 'iam-auth-token',
      accessToken: 'iam-access-token',
    }, signal())

    expect(result).toMatchObject({
      ok: false,
      error: { details: { remoteCode: 'RUNTIME_NOT_READY', retryable: true } },
    })
    let thrown: unknown
    try {
      unwrapControlResult(result as never, 'The Remote request failed.')
    } catch (error) {
      thrown = error
    }
    expect(classifyIamForwardFailure(thrown)).toMatchObject({ retryable: true, replaySnapshot: true })
  })

  it('forwards trimmed IAM tokens to both runtimes and clears the memory session', async () => {
    const host = { adoptSdkworkTokens: vi.fn(async () => undefined) } as unknown as HostAuthorizationControl
    const client = { adoptSdkworkTokens: vi.fn(async () => undefined) } as unknown as ClientModeRuntime
    const handler = register(new PluginControlRuntime(
      resolveConfig({ serverUrl: 'https://api.birdcoder.com' }), '/unused', undefined,
      client, host,
    ))

    await expect(handler('account.tokens.set', {
      authToken: '  iam-auth-token  ',
      accessToken: '  iam-access-token  ',
      scope: '  tenant|0|user-1  ',
    }, signal())).resolves.toEqual({ ok: true, value: { authenticated: true } })
    expect(host.adoptSdkworkTokens).toHaveBeenCalledWith({
      authToken: 'iam-auth-token', accessToken: 'iam-access-token', scope: 'tenant|0|user-1',
    })
    expect(client.adoptSdkworkTokens).toHaveBeenCalledWith({
      authToken: 'iam-auth-token', accessToken: 'iam-access-token', scope: 'tenant|0|user-1',
    })

    await expect(handler('account.tokens.set', { clear: true }, signal()))
      .resolves.toEqual({ ok: true, value: { authenticated: false } })
    expect(host.adoptSdkworkTokens).toHaveBeenLastCalledWith(undefined)
    expect(client.adoptSdkworkTokens).toHaveBeenLastCalledWith(undefined)

    await expect(handler('account.tokens.set', {
      authToken: 'iam-auth-token\r\nInjected: yes',
      accessToken: 'iam-access-token',
    }, signal())).resolves.toMatchObject({
      ok: false,
      error: { details: { remoteCode: 'INVALID_MESSAGE', retryable: false } },
    })
    await expect(handler('account.tokens.set', {
      authToken: 'iam-auth-token',
      accessToken: 'iam-access-token',
      scope: 'tenant|0|user-1\nInjected: yes',
    }, signal())).resolves.toMatchObject({
      ok: false,
      error: { details: { remoteCode: 'INVALID_MESSAGE', retryable: false } },
    })
    expect(host.adoptSdkworkTokens).toHaveBeenCalledTimes(2)
  })

  it('rejects Host adoption before the Host runtime has loaded its identity', async () => {
    const runtime = new HostPluginRuntime(
      resolveConfig({ serverUrl: 'https://api.birdcoder.com' }),
      new IdentityStore({ directory: await temporaryDirectory() }),
      logger(),
    )
    try {
      await expect(runtime.adoptSdkworkTokens({
        authToken: 'iam-auth-token', accessToken: 'iam-access-token',
      })).rejects.toMatchObject({ code: 'RUNTIME_NOT_READY', retryable: true })
      await expect(runtime.adoptSdkworkTokens(undefined)).resolves.toBeUndefined()
    } finally {
      await runtime.close()
    }
  })

  it('rejects Client adoption before the Client runtime has started', async () => {
    const setIamSession = vi.fn()
    const runtime = new ClientModeRuntime(
      resolveConfig({ serverUrl: 'https://api.birdcoder.com' }),
      new IdentityStore({ directory: await temporaryDirectory() }),
      { setIamSession, bindIdentity: vi.fn() } as unknown as ClientServerApi,
      { invoke: vi.fn(async () => undefined) },
      logger(),
    )
    try {
      await expect(runtime.adoptSdkworkTokens({
        authToken: 'iam-auth-token', accessToken: 'iam-access-token',
      })).rejects.toMatchObject({ code: 'RUNTIME_NOT_READY', retryable: true })
      expect(setIamSession).toHaveBeenCalledWith({
        authToken: 'iam-auth-token', accessToken: 'iam-access-token',
      })
      await expect(runtime.adoptSdkworkTokens(undefined)).resolves.toBeUndefined()
    } finally {
      await runtime.close()
    }
  })
})
