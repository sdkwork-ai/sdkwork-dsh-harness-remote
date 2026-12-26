import { stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_REMOTE_SERVER_URL, normalizeServerUrl } from './config.js'
import {
  IdentityInvalidError,
  IdentityStore,
  prepareDefaultIdentityDirectory,
  resetDefaultIdentityRoles,
  resolveExistingDefaultIdentityDirectory,
  serverStorageDirectory,
  type HostIdentity,
  type IdentityStoreOptions,
  type RemoteDeviceRole,
} from './identity-store.js'
import {
  HostServerApi,
  ServerApiError,
  type ReauthorizationSnapshot,
  type DeviceAuthorization,
} from './server-api.js'
import { AccountTwoFactorRequired } from './account-two-factor-required.js'
import {
  ServerCredentialStore,
  ServerCredentialsInvalidError,
  type ServerCredentials,
} from './server-credentials.js'
// Policy store and command helpers.
import {
  ModelShareStoreFile,
  describeStore,
  setBorrowSource,
  setHostSharedModels,
  setHostSharingEnabled,
} from './model-share/index.js'

interface CliWriter {
  isTTY?: boolean
  write(value: string): unknown
}

interface CliHostApi {
  bindIdentity(identity: HostIdentity): void
  revokeCurrentDevice(): Promise<void>
  authorizeHostWithCode(identity: HostIdentity, code: string): Promise<DeviceAuthorization>
  reauthorizeWithAccount: HostServerApi['reauthorizeWithAccount']
  reauthorizeWithOAuthQr: HostServerApi['reauthorizeWithOAuthQr']
}

export interface RemoteCliDependencies {
  env?: NodeJS.ProcessEnv
  stdout?: CliWriter
  stderr?: CliWriter
  now?: () => number
  wait?: (milliseconds: number) => Promise<void>
  createIdentityStore?: (options: IdentityStoreOptions) => IdentityStore
  createHostApi?: (serverUrl: string, store: ServerCredentialStore) => CliHostApi
}

interface CliRuntime {
  env: NodeJS.ProcessEnv
  stdout: CliWriter
  stderr: CliWriter
  now: () => number
  wait: (milliseconds: number) => Promise<void>
  createIdentityStore: (options: IdentityStoreOptions) => IdentityStore
  createHostApi: (serverUrl: string, store: ServerCredentialStore) => CliHostApi
}

/** Headless account bootstrap. Configuration remains owned by the DSH profile. */
export async function runCli(
  args: readonly string[] = process.argv.slice(2),
  dependencies: RemoteCliDependencies = {},
): Promise<number> {
  const runtime = resolveDependencies(dependencies)
  const [command, ...rest] = args
  try {
    if (command === 'register') return await register(rest, runtime)
    if (command === 'status') return await status(rest, runtime)
    if (command === 'logout') return await logout(rest, runtime)
    if (command === 'reset-identity') return await resetIdentity(rest, runtime)
    // dispatch entry for the model-share command group.
    // Lending/borrowing policy surface.
    if (command === 'model-share') return await modelShareCommand(rest, runtime)
    if (command === 'help' || command === '--help' || command === '-h' || command === undefined) {
      write(runtime.stdout, helpText())
      return 0
    }
    throw new CliUsageError(`Unknown command: ${command}`)
  } catch (error) {
    write(runtime.stderr, `${cliErrorMessage(error)}\n`)
    if (error instanceof CliUsageError) write(runtime.stderr, `\n${helpText()}`)
    return error instanceof CliUsageError ? 2 : 1
  }
}

async function register(args: readonly string[], runtime: CliRuntime): Promise<number> {
  if (args.length !== 1 || args[0] === undefined || args[0].trim() === '') {
    throw new CliUsageError('Usage: ds-harness-remote register <server-token>')
  }
  const context = await hostContext(runtime)
  await context.api.authorizeHostWithCode(context.identity, args[0])
  write(runtime.stdout, 'Remote Host registration complete. Restart the Harness instance to bring the Remote Host online.\n')
  return 0
}

