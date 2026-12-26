import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.js'
import { IdentityStore, serverStorageDirectory } from '../src/identity-store.js'
import { HostServerApi } from '../src/server-api.js'
import { ServerCredentialStore } from '../src/server-credentials.js'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename) }
})

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('Remote CLI', () => {
  it('automatically migrates storage before normal CLI commands without an extra migration step', async () => {
    const dshHome = join(tmpdir(), `ds-harness-remote-cli-migration-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const legacy = join(dshHome, 'remote')
    const original = await new IdentityStore({ directory: legacy }).loadOrCreate('Legacy Host')
    const output = writer()
    const errors = writer()
    const dependencies = {
      env: { DSH_HOME: dshHome, DSH_REMOTE_DEVICE_NAME: 'Legacy Host' },
      stdout: output,
      stderr: errors,
      createHostApi: () => ({
        oauthProviders: vi.fn(async () => []),
        startOAuthQrLogin: vi.fn(),
        pollOAuthQrLogin: vi.fn(),
        bindIdentity: vi.fn(),
        revokeCurrentDevice: vi.fn(),
        authorizeHostWithCode: vi.fn(),
        reauthorizeWithAccount: vi.fn(),
        reauthorizeWithOAuthQr: vi.fn(),
      }),
    }
    expect(await runCli(['login', 'list'], dependencies)).toBe(0)
    expect(errors.text).toBe('')
    expect(await runCli(['login', 'list'], dependencies)).toBe(0)
    expect((await readFile(join(dshHome, 'ds-harness-remote', 'device.key'), 'utf8')).trim()).toBe(original.privateKey)
    await expect(stat(legacy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(output.text).not.toContain(original.privateKey)
  })


  it('revokes the Host and rotates its local identity on logout', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-logout-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://api.birdcoder.com', 'host')
    const identities = new IdentityStore({ directory, env })
    const original = await identities.loadOrCreate('CLI test Host')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://api.birdcoder.com',
      deviceId: original.deviceId,
      authorizationMethod: 'account',
      account: 'host@example.com',
      ...tokens(),
    })
    const output = writer()
    const revoke = vi.fn(async () => undefined)

    await expect(runCli(['logout'], {
      env,
      stdout: output,
      createHostApi: () => ({
        bindIdentity: vi.fn(),
        revokeCurrentDevice: revoke,
        authorizeHostWithCode: vi.fn(),
        reauthorizeWithAccount: vi.fn(),
        reauthorizeWithOAuthQr: vi.fn(),
      }),
    })).resolves.toBe(0)

    expect(revoke).toHaveBeenCalledOnce()
    const rotated = JSON.parse(await readFile(join(directory, 'device.json'), 'utf8')) as { deviceId: string }
    expect(rotated.deviceId).not.toBe(original.deviceId)
    await expect(new ServerCredentialStore(directory).load('https://api.birdcoder.com', rotated.deviceId))
      .resolves.toBeUndefined()
    expect(output.text).toContain('local device identity was rotated')
  })

  it('reads verified legacy storage without renaming or writing it', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = join(dshHome, 'remote')
    const directory = serverStorageDirectory(root, 'https://api.birdcoder.com', 'host')
    const identity = await new IdentityStore({ directory, env }).loadOrCreate('CLI status Host')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://api.birdcoder.com',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      account: 'status@example.com',
      ...tokens(),
    })
    const output = writer()
    const fetchMock = vi.fn(async () => { throw new Error('valid local credentials must not need a request') }) as unknown as typeof fetch

    const deviceBytes = await readFile(join(directory, 'device.json'))
    const credentialBytes = await readFile(join(directory, 'server-credentials.json'))
    const entriesBefore = (await readdir(directory)).sort()
    const homeEntriesBefore = (await readdir(dshHome)).sort()
    const renameMock = vi.mocked(rename)
    renameMock.mockClear()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(renameMock).not.toHaveBeenCalled()
    expect(await readFile(join(directory, 'device.json'))).toEqual(deviceBytes)
    expect(await readFile(join(directory, 'server-credentials.json'))).toEqual(credentialBytes)
    expect((await readdir(directory)).sort()).toEqual(entriesBefore)
    expect((await readdir(dshHome)).sort()).toEqual(homeEntriesBefore)
    await expect(stat(join(dshHome, 'ds-harness-remote'))).rejects.toMatchObject({ code: 'ENOENT' })

    expect(output.text).toContain('Host control: not exposed by this CLI')
    expect(output.text).toContain('Authorization: logged in (account)')
    expect(output.text).toContain('Account: status@example.com')
    expect(output.text).toContain('Credential: ready')
    expect(output.text).toContain('Presence: published while the Harness process is running')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(output.text).not.toContain('access-token-value')
    expect(output.text).not.toContain('refresh-token-value')
  })

  it('reports out-of-range credential timestamps without failing', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-range-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Range Host')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      accessToken: 'access-token-value',
      accessTokenExpiresAt: 9_000_000_000_000_000,
      refreshToken: 'refresh-token-value',
      refreshTokenExpiresAt: Date.now() + 600_000,
    })
    const fetchMock = vi.fn(async () => { throw new Error('status must not call the Server') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(output.text).toContain('Credential: ready (access token valid until invalid timestamp (9000000000000000))')
  })

  it('reports an uninitialized Host without creating storage directories', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-empty-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const output = writer()

    await expect(runCli(['status'], { env: { DSH_HOME: dshHome }, stdout: output })).resolves.toBe(0)

    expect(output.text).toContain('Device: not initialized')
    await expect(stat(dshHome)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps status read-only when the device name differs from the stored identity', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-name-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome, DSH_REMOTE_DEVICE_NAME: 'Temporary Name' }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Stored Host')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      account: 'status@example.com',
      ...tokens(),
    })
    const devicePath = join(directory, 'device.json')
    const deviceBytes = await readFile(devicePath)
    const fetchMock = vi.fn(async () => { throw new Error('status must not call the Server') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(await readFile(devicePath)).toEqual(deviceBytes)
    expect(JSON.parse(deviceBytes.toString('utf8'))).toMatchObject({ name: 'Stored Host' })
    expect(output.text).toContain(`Device: Stored Host (${identity.deviceId})`)
    expect(output.text).not.toContain('Temporary Name')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a credential inside the refresh window without rotating it or requesting a new token', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-expiring-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Expiring Host')
    const now = Date.now()
    const accessTokenExpiresAt = now + 10_000
    const refreshTokenExpiresAt = now + 600_000
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      accessToken: 'access-token-value',
      accessTokenExpiresAt,
      refreshToken: 'refresh-token-value',
      refreshTokenExpiresAt,
    })
    const credentialBytes = await readFile(join(directory, 'server-credentials.json'))
    const entriesBefore = (await readdir(directory)).sort()
    const fetchMock = vi.fn(async () => { throw new Error('status must not refresh credentials') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readFile(join(directory, 'server-credentials.json'))).toEqual(credentialBytes)
    expect((await readdir(directory)).sort()).toEqual(entriesBefore)
    expect(output.text).toContain(`Credential: ready (access token valid until ${new Date(accessTokenExpiresAt).toISOString()})`)
    expect(output.text).not.toContain('access-token-value')
    expect(output.text).not.toContain('refresh-token-value')
  })

  it('reports an expired access token as refresh due without rotating it', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-due-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Due Host')
    const now = Date.now()
    const accessTokenExpiresAt = now - 1_000
    const refreshTokenExpiresAt = now + 600_000
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      accessToken: 'access-token-value',
      accessTokenExpiresAt,
      refreshToken: 'refresh-token-value',
      refreshTokenExpiresAt,
    })
    const credentialBytes = await readFile(join(directory, 'server-credentials.json'))
    const fetchMock = vi.fn(async () => { throw new Error('status must not refresh credentials') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(0)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readFile(join(directory, 'server-credentials.json'))).toEqual(credentialBytes)
    expect(output.text).toContain(`Credential: refresh due (access token expired at ${new Date(accessTokenExpiresAt).toISOString()}; refresh token valid until ${new Date(refreshTokenExpiresAt).toISOString()})`)
    expect(output.text).not.toContain('access-token-value')
    expect(output.text).not.toContain('refresh-token-value')
  })

  it('reports an expired refresh token without contacting the Server', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-status-expired-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const directory = serverStorageDirectory(new IdentityStore({ env }).directory, 'https://dsh.r2049.cn', 'host')
    const identity = await new IdentityStore({ directory, env, role: 'host' }).loadOrCreate('Expired Host')
    const now = Date.now()
    const accessTokenExpiresAt = now - 120_000
    const refreshTokenExpiresAt = now - 60_000
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: identity.deviceId,
      authorizationMethod: 'account',
      accessToken: 'access-token-value',
      accessTokenExpiresAt,
      refreshToken: 'refresh-token-value',
      refreshTokenExpiresAt,
    })
    const credentialBytes = await readFile(join(directory, 'server-credentials.json'))
    const fetchMock = vi.fn(async () => { throw new Error('status must not refresh credentials') }) as unknown as typeof fetch
    const output = writer()

    await expect(runCli(['status'], {
      env,
      stdout: output,
      createHostApi: (serverUrl, store) => new HostServerApi(serverUrl, store, fetchMock),
    })).resolves.toBe(1)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readFile(join(directory, 'server-credentials.json'))).toEqual(credentialBytes)
    expect(output.text).toContain(`Credential: unavailable (refresh token expired at ${new Date(refreshTokenExpiresAt).toISOString()})`)
  })

  it('resets local device identity via reset-identity command including legacy corrupt storage and rejects extra args', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-reset-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const legacyRoot = join(dshHome, 'remote')
    const hostLegacyDir = serverStorageDirectory(legacyRoot, 'https://api.birdcoder.com', 'host')
    const clientLegacyDir = serverStorageDirectory(legacyRoot, 'https://api.birdcoder.com', 'client')
    const originalHost = await new IdentityStore({ directory: hostLegacyDir, env, role: 'host' }).loadOrCreate('Host')
    const originalClient = await new IdentityStore({ directory: clientLegacyDir, env, role: 'client' }).loadOrCreate('Client')
    await writeFile(join(clientLegacyDir, 'device.key'), 'corrupted-client-key\n')
    await new ServerCredentialStore(clientLegacyDir).save({
      serverUrl: 'https://api.birdcoder.com',
      deviceId: originalClient.deviceId,
      authorizationMethod: 'owned_device',
      ...tokens(),
    })
    const output = writer()
    const errors = writer()

    await expect(runCli(['reset-identity', 'client', '--extra'], { env, stdout: output, stderr: errors })).resolves.toBe(2)
    await expect(runCli(['reset-identity', 'client'], { env, stdout: output, stderr: errors })).resolves.toBe(0)
    expect(output.text).toContain('Remote client identity was reset')

    const canonicalRoot = join(dshHome, 'ds-harness-remote')
    const hostCanonicalDir = serverStorageDirectory(canonicalRoot, 'https://api.birdcoder.com', 'host')
    const clientCanonicalDir = serverStorageDirectory(canonicalRoot, 'https://api.birdcoder.com', 'client')
    const preservedHost = JSON.parse(await readFile(join(hostCanonicalDir, 'device.json'), 'utf8')) as { deviceId: string }
    const rotatedClient = JSON.parse(await readFile(join(clientCanonicalDir, 'device.json'), 'utf8')) as { deviceId: string }
    expect(preservedHost.deviceId).toBe(originalHost.deviceId)
    expect(rotatedClient.deviceId).not.toBe(originalClient.deviceId)
  })

  it('succeeds on logout even when local device identity is corrupt', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-corrupt-logout-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://api.birdcoder.com', 'host')
    const identities = new IdentityStore({ directory, env, role: 'host' })
    const original = await identities.loadOrCreate('CLI test Host')
    // Corrupt the key file
    await writeFile(join(directory, 'device.key'), 'corrupted-private-key\n')
    await new ServerCredentialStore(directory).save({
      serverUrl: 'https://api.birdcoder.com',
      deviceId: original.deviceId,
      authorizationMethod: 'account',
      account: 'host@example.com',
      ...tokens(),
    })
    const output = writer()

    await expect(runCli(['logout'], { env, stdout: output })).resolves.toBe(0)
    expect(output.text).toContain('Remote Host logged out and its local device identity was rotated')
  })

  it('clears pairing-host-only policy on logout', async () => {
    const dshHome = join(tmpdir(), `dsh-remote-cli-pairing-logout-${crypto.randomUUID()}`)
    directories.push(dshHome)
    const env = { DSH_HOME: dshHome }
    const root = new IdentityStore({ env }).directory
    const directory = serverStorageDirectory(root, 'https://api.birdcoder.com', 'host')
    const identities = new IdentityStore({ directory, env, role: 'host' })
    const identity = await identities.loadOrCreate('Paired Host')
    const store = new ServerCredentialStore(directory)
    await store.restrictPairingHostOnly()
    await store.save({
      serverUrl: 'https://api.birdcoder.com',
      deviceId: identity.deviceId,
      authorizationMethod: 'device_pairing',
      account: 'device:paired',
      pairingRestricted: true,
      inboundOnly: true,
      ...tokens(),
    })

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/devices/self')) return json({ ok: true })
      throw new Error(`unexpected fetch: ${url}`)
    }) as unknown as typeof fetch

    await expect(runCli(['logout'], {
      env,
      stdout: writer(),
      createHostApi: (serverUrl, s) => new HostServerApi(serverUrl, s, fetchMock),
    })).resolves.toBe(0)

    await expect(store.pairingHostOnly()).resolves.toBe(false)
    await expect(stat(join(directory, 'pairing-host-only.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

function writer(isTTY = false): { text: string; isTTY: boolean; write(value: string): void } {
  return {
    text: '',
    isTTY,
    write(value) { this.text += value },
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function tokens() {
  return {
    accessToken: 'access-token-value',
    accessTokenExpiresAt: Date.now() + 60_000,
    refreshToken: 'refresh-token-value',
    refreshTokenExpiresAt: Date.now() + 120_000,
  }
}