async function status(args: readonly string[], runtime: CliRuntime): Promise<number> {
  if (args.length !== 0) throw new CliUsageError('Usage: ds-harness-remote status')
  const serverUrl = selectedServer(runtime.env)
  const root = await resolveExistingDefaultIdentityDirectory({ env: runtime.env })
  const directory = serverStorageDirectory(root, serverUrl, 'host')
  const lines = [
    'Remote Host status',
    `Server: ${serverUrl}`,
    'Host control: not exposed by this CLI (configured in the Harness plugin settings)',
  ]

  // Status is a diagnostic command: read the existing identity without creating,
  // repairing or renaming device.json when the current hostname or
  // DSH_REMOTE_DEVICE_NAME differs from the stored device name.
  const identities = runtime.createIdentityStore({ directory, env: runtime.env, role: 'host' })
  const identity = await identities.loadExisting()
  if (identity === undefined) {
    lines.push('Device: not initialized', 'Authorization: logged out', 'Credential: unavailable')
    write(runtime.stdout, `${lines.join('\n')}\n\nAuthorize through the application, or run "ds-harness-remote register <server-token>".\n`)
    return 0
  }

  const store = new ServerCredentialStore(directory)
  const stored = await store.load(serverUrl, identity.deviceId)
  lines.push(`Device: ${identity.name} (${identity.deviceId})`)
  if (stored === undefined) {
    lines.push('Authorization: logged out', 'Credential: unavailable')
    write(runtime.stdout, `${lines.join('\n')}\n\nAuthorize through the application, or run "ds-harness-remote register <server-token>".\n`)
    return 0
  }

  lines.push(`Authorization: logged in (${authorizationLabel(stored.authorizationMethod)})`)
  if (stored.account !== undefined) lines.push(`Account: ${stored.account}`)
  // Report the locally stored credential only. Refreshing here would rotate
  // the refresh token and rewrite server-credentials.json while a running Host
  // owns that refresh-lock lifecycle; only authenticate() may refresh.
  const now = runtime.now()
  if (stored.refreshTokenExpiresAt <= now) {
    lines.push(`Credential: unavailable (refresh token expired at ${formatInstant(stored.refreshTokenExpiresAt)})`)
    write(runtime.stdout, `${lines.join('\n')}\n`)
    return 1
  }
  if (stored.accessTokenExpiresAt <= now) {
    lines.push(`Credential: refresh due (access token expired at ${formatInstant(stored.accessTokenExpiresAt)}; refresh token valid until ${formatInstant(stored.refreshTokenExpiresAt)})`)
  } else {
    lines.push(`Credential: ready (access token valid until ${formatInstant(stored.accessTokenExpiresAt)})`)
  }
  lines.push('Presence: published while the Harness process is running')
  write(runtime.stdout, `${lines.join('\n')}\n`)
  return 0
}

async function logout(args: readonly string[], runtime: CliRuntime): Promise<number> {
  if (args.length !== 0) throw new CliUsageError('Usage: ds-harness-remote logout')
  const serverUrl = selectedServer(runtime.env)
  const deviceName = runtime.env.DSH_REMOTE_DEVICE_NAME ?? hostname()
  let root: string
  try {
    root = await prepareDefaultIdentityDirectory({ env: runtime.env })
  } catch (error) {
    if (error instanceof IdentityInvalidError && error.code === 'IDENTITY_INVALID') {
      await resetDefaultIdentityRoles(['host'], serverUrl, deviceName, {
        env: runtime.env,
        createIdentityStore: runtime.createIdentityStore,
      })
      write(runtime.stdout, 'Remote Host logged out and its local device identity was rotated. Restart the Harness instance.\n')
      return 0
    }
    throw error
  }
  const directory = serverStorageDirectory(root, serverUrl, 'host')
  const [hasDevice, hasKey, hasCredentials] = await Promise.all([
    exists(join(directory, 'device.json')),
    exists(join(directory, 'device.key')),
    exists(join(directory, 'server-credentials.json')),
  ])
  if (!hasDevice && !hasKey && !hasCredentials) {
    const store = new ServerCredentialStore(directory)
    await store.clear()
    await store.clearPairingArtifacts()
    write(runtime.stdout, 'This Host is already logged out.\n')
    return 0
  }

  const identities = runtime.createIdentityStore({ directory, env: runtime.env, role: 'host' })
  let revokeFailure: unknown
  try {
    const identity = await identities.loadOrCreate(deviceName)
    const api = runtime.createHostApi(serverUrl, new ServerCredentialStore(directory))
    api.bindIdentity(identity)
    await api.revokeCurrentDevice()
  } catch (error) {
    revokeFailure = error
  }
  await identities.reset(deviceName, { clearPairingPolicy: true })
  await new ServerCredentialStore(directory).clear()
  if (revokeFailure !== undefined
    && !(revokeFailure instanceof IdentityInvalidError)
    && !(revokeFailure instanceof ServerCredentialsInvalidError)) {
    throw new Error(`Local Host credentials were cleared, but Server revocation failed: ${cliErrorMessage(revokeFailure)}`)
  }
  write(runtime.stdout, 'Remote Host logged out and its local device identity was rotated. Restart the Harness instance.\n')
  return 0
}

async function resetIdentity(args: readonly string[], runtime: CliRuntime): Promise<number> {
  if (args.length > 1) {
    throw new CliUsageError('Usage: ds-harness-remote reset-identity [host|client|all]')
  }
  const roleArg = args[0]
  if (roleArg !== undefined && roleArg !== 'host' && roleArg !== 'client' && roleArg !== 'all') {
    throw new CliUsageError('Usage: ds-harness-remote reset-identity [host|client|all]')
  }
  const serverUrl = selectedServer(runtime.env)
  const deviceName = runtime.env.DSH_REMOTE_DEVICE_NAME ?? hostname()
  const roles: RemoteDeviceRole[] = roleArg === 'client' ? ['client'] : roleArg === 'host' ? ['host'] : ['host', 'client']
  await resetDefaultIdentityRoles(roles, serverUrl, deviceName, {
    env: runtime.env,
    createIdentityStore: runtime.createIdentityStore,
  })
  for (const role of roles) {
    write(runtime.stdout, `Remote ${role} identity was reset and a new key pair was created.\n`)
  }
  write(runtime.stdout, 'Restart the Harness instance to use the fresh identity.\n')
  return 0
}

// `model-share` command group implementation.
/** `model-share` command group. */
async function modelShareCommand(args: readonly string[], runtime: CliRuntime): Promise<number> {
  const [action, ...rest] = args
  const root = await prepareDefaultIdentityDirectory({ env: runtime.env })
  const store = new ModelShareStoreFile(root)

  const help = (): number => {
    write(runtime.stdout, [
      'Usage: ds-harness-remote model-share <command>',
      '',
      '  show                              Print the current sharing and borrowing settings.',
      '  share [modelKey...]               Set the shared model list (empty shares none).',
      '  enable <true|false>               Enable or pause sharing the configured models.',
      '  borrow <hostId> [true|false]      Turn borrowing from one Host on or off.',
      '',
      'Who may borrow is not configured here: it follows the host-control switch',
      '(whether this machine may be controlled remotely).',
      '',
    ].join('\n'))
    return 0
  }

  const report = (result: { ok: boolean; message: string }): number => {
    write(result.ok ? runtime.stdout : runtime.stderr, `${result.message}\n`)
    return result.ok ? 0 : 1
  }

  if (action === undefined || action === 'show' || action === 'help') {
    if (action === 'show') {
      write(runtime.stdout, `${describeStore(await store.read())}\n`)
      return 0
    }
    return help()
  }

  if (action === 'share') {
    return report(await setHostSharedModels(store, rest))
  }
  if (action === 'enable') {
    const [enabled] = rest
    if (rest.length !== 1 || (enabled !== 'true' && enabled !== 'false')) {
      throw new CliUsageError('Usage: ds-harness-remote model-share enable <true|false>')
    }
    return report(await setHostSharingEnabled(store, enabled === 'true'))
  }
  if (action === 'borrow') {
    const [hostId, enabledArg, hostName] = rest
    if (hostId === undefined || hostId.trim() === ''
      || (enabledArg !== undefined && enabledArg !== 'true' && enabledArg !== 'false')) {
      throw new CliUsageError('Usage: ds-harness-remote model-share borrow <hostId> [true|false] [hostName]')
    }
    return report(await setBorrowSource(store, hostId, enabledArg !== 'false', hostName))
  }

  throw new CliUsageError(`Unknown model-share command: ${action}`)
}

async function hostContext(runtime: CliRuntime): Promise<{
  api: CliHostApi
  identities: IdentityStore
  identity: HostIdentity
  deviceName: string
}> {
  const serverUrl = selectedServer(runtime.env)
  const root = await prepareDefaultIdentityDirectory({ env: runtime.env })
  const directory = serverStorageDirectory(root, serverUrl, 'host')
  const deviceName = runtime.env.DSH_REMOTE_DEVICE_NAME ?? hostname()
  const identities = runtime.createIdentityStore({ directory, env: runtime.env, role: 'host' })
  const identity = await identities.loadOrCreate(deviceName)
  const api = runtime.createHostApi(serverUrl, new ServerCredentialStore(directory))
  return { api, identities, identity, deviceName }
}

function selectedServer(env: NodeJS.ProcessEnv): string {
  return normalizeServerUrl(env.DSH_REMOTE_SERVER ?? DEFAULT_REMOTE_SERVER_URL)
}

function resolveDependencies(input: RemoteCliDependencies): CliRuntime {
  return {
    env: input.env ?? process.env,
    stdout: input.stdout ?? process.stdout,
    stderr: input.stderr ?? process.stderr,
    now: input.now ?? Date.now,
    wait: input.wait ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))),
    createIdentityStore: input.createIdentityStore ?? (options => new IdentityStore(options)),
    createHostApi: input.createHostApi ?? ((serverUrl, store) => new HostServerApi(serverUrl, store)),
  }
}

function authorizationLabel(method: ServerCredentials['authorizationMethod']): string {
  if (method === 'iam_session') return 'SDKWork IAM session'
  if (method === 'host_registration_code') return 'Host registration code'
  if (method === 'owned_device') return 'owned device'
  return 'account'
}

function formatInstant(value: number): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? `invalid timestamp (${value})` : date.toISOString()
}

function cliErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'The Remote command failed.'
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
  return code === undefined ? message : `${message} (${code})`
}

function helpText(): string {
  return [
    'Usage:',
    '  ds-harness-remote register <server-token>',
    '  ds-harness-remote status',
    '  ds-harness-remote logout',
    '  ds-harness-remote reset-identity [host|client|all]',
    '',
    'User login is owned by the application (SDKWork IAM); this CLI only supports device registration codes.',
    `The Server is ${DEFAULT_REMOTE_SERVER_URL}.`,
    'Host configuration is not exposed by this CLI yet. Restart the Harness instance after register or logout.',
    '',
  ].join('\n')
}

function write(target: CliWriter, value: string): void {
  target.write(value)
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

class CliUsageError extends Error {}
