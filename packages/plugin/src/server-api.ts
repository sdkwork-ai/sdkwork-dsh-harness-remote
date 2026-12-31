import { z } from 'zod'
import { AccountTwoFactorRequired } from './account-two-factor-required.js'
import type { PairingAuthorization, PairingCredentials } from './pairing-contract.js'
import { platform } from 'node:os'
import { fromBase64Url, toBase64Url } from '@ds-harness-remote/crypto'
import { GATEWAY_CACHE_MS, deviceTokenPairSchema, parseRtcIceServer, parseGatewayRoute, type GatewayRoute, type DeviceTokenPair as TokenPair } from '@ds-harness-remote/protocol'
import type { RtcIceServer } from '@ds-harness-remote/webrtc'
import type { HostIdentity } from './identity-store.js'
import {
  AuthorizationChangedError, sameCredentialSnapshot, ServerCredentialsBusyError, ServerCredentialsLockDirectoryError,
  ServerCredentialsLockUnsupportedError, type AuthorizationReset, type CredentialLookupFailure, type ServerCredentialStore, type ServerCredentials,
} from './server-credentials.js'
import { uuidV7 } from './ids.js'
import { normalizeServerUrl } from './config.js'
import type { SafeLogger } from './logging.js'
import { SafeCodedError } from './safe-error.js'
import { PLUGIN_VERSION } from './version.js'

interface ErrorEnvelope {
  error: { code: string; message: string; retryable: boolean }
}

interface WebLoginResponse {
  token: string
  expiresAt: number
  account: string
  profile: unknown
  isAdmin: boolean
}

export interface OAuthQrSession {
  qrId: string
  scanUrl: string
  expiresIn: number
}

/** Server-owned opaque provider ID; new integrations need no plugin release. */
export type OAuthProvider = string

export interface OAuthProviderInfo {
  id: OAuthProvider
  displayName: string
  startUrl: string
  qrStartUrl?: string | null
  devicePairing?: true
}

export type OAuthQrPollResult =
  | { status: 'pending' | 'expired' }
  | { status: 'complete'; authorization: DeviceAuthorization }

export interface ReauthorizationSnapshot {
  generation: string | undefined
}

export interface DeviceAuthorization {
  /** `account` is legacy (pre-IAM) and only ever read back from disk. */
  method: 'iam_session' | 'account' | 'host_registration_code' | 'owned_device' | 'device_pairing'
  account?: string
  expiresAt?: number
  isAdmin?: boolean
}

/**
 * The embedding application's SDKWork IAM session.
 *
 * Both tokens are REQUIRED for every call: `authToken` is sent as
 * `Authorization: Bearer ...` and `accessToken` as `Access-Token`. This mirrors
 * `sdkwork-iam`'s dual-token contract; a half pair is never a partial session.
 *
 * The plugin never persists these values: it only forwards them to the
 * Server's device-registration endpoint, which resolves the owner through
 * sdkwork-iam and returns a device token pair. The device pair is what the
 * long-lived Control WebSocket uses.
 */
export interface IamSessionTokens {
  authToken: string
  accessToken: string
  /**
   * Stable SDKWork login scope (`tenant|organization|user`) projected by the
   * embedding application, used only to decide whether stored device
   * credentials still belong to this IAM context. Never sent to the Server.
   */
  scope?: string
}

export type FetchImplementation = typeof fetch

const TERMINAL_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u

/**
 * SDKWork app-api authority for remote-transport device credentials.
 *
 * User login lives in the embedding application's SDKWork IAM runtime. The
 * plugin only needs the device authority, mounted on the app-api surface so the
 * verified dual-token session can reach it; the tunnel then keeps using the
 * returned device token pair.
 */
const IAM_DEVICE_AUTHORITY_PATH = '/app/v3/api/ai/devices'
const agentShareGrant = z.object({
  grantId: z.string().min(1).max(256),
  hostDeviceId: z.string().min(1),
  hostName: z.string(),
  hostIdentityKey: z.string().refine(isIdentityKey),
  clientDeviceId: z.string().min(1),
  clientName: z.string(),
  createdAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
})
export type AgentShareGrant = z.infer<typeof agentShareGrant>

export interface ServerHostDevice {
  deviceId: string
  name: string
  platform: string
  membershipId: string
  online?: boolean
  lastSeenAt?: number
  clientVersion?: string
  harnessVersion?: string
}

export interface AuthorizedPeerDevice extends ServerHostDevice {
  role: 'host' | 'client'
  identityKey: string
}

export interface DshWebRequest {
  clientDeviceId: string
  connectionId: string
  requestId: string
  leaseExpiresAt: number
}

export interface OwnedRoleSource {
  assertCurrent(): Promise<void>
  refresh?(): Promise<string>
}

export class HostServerApi {
  readonly baseUrl: string
  private hostOnly = false
  private identity?: HostIdentity
  private storedPolicyAuthorization?: DeviceAuthorization
  private iamSession?: IamSessionTokens
  // A definitive refresh rejection remains authoritative while the rejected
  // pair is still on disk. Only a fresh IAM re-enrollment may replace it.
  private rejectedIamCredential?: { deviceId: string; accessToken: string; refreshToken: string }
  private credentials?: ServerCredentials
  private credentialsPromise?: Promise<ServerCredentials>
  private credentialsEpoch = 0
  // A failed unlink must not put a rejected route back in the next dial.
  private bypassHostGatewayCache = false
  private harnessVersion?: string
  private readonly lifetime = new AbortController()

  constructor(
    serverUrl: string,
    private readonly store: ServerCredentialStore,
    private readonly fetchImplementation: FetchImplementation = fetch,
    private readonly role: 'host' | 'client' = 'host',
    httpServerAllowlist: readonly string[] = [],
    private readonly logger?: SafeLogger,
  ) {
    this.baseUrl = normalizeServerUrl(serverUrl, httpServerAllowlist)
  }

  bindIdentity(identity: HostIdentity): void {
    if (this.identity !== undefined && this.identity.deviceId !== identity.deviceId) {
      this.resetCachedCredentials()
    }
    this.identity = identity
  }

  /**
   * Replace the in-memory SDKWork IAM session used for device registration.
   *
   * Passing `undefined` forgets the session (the embedding application signed
   * out). Device credentials already issued stay on disk: signing out of the
   * user session does not revoke the machine, it only stops new registrations.
   */
  setIamSession(tokens: IamSessionTokens | undefined): void {
    if (tokens === undefined) {
      this.iamSession = undefined
      return
    }
    const scope = tokens.scope?.trim()
    this.iamSession = {
      authToken: tokens.authToken.trim(),
      accessToken: tokens.accessToken.trim(),
      ...(scope !== undefined && scope.length > 0 && scope.length <= 1024 && !/[\r\n\0]/u.test(scope)
        ? { scope }
        : {}),
    }
  }

  hasIamSession(): boolean {
    return this.iamSession !== undefined && this.iamSession.authToken.length > 0 && this.iamSession.accessToken.length > 0
  }

  /**
   * Whether this device's credentials came from the SDKWork app-api authority.
   *
   * The stored authorization method decides the authority so a legacy
   * self-hosted credential never gets routed to the app-api surface just
   * because the embedding page also holds an IAM session. Before a stored
   * method is known, an in-memory IAM session selects the app-api surface.
   */
  usesIamAuthority(): boolean {
    const method = this.currentAuthorization()?.method
    return method === undefined ? this.hasIamSession() : method === 'iam_session'
  }

  resetCachedCredentials(): void {
    this.credentialsEpoch += 1
    this.storedPolicyAuthorization = undefined
    this.credentials = undefined
    this.credentialsPromise = undefined
  }

  setHarnessVersion(version: string | undefined): void { this.harnessVersion = version }

  /** End this runtime's HTTP requests, including authentication and response bodies. */
  close(): void {
    this.resetCachedCredentials()
    this.lifetime.abort(new ServerApiError('CONNECTION_CLOSED', 'The Server API has been closed.', false))
  }

  pairingHostOnly(): boolean { return this.hostOnly }

  async loadStoredPolicy(): Promise<void> {
    const identity = this.requireIdentity()
    const epoch = this.credentialsEpoch
    const policyHostOnly = this.role === 'host' && await this.store.pairingHostOnly()
    const stored = await this.store.load(this.baseUrl, identity.deviceId).catch(error => {
      if (policyHostOnly) return undefined
      throw error
    })
    if (epoch !== this.credentialsEpoch) return
    this.hostOnly = this.role === 'host' && (policyHostOnly || stored?.pairingRestricted === true)
    // The status view is read-only. The first hello obtains its token and save
    // generation together under the refresh lock, even with a warm policy.
    this.storedPolicyAuthorization = stored !== undefined && stored.refreshTokenExpiresAt > Date.now()
      ? { method: stored.authorizationMethod, account: stored.account } : undefined
  }

  async adoptPairing(result: PairingCredentials, authorization?: PairingAuthorization): Promise<void> {
    const identity = this.requireIdentity()
    if (this.role !== 'host' || result.device.role !== 'host' || result.device.deviceId !== identity.deviceId || result.device.identityKey !== identity.publicKey)
      throw new ServerApiError('PAIRING_IDENTITY_INVALID', 'Pairing identity mismatch.', false)
    const epoch = this.credentialsEpoch
    const expected = authorization === undefined ? await this.store.authorizationGeneration() : authorization.generation
    if (result.pairingRestricted && !result.inboundOnly)
      throw new ServerApiError('DEVICE_SCOPE_REQUIRED', 'Paired Host must remain inbound only.', false)
    await this.withRefreshLock(async () => {
      this.assertCredentialsEpoch(epoch)
      await this.store.requireIdentity(identity.deviceId)
      if (authorization && await this.store.pendingPairingId() !== authorization.sessionId) throw new AuthorizationChangedError()
      const existing = await this.store.load(this.baseUrl, identity.deviceId)
      if (existing?.account !== undefined && existing.account !== result.account)
        throw new ServerApiError('PAIRING_ACCOUNT_CONFLICT', 'Pairing cannot replace the current account.', false)
      // A crash can leave the credentials saved but the submission unacknowledged.
      const alreadyAdopted = existing?.authorizationMethod === 'device_pairing' && existing.account === result.account
        && existing.refreshToken === result.tokens.refreshToken && existing.refreshTokenExpiresAt > Date.now()
        && existing.pairingRestricted === result.pairingRestricted && existing.inboundOnly === result.inboundOnly
      if (!alreadyAdopted) {
        await this.store.requireGeneration(expected)
        this.assertCredentialsEpoch(epoch)
        if (result.pairingRestricted) await this.store.restrictPairingHostOnly()
      }
      this.assertCredentialsEpoch(epoch)
      if (existing && alreadyAdopted) {
        this.credentials = existing
      } else {
        await this.saveEnrollmentWhileLocked(epoch, { serverUrl: this.baseUrl, deviceId: identity.deviceId,
          authorizationMethod: 'device_pairing', account: result.account, accountKind: result.accountKind,
          pairingRestricted: result.pairingRestricted, inboundOnly: result.inboundOnly, ...validateTokens(result.tokens) }, true)
      }
      if (result.pairingRestricted) this.hostOnly = true
    })
    this.assertCredentialsEpoch(epoch)
  }

  currentAuthorization(): DeviceAuthorization | undefined {
    if (this.credentials === undefined) return this.storedPolicyAuthorization
    return {
      method: this.credentials.authorizationMethod,
      ...(this.credentials.account === undefined ? {} : { account: this.credentials.account }),
    }
  }

  /** Check the persisted device credential without issuing or refreshing one. */
  async hasStoredAuthorization(): Promise<boolean> {
    const identity = this.requireIdentity()
    return await this.store.load(this.baseUrl, identity.deviceId) !== undefined
  }

  /**
   * Whether a fresh IAM snapshot must register again instead of keeping the
   * stored device credentials.
   *
   * Legacy authorization methods always keep their own credentials. An
   * IAM-issued device keeps its pair while it is usable and belongs to the
   * same login scope; an expired pair or a changed scope re-registers (and the
   * caller's recovery callback rotates the local identity on a principal
   * conflict caused by a different account/org).
   */
  async iamRegistrationRequired(tokens: IamSessionTokens): Promise<boolean> {
    const identity = this.requireIdentity()
    let stored: ServerCredentials | undefined
    try {
      stored = await this.store.load(this.baseUrl, identity.deviceId)
    } catch {
      return true
    }
    if (stored === undefined) return true
    if (stored.authorizationMethod !== 'iam_session') return false
    if (this.matchesRejectedIamCredential(stored)) return true
    if (stored.refreshTokenExpiresAt <= Date.now()) return true
    const scope = tokens.scope?.trim()
    if (scope === undefined || scope.length === 0) return false
    return await this.store.loadIamScope(this.baseUrl, identity.deviceId) !== scope
  }

  async hasUsableStoredAuthorization(): Promise<boolean> {
    const stored = await this.store.load(this.baseUrl, this.requireIdentity().deviceId)
    return stored !== undefined && !this.matchesRejectedIamCredential(stored)
      && stored.refreshTokenExpiresAt > Date.now()
  }

  private matchesRejectedIamCredential(credentials: ServerCredentials | undefined): boolean {
    const rejected = this.rejectedIamCredential
    return credentials !== undefined
      && credentials.authorizationMethod === 'iam_session'
      && rejected !== undefined
      && rejected.deviceId === credentials.deviceId
      && rejected.accessToken === credentials.accessToken
      && rejected.refreshToken === credentials.refreshToken
  }

  private rememberRejectedIamCredential(credentials: ServerCredentials): void {
    if (credentials.authorizationMethod !== 'iam_session') return
    this.rejectedIamCredential = {
      deviceId: credentials.deviceId,
      accessToken: credentials.accessToken,
      refreshToken: credentials.refreshToken,
    }
  }

  /** Revision of the local credential slot; changes when another process saves credentials. */
  async storedAuthorizationRevision(): Promise<string | undefined> {
    return await this.store.authorizationGeneration()
  }

  async requireCurrentAuthorization(expected: ServerCredentials): Promise<void> {
    const current = await this.store.load(this.baseUrl, expected.deviceId)
    if (this.identity?.deviceId !== expected.deviceId || !sameCredentialSnapshot(current, expected)) {
      throw new ServerApiError('CONNECTION_CLOSED', 'The authorizing device credentials changed.', false)
    }
  }

  async clearAuthorization(): Promise<void>
  async clearAuthorization(revoked: ServerCredentials): Promise<boolean>
  async clearAuthorization(revoked?: ServerCredentials): Promise<boolean | void> {
    if (revoked !== undefined) {
      return this.withRefreshLock(async () => {
        const stored = await this.store.load(this.baseUrl, revoked.deviceId)
        const current = sameCredentialSnapshot(stored, revoked)
        if (stored !== undefined && !current) {
          if (sameCredentialSnapshot(this.credentials, revoked)) this.credentials = undefined
          return false
        }
        if (current) await this.store.clearWhileLocked()
        if (sameCredentialSnapshot(this.credentials, revoked) || (current && this.credentials === undefined && this.identity?.deviceId === revoked.deviceId)) {
          this.resetCachedCredentials()
        }
        return true
      })
    }
    this.resetCachedCredentials()
    await this.withRefreshLock(async () => {
      await this.store.clearWhileLocked()
      this.resetCachedCredentials()
    })
  }

  async revokeCurrentDevice(): Promise<void> {
    const identity = this.requireIdentity()
    if (await this.store.load(this.baseUrl, identity.deviceId) === undefined) {
      await this.clearAuthorization()
      return
    }
    try {
      if (this.usesIamAuthority()) {
        await this.iamRequest<unknown>(`/app/v3/api/ai/devices/${encodeURIComponent(identity.deviceId)}`, { method: 'DELETE' })
      } else {
        await this.request<unknown>('/api/v1/devices/self', { method: 'DELETE' })
      }
    } finally {
      await this.clearAuthorization()
    }
  }

  /**
   * Register this device using the embedding application's SDKWork IAM session.
   *
   * User login, registration, 2FA and OAuth are owned by `sdkwork-iam` in the
   * host application; the plugin receives the resulting dual-token pair and
   * forwards it to the Server's `/api/v1/devices/register`. The Server resolves
   * the owner from that verified session and returns a device token pair. No
   * password, OAuth code or account JWT ever reaches this class.
   */
  async authorizeWithIamSession(
    identity: HostIdentity,
    recoverIdentity?: (reset: AuthorizationReset) => Promise<HostIdentity>,
  ): Promise<DeviceAuthorization> {
    if (!this.hasIamSession()) {
      this.logger?.warn('device registration skipped: IAM session unavailable', {
        code: 'IAM_SESSION_REQUIRED',
        deviceId: shortId(identity.deviceId),
        role: this.role,
      })
      throw new ServerApiError('IAM_SESSION_REQUIRED', 'Sign in through the application before authorizing this device.', false)
    }
    const startedAt = Date.now()
    this.logger?.info('device registration started', {
      deviceId: shortId(identity.deviceId),
      role: this.role,
      server: this.safeServerLabel(),
    })
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = await this.store.authorizationGeneration()
    try {
      await this.register(identity, epoch, generation)
    } catch (error) {
      // A Server-side device removal revokes the old identity permanently, and
      // a device id bound to another IAM principal (account/org/session change)
      // refuses reuse with PEER_IDENTITY_MISMATCH. An explicit IAM sign-in is
      // the re-authorization boundary, so callers may rotate the local
      // identity and retry.
      if (!(error instanceof ServerApiError)
        || (error.code !== 'DEVICE_REVOKED' && error.code !== 'PEER_IDENTITY_MISMATCH')
        || recoverIdentity === undefined) throw error
      const replacement = await this.recoverRevokedIdentity(recoverIdentity, epoch, generation)
      await this.register(replacement.identity, replacement.epoch, replacement.generation)
    }
    this.logger?.info('device registration completed', {
      deviceId: shortId(identity.deviceId),
      role: this.role,
      authorizationMethod: 'iam_session',
      elapsedMs: Date.now() - startedAt,
    })
    return { method: 'iam_session' }
  }

  /**
   * Adopt a freshly presented IAM session and register this device with it.
   *
   * This is the single entry point the client→host hand-off uses: the token
   * pair replaces any previous in-memory session, then registration runs. The
   * tokens never touch disk.
   */
  async authorizeWithSdkworkTokens(
    identity: HostIdentity,
    tokens: IamSessionTokens,
    recoverIdentity?: (reset: AuthorizationReset) => Promise<HostIdentity>,
  ): Promise<DeviceAuthorization> {
    this.setIamSession(tokens)
    return this.authorizeWithIamSession(identity, recoverIdentity)
  }

  /**
   * Renew device credentials for the exact existing identity without enrolling
   * a new device or rotating local keys. Unsupported Servers fail closed with
   * REAUTHORIZE_UNSUPPORTED instead of falling back to registration.
   */
  async reauthorizeWithAccount(
    identity: HostIdentity,
    email: string,
    password: string,
    verification?: AccountVerification,
    snapshot?: ReauthorizationSnapshot,
  ): Promise<DeviceAuthorization> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = snapshot === undefined ? await this.store.authorizationGeneration() : snapshot.generation
    const login = await this.accountLogin(email, password, verification)
    await this.reauthorizeAndSave(identity, epoch, generation, login.token, {
      authorizationMethod: 'account',
      account: login.account,
    })
    return {
      method: 'account',
      account: login.account,
      expiresAt: login.expiresAt,
      isAdmin: login.isAdmin,
    }
  }

  private async accountLogin(
    email: string,
    password: string,
    verification?: AccountVerification,
  ): Promise<WebLoginResponse> {
    const account = email.trim()
    if (verification === undefined && (account.length === 0 || password.length === 0)) {
      throw new ServerApiError('INVALID_MESSAGE', 'Email and password are required.', false)
    }
    if (verification !== undefined && verification.serverUrl !== this.baseUrl) {
      throw new ServerApiError('TWO_FACTOR_EXPIRED', 'The Server changed. Sign in again.', false)
    }
    const response = await this.publicRequest<unknown>(verification === undefined ? '/api/v1/auth/login' : '/api/v1/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify(verification === undefined
        ? { email: account, password }
        : { challenge: verification.challenge, code: verification.code }),
    })
    if (verification === undefined && isAccountRecord(response) && response.twoFactorRequired === true) {
      if (typeof response.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(response.challenge)) {
        throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid two-factor challenge.', false)
      }
      throw new AccountTwoFactorRequired(response.challenge, this.baseUrl)
    }
    return validateWebLogin(response)
  }

  private async reauthorizeAndSave(
    identity: HostIdentity,
    epoch: number,
    generation: string | undefined,
    accountToken: string,
    authorization: Pick<ServerCredentials, 'authorizationMethod' | 'account'>,
  ): Promise<void> {
    await this.withRefreshLock(async () => {
      this.assertCredentialsEpoch(epoch)
      await this.store.requireIdentity(identity.deviceId)
      await this.store.requireGeneration(generation)
      const stored = await this.store.load(this.baseUrl, identity.deviceId)
      if (stored?.pairingRestricted || stored?.inboundOnly || await this.store.pairingHostOnly()) {
        throw new ServerApiError('DEVICE_SCOPE_REQUIRED', 'A restricted device must use its pairing flow.', false)
      }
      this.assertCredentialsEpoch(epoch)
      const tokens = await this.reauthorizeRequest(identity, accountToken)
      await this.saveEnrollmentWhileLocked(epoch, {
        serverUrl: this.baseUrl,
        deviceId: identity.deviceId,
        ...authorization,
        ...validateTokens(tokens),
      })
    })
  }

  private async reauthorizeRequest(identity: HostIdentity, accountToken: string): Promise<TokenPair> {
    try {
      return await this.publicRequest<TokenPair>('/api/v1/devices/reauthorize', {
        method: 'POST',
        redirect: 'error',
        body: JSON.stringify({
          v: 1,
          device: this.deviceDescriptor(identity),
        }),
      }, accountToken)
    } catch (error) {
      if (error instanceof ServerApiError && error.status === 404
        && (error.code !== 'DEVICE_NOT_FOUND' || error.reason === 'invalid_json' || error.reason === 'invalid_error_envelope')) {
        throw new ServerApiError(
          'REAUTHORIZE_UNSUPPORTED',
          'This Server does not support reauthorizing an existing device. No new device was enrolled.',
          false,
          404,
          undefined,
          error.reason,
        )
      }
      throw error
    }
  }

  async oauthProviders(): Promise<OAuthProviderInfo[]> {
    let body: unknown
    try {
      body = await this.publicRequest<unknown>('/api/v1/auth/oauth/providers', { method: 'GET' })
    } catch (error) {
      if (!(error instanceof ServerApiError) || error.status !== 404) throw error
      // Older servers expose only individual status endpoints. Do not hide
      // network errors or malformed discovery responses behind this fallback.
      const legacy = [
        { id: 'zhihu', displayName: 'Zhihu', startUrl: '/api/v1/auth/oauth/start', statusUrl: '/api/v1/auth/oauth/status' },
        { id: 'github', displayName: 'GitHub', startUrl: '/api/v1/auth/oauth/github/start', statusUrl: '/api/v1/auth/oauth/github/status' },
      ]
      const items = await Promise.all(legacy.map(async ({ statusUrl, ...provider }) => {
        try {
          const status = requireRecord(await this.publicRequest<unknown>(statusUrl, { method: 'GET' }), 'OAuth status')
          if (typeof status.configured !== 'boolean') throw invalidOAuthProviders()
          return status.configured ? [{ ...provider, qrStartUrl: `/api/v1/auth/oauth/qr/start?provider=${provider.id}` }] : []
        } catch (reason) {
          if (reason instanceof ServerApiError && reason.status === 404) return []
          throw reason
        }
      }))
      return items.flat()
    }
    const value = requireRecord(body, 'OAuth providers')
    if (!Array.isArray(value.items)) throw invalidOAuthProviders()
    const ids = new Set<string>()
    const providers: OAuthProviderInfo[] = value.items.map(item => {
      const provider = requireRecord(item, 'OAuth provider')
      if (typeof provider.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(provider.id)
        || ids.has(provider.id)
        || typeof provider.displayName !== 'string' || !provider.displayName.trim()
        || provider.displayName.length > 128 || TERMINAL_CONTROL_CHARACTERS.test(provider.displayName)
        || !isOAuthEntryPath(provider.startUrl)
        || (provider.qrStartUrl != null && !isOAuthEntryPath(provider.qrStartUrl))) throw invalidOAuthProviders()
      ids.add(provider.id)
      return { id: provider.id, displayName: provider.displayName, startUrl: provider.startUrl,
        ...(typeof provider.qrStartUrl === 'string' ? { qrStartUrl: provider.qrStartUrl } : {}) }
    })
    const capabilities = value.capabilities
    if (typeof capabilities === 'object' && capabilities !== null
      && (capabilities as Record<string, unknown>).devicePairing === 'dsh-pairing-v1') {
      providers.push({ id: 'dsh-go-pairing-v1', displayName: 'DSH-Go', startUrl: '/api/v1/device-pairing', devicePairing: true })
    }
    return providers
  }

  async startOAuthQrLogin(provider: OAuthProvider = 'zhihu'): Promise<OAuthQrSession> {
    const entry = (await this.oauthProviders()).find(item => item.id === provider)
    if (entry?.qrStartUrl == null) {
      throw new ServerApiError('OAUTH_PROVIDER_UNAVAILABLE', 'This OAuth provider is unavailable for QR login.', false)
    }
    const value = requireRecord(await this.publicRequest<unknown>(entry.qrStartUrl, {
      method: 'POST',
      body: '{}',
    }), 'QR login')
    const scanUrl = normalizeOAuthScanUrl(value.scanUrl, this.baseUrl)
    if (typeof value.qrId !== 'string' || value.qrId.length < 20
      || scanUrl === undefined
      || !Number.isSafeInteger(value.expiresIn)
      || (provider !== 'zhihu' && value.provider !== provider)
      || (value.provider !== undefined && value.provider !== provider)) {
      throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid QR login session.', false)
    }
    return { qrId: value.qrId, scanUrl, expiresIn: value.expiresIn as number }
  }

  async pollOAuthQrLogin(
    identity: HostIdentity,
    qrId: string,
    recoverIdentity?: (reset: AuthorizationReset) => Promise<HostIdentity>,
  ): Promise<OAuthQrPollResult> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = await this.store.authorizationGeneration()
    const result = await this.oauthQrAccount(qrId)
    if (result.status !== 'complete') return { status: result.status }
    const authorization = {
      accountToken: result.accountToken,
      account: result.account,
      authorizationMethod: 'account' as const,
    }
    try {
      await this.registerWithAuthorization(identity, authorization, epoch, generation)
    } catch (error) {
      if (!(error instanceof ServerApiError)
        || (error.code !== 'DEVICE_REVOKED' && error.code !== 'PEER_IDENTITY_MISMATCH')
        || recoverIdentity === undefined) throw error
      const replacement = await this.recoverRevokedIdentity(recoverIdentity, epoch, generation)
      await this.registerWithAuthorization(replacement.identity, authorization, replacement.epoch, replacement.generation)
    }
    return {
      status: 'complete',
      authorization: { method: 'account', account: result.account, isAdmin: result.isAdmin },
    }
  }

  /** QR account sign-in that only renews the exact existing identity (no enrollment or key rotation). */
  async reauthorizeWithOAuthQr(identity: HostIdentity, qrId: string, snapshot?: ReauthorizationSnapshot): Promise<OAuthQrPollResult> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = snapshot === undefined ? await this.store.authorizationGeneration() : snapshot.generation
    const result = await this.oauthQrAccount(qrId)
    if (result.status !== 'complete') return { status: result.status }
    await this.reauthorizeAndSave(identity, epoch, generation, result.accountToken, {
      authorizationMethod: 'account',
      account: result.account,
    })
    return {
      status: 'complete',
      authorization: { method: 'account', account: result.account, isAdmin: result.isAdmin },
    }
  }

  private async oauthQrAccount(qrId: string): Promise<
    | { status: 'pending' | 'expired' }
    | { status: 'complete'; accountToken: string; account: string; isAdmin: boolean }
  > {
    const value = requireRecord(await this.publicRequest<unknown>(
      `/api/v1/auth/oauth/qr/${encodeURIComponent(qrId)}`,
      { method: 'GET' },
    ), 'QR login status')
    if (value.status === 'pending' || value.status === 'expired') return { status: value.status }
    if (value.status !== 'complete' || typeof value.token !== 'string' || value.token.length < 16) {
      throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid QR login status.', false)
    }
    const account = requireRecord(await this.publicRequest<unknown>(
      '/api/v1/auth/me',
      { method: 'GET' },
      value.token,
    ), 'account profile')
    if (typeof account.account !== 'string' || account.account.length === 0 || typeof account.isAdmin !== 'boolean') {
      throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid account profile.', false)
    }
    return { status: 'complete', accountToken: value.token, account: account.account, isAdmin: account.isAdmin }
  }

  async authorizeHostWithCode(identity: HostIdentity, code: string, options?: { requireMissingCredentials?: boolean }): Promise<DeviceAuthorization> {
    if (this.role !== 'host') {
      throw new ServerApiError('METHOD_NOT_ALLOWED', 'Host registration codes can only authorize a Host device.', false)
    }
    const registrationCode = code.trim().toUpperCase()
    if (registrationCode.length === 0) {
      throw new ServerApiError('INVALID_MESSAGE', 'A Host registration code is required.', false)
    }
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = options?.requireMissingCredentials
      ? await this.withRefreshLock(async () => {
          this.assertCredentialsEpoch(epoch)
          await this.store.requireIdentity(identity.deviceId)
          await this.store.requireNoCredentials()
          return this.store.authorizationGeneration()
        })
      : await this.store.authorizationGeneration()
    const tokens = await this.publicRequest<TokenPair>('/api/v1/devices/register-with-code', {
      method: 'POST',
      body: JSON.stringify({ v: 1, code: registrationCode, device: this.deviceDescriptor(identity) }),
    })
    await this.saveTokens(identity, epoch, generation, validateTokens(tokens), {
      authorizationMethod: 'host_registration_code',
    })
    return { method: 'host_registration_code' }
  }

  async authorizeOwnedRole(
    identity: HostIdentity,
    authorizingAccessToken: string,
    account?: string,
    source?: OwnedRoleSource,
  ): Promise<DeviceAuthorization> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = await this.store.authorizationGeneration()
    const enroll = (bearer: string) => this.publicRequest<TokenPair>('/api/v1/devices/register-owned-role', {
      method: 'POST',
      body: JSON.stringify({ v: 1, device: this.deviceDescriptor(identity) }),
    }, bearer)
    let tokens: TokenPair
    try {
      tokens = await enroll(authorizingAccessToken)
    } catch (error) {
      if (!source?.refresh || !(error instanceof ServerApiError) || error.status !== 401
        || (error.code !== 'AUTH_INVALID' && error.code !== 'TOKEN_EXPIRED')) throw error
      const bearer = await source.refresh()
      await this.store.requireGeneration(generation)
      await this.store.requireIdentity(identity.deviceId)
      this.assertCredentialsEpoch(epoch)
      tokens = await enroll(bearer)
    }
    await this.saveTokens(identity, epoch, generation, validateTokens(tokens), {
      authorizationMethod: 'owned_device',
      ...(account === undefined ? {} : { account }),
    }, source)
    return {
      method: 'owned_device',
      ...(account === undefined ? {} : { account }),
    }
  }

  async authenticate(identity = this.requireIdentity()): Promise<ServerCredentials> {
    this.bindIdentity(identity)
    if (this.credentials !== undefined && !this.matchesRejectedIamCredential(this.credentials)
      && this.credentials.accessTokenExpiresAt > Date.now() + 30_000) {
      return this.credentials
    }
    const epoch = this.credentialsEpoch
    const promise = this.credentialsPromise ?? (() => {
      let created!: Promise<ServerCredentials>
      created = this.loadForRefresh(identity, epoch, 'credential_lookup').finally(() => {
        if (this.credentialsPromise === created) this.credentialsPromise = undefined
      })
      this.credentialsPromise = created
      return created
    })()
    const resolved = await promise
    this.assertCredentialsEpoch(epoch)
    return this.credentials ?? resolved
  }

  async refreshCredentials(rejectedAccessToken = this.credentials?.accessToken): Promise<ServerCredentials> {
    const identity = this.requireIdentity()
    const epoch = this.credentialsEpoch
    const refreshed = await this.loadForRefresh(identity, epoch, 'credential_refresh', rejectedAccessToken)
    this.assertCredentialsEpoch(epoch)
    return this.credentials ?? refreshed
  }

  private assertCredentialsEpoch(epoch: number): void {
    if (epoch !== this.credentialsEpoch) {
      throw new ServerApiError('CONNECTION_CLOSED', 'Authorization state changed during authentication.', false)
    }
  }

  private async withRefreshLock<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await this.store.withRefreshLock(operation)
    } catch (error) {
      if (error instanceof AuthorizationChangedError) throw new ServerApiError(error.code, error.message, false)
      if (error instanceof ServerCredentialsBusyError) {
        throw new ServerApiError(error.code, error.message, true)
      }
      if (error instanceof ServerCredentialsLockUnsupportedError || error instanceof ServerCredentialsLockDirectoryError) {
        throw new ServerApiError(error.code, error.message, false)
      }
      throw error
    }
  }

  private async rotateCredentials(
    identity: HostIdentity,
    stored: ServerCredentials,
    epoch: number,
    allowRecoveredRotation = true,
  ): Promise<ServerCredentials> {
    this.assertCredentialsEpoch(epoch)
    const startedAt = Date.now()
    this.logger?.debug('device token refresh started', {
      deviceId: shortId(identity.deviceId),
      role: this.role,
      phase: 'credential_refresh',
    })
    let tokens: TokenPair
    try {
      // Legacy credentials (account, registration code, pairing, owned role)
      // rotate on the legacy relay surface; SDKWork IAM devices rotate on the
      // app-api device authority. Dispatching by the credential's own method
      // keeps both deployments compatible even while an IAM session is present.
      const refreshPath = stored.authorizationMethod === 'iam_session'
        ? `${IAM_DEVICE_AUTHORITY_PATH}/refresh`
        : '/api/v1/auth/refresh'
      const body = await this.publicRequest<unknown>(refreshPath, {
        method: 'POST',
        body: JSON.stringify({ deviceId: identity.deviceId, refreshToken: stored.refreshToken }),
      })
      tokens = validateTokens(unwrapIamResponse<unknown>(body))
    } catch (error) {
      if (error instanceof ServerApiError) {
        // A delayed rejection must not discard credentials another writer saved.
        if (error.code === 'AUTH_INVALID' || error.code === 'TOKEN_EXPIRED') {
          const latest = await this.store.load(this.baseUrl, identity.deviceId)
          if (latest !== undefined && latest.refreshToken !== stored.refreshToken &&
              latest.refreshTokenExpiresAt > Date.now()) {
            if (latest.accessTokenExpiresAt > Date.now() + 30_000) return latest
            if (allowRecoveredRotation) return this.rotateCredentials(identity, latest, epoch, false)
          }
          // The device authority keeps issued tokens in memory and retires a
          // refresh token as soon as it is redeemed, so a rejected refresh
          // token cannot be recovered from disk. The embedding application's
          // verified IAM session is the re-authorization boundary: register
          // this exact device identity with it again to retire the rejected
          // pair and obtain a fresh one, instead of stranding the Host.
          if (stored.authorizationMethod === 'iam_session') {
            if (!error.retryable) {
              // The refresh token is dead on the authority even though its
              // local expiry is still in the future. Do not replay it on the
              // next reconnect; wait for a fresh IAM session instead.
              this.rememberRejectedIamCredential(stored)
            }
            if (this.hasIamSession()) {
              try {
                return await this.reenrollFromIamSessionWhileLocked(identity, stored, epoch)
              } catch (renewalError) {
                // A definitive refusal of the renewal (for example the IAM
                // session itself is no longer accepted) keeps the refresh
                // rejection as the reported failure. A transient or local
                // failure must surface as-is so the reconnect loop retries
                // instead of treating it as a terminal authorization failure.
                if (!isDefinitiveIamRenewalRejection(renewalError)) throw renewalError
              }
            }
          }
        }
        this.logger?.warn('device token refresh failed', {
          deviceId: shortId(identity.deviceId),
          code: error.code,
          ...(error.status === undefined ? {} : { status: error.status }),
          retryable: error.retryable,
          phase: 'credential_refresh',
          elapsedMs: Date.now() - startedAt,
        })
        throw new ServerApiError(error.code, error.message, error.retryable, error.status, 'credential_refresh', error.reason)
      }
      throw error
    }
    this.assertCredentialsEpoch(epoch)
    const saved = await this.store.save({
      ...stored,
      ...validateTokens(tokens),
    })
    this.rejectedIamCredential = undefined
    this.logger?.debug('device token refresh succeeded', {
      deviceId: shortId(identity.deviceId),
      rotated: saved.refreshToken !== stored.refreshToken,
      phase: 'credential_refresh',
      elapsedMs: Date.now() - startedAt,
    })
    // WHY: Self-hosted refresh response recovery returns the original successor
    // pair, whose accessTokenExpiresAt may already have elapsed while its
    // refreshToken remains valid. Rotate once more before returning so callers
    // never put an already-expired accessToken on the wire.
    if (allowRecoveredRotation && saved.accessTokenExpiresAt <= Date.now() + 30_000
      && saved.refreshToken !== stored.refreshToken && saved.refreshTokenExpiresAt > Date.now()) {
      return this.rotateCredentials(identity, saved, epoch, false)
    }
    if (saved.accessTokenExpiresAt <= Date.now()) {
      throw new ServerApiError(
        'CONNECTION_FAILED',
        'The Server returned an already-expired access token.',
        true,
        200,
        'credential_refresh',
      )
    }
    return saved
  }

  async listDevices(signal?: AbortSignal): Promise<ServerHostDevice[]> {
    const devices: ServerHostDevice[] = []
    for await (const page of this.devicePages(signal)) devices.push(...page)
    return devices
  }

  async *devicePages(signal?: AbortSignal): AsyncGenerator<ServerHostDevice[]> {
    let cursor: string | undefined
    const cursors = new Set<string>()
    const ids = new Set<string>()
    do {
      signal?.throwIfAborted()
      const query = new URLSearchParams({ limit: '50' })
      if (cursor !== undefined) query.set('cursor', cursor)
      const result = this.usesIamAuthority()
        ? await this.iamRequest<{ items?: unknown; nextCursor?: unknown }>(`/app/v3/api/ai/devices?${query}`, { signal })
        : await this.request<{ items?: unknown; nextCursor?: unknown }>(`/api/v1/devices?${query}`, { signal })
      if (!Array.isArray(result.items)) throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid device list.', false)
      const page = result.items.map(parseHostDevice)
      const next = result.nextCursor
      if (next !== undefined && next !== null
        && (typeof next !== 'string' || next.length === 0 || next.length > 512 || cursors.has(next) || page.length === 0)) {
        throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid device list cursor.', false)
      }
      for (const device of page) {
        if (ids.has(device.deviceId)) throw new ServerApiError('INVALID_MESSAGE', 'The Server returned a duplicate device.', false)
        ids.add(device.deviceId)
      }
      cursor = typeof next === 'string' ? next : undefined
      if (cursor !== undefined) cursors.add(cursor)
      // Older Servers may ignore limit and return all devices with no cursor.
      yield page
    } while (cursor !== undefined)
  }

  async createAgentShareInvite(signal?: AbortSignal) {
    if (this.role !== 'host' || this.pairingHostOnly()) throw new ServerApiError('AGENT_SHARE_FORBIDDEN', 'Host authorization required.', false)
    const hostDeviceId = this.requireIdentity().deviceId
    const result = await this.request('/api/v1/agent-shares/invites', {
      method: 'POST', body: JSON.stringify({ hostDeviceId }), redirect: 'error', signal,
    })
    const invite = z.object({ code: z.string().min(1).max(128), expiresAt: z.number().int().positive() }).safeParse(result)
    if (!invite.success || invite.data.expiresAt <= Date.now()) throw new ServerApiError('INVALID_MESSAGE', 'Invalid invite.', false)
    return invite.data
  }

  async acceptAgentShareInvite(code: string, signal?: AbortSignal) {
    if (this.role !== 'client' || typeof code !== 'string' || !code.trim() || code.length > 128) {
      throw new ServerApiError('INVALID_MESSAGE', 'Invalid share request.', false)
    }
    const clientDeviceId = this.requireIdentity().deviceId
    const result = await this.request('/api/v1/agent-shares/invites/accept', {
      method: 'POST', body: JSON.stringify({ code, clientDeviceId }), redirect: 'error', signal,
    })
    const grant = agentShareGrant.safeParse(result)
    if (!grant.success || grant.data.clientDeviceId !== clientDeviceId || grant.data.expiresAt <= Date.now()) {
      throw new ServerApiError('INVALID_MESSAGE', 'Invalid agent share.', false)
    }
    return grant.data
  }

  async agentShares(signal?: AbortSignal): Promise<AgentShareGrant[]> {
    const deviceId = this.requireIdentity().deviceId
    const received = this.role === 'client'
    const result = await this.request('/api/v1/agent-shares/' + (received ? 'received' : 'created'),
      { signal, cache: 'no-store', redirect: 'error' })
    const grants = z.object({ items: z.array(agentShareGrant) }).safeParse(result)
    if (!grants.success) throw new ServerApiError('INVALID_MESSAGE', 'Invalid agent shares.', false)
    return grants.data.items.filter(grant => grant.expiresAt > Date.now()
      && (received ? grant.clientDeviceId : grant.hostDeviceId) === deviceId)
  }

  async deviceFor(peerDeviceId: string, signal?: AbortSignal): Promise<AuthorizedPeerDevice> {
    const result = this.usesIamAuthority()
      ? await this.iamRequest<unknown>(`/app/v3/api/ai/devices/${encodeURIComponent(peerDeviceId)}`, { signal })
      : await this.request<unknown>(`/api/v1/devices/${encodeURIComponent(peerDeviceId)}`, { signal })
    return parseAuthorizedPeer(result)
  }

  async discoverHostGateway(identity: HostIdentity): Promise<{ origin: string; source: 'cache' | 'discovery' } | undefined> {
    this.bindIdentity(identity)
    if (!this.bypassHostGatewayCache) {
      const cached = await this.store.cachedGateway(this.baseUrl, identity.deviceId)
      if (cached) return { origin: cached.origin, source: 'cache' }
    }
    const route = await this.discoverGateway('/api/v1/routing/host')
    if (!route) return undefined
    try {
      await this.store.saveGateway(this.baseUrl, identity.deviceId, route.lane, route.origin)
      this.bypassHostGatewayCache = false
    } catch {
      this.bypassHostGatewayCache = true
    }
    return { origin: route.origin, source: 'discovery' }
  }

  protected async discoverGateway(path: string, signal?: AbortSignal): Promise<GatewayRoute | undefined> {
    let route: unknown
    try {
      const headers = path === '/api/v1/routing/host' ? { 'X-DSH-Shared-Gateway': '1' } : undefined
      route = await this.request(path, { redirect: 'error', cache: 'no-store', signal, headers })
    } catch (error) {
      // A route-less SDKWork app-api answers RFC 9457 ProblemDetail with a
      // numeric code (40401); the discovery route is absent, not the device.
      if (error instanceof ServerApiError && error.status === 404 &&
          (['METHOD_NOT_FOUND', 'NOT_FOUND', 'REQUEST_FAILED'].includes(error.code) ||
           /^\d+$/.test(error.code) ||
           error.reason === 'invalid_json' || error.reason === 'invalid_error_envelope')) return undefined
      if (error instanceof ServerApiError && error.phase === undefined) {
        throw new ServerApiError(error.code, error.message, error.retryable, error.status, 'gateway_discovery', error.reason)
      }
      throw error
    }
    const gateway = parseGatewayRoute(this.baseUrl, route)
    if (!gateway) throw new ServerApiError('INVALID_MESSAGE', 'Unexpected Host gateway endpoint.', false, undefined, 'gateway_discovery')
    return gateway
  }

  forgetHostGateway(): Promise<void> {
    this.bypassHostGatewayCache = true
    return this.store.forgetGateway()
  }

  async turnCredentials(connectionId: string, gatewayBaseUrl = this.baseUrl, signal?: AbortSignal): Promise<RtcIceServer[]> {
    const result = await this.request<{ iceServers?: unknown }>(
      `/api/v1/turn/credentials?connection_id=${encodeURIComponent(connectionId)}`, { redirect: 'error', signal }, gatewayBaseUrl,
    )
    if (!Array.isArray(result.iceServers)) return []
    return result.iceServers.map(parseIceServer)
  }

  async presenceFor(deviceId: string, signal?: AbortSignal): Promise<{ online: boolean; lastSeenAt?: number }> {
    const result = this.usesIamAuthority()
      ? await this.iamRequest<Record<string, unknown>>(`/app/v3/api/ai/devices/${encodeURIComponent(deviceId)}`, { signal })
      : await this.request<Record<string, unknown>>(`/api/v1/devices/${encodeURIComponent(deviceId)}/presence`, { signal })
    if (typeof result.online !== 'boolean'
      || (result.lastSeenAt !== null && result.lastSeenAt !== undefined && !Number.isSafeInteger(result.lastSeenAt))) {
      throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid device presence.', false)
    }
    return { online: result.online, ...(typeof result.lastSeenAt === 'number' ? { lastSeenAt: result.lastSeenAt } : {}) }
  }

  async dshWebRequest(action: 'allocate' | 'grant' | 'check', input: DshWebRequest & { useServerLease?: true }, signal: AbortSignal, sessionId?: string): Promise<unknown> {
    const path = this.dshWebPath() + (action === 'allocate' ? '' : `/${action}`)
    return this.request(path, { method: 'POST', body: JSON.stringify({ ...input, sessionId }), signal })
  }

  async closeDshWeb(sessionId: string): Promise<void> {
    await this.request(this.dshWebPath() + '/' + encodeURIComponent(sessionId), { method: 'DELETE', signal: AbortSignal.timeout(3_000) })
  }

  private dshWebPath(): string {
    return `/api/v1/hosts/${encodeURIComponent(this.requireIdentity().deviceId)}/dsh-web/sessions`
  }

  private async loadForRefresh(
    identity: HostIdentity,
    epoch: number,
    phase: 'credential_lookup' | 'credential_refresh',
    rejectedAccessToken?: string,
  ): Promise<ServerCredentials> {
    return this.withRefreshLock(async () => {
      let reason: CredentialLookupFailure = 'credentials_missing'
      const stored = await this.store.load(this.baseUrl, identity.deviceId, value => { reason = value })
      this.assertCredentialsEpoch(epoch)
      if (!stored) throw new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'Device authorization is required.', false, undefined, phase, reason)
      const now = Date.now()
      let credentials = stored
      const rejectedIamCredential = this.matchesRejectedIamCredential(stored)
      if (stored.accessToken === rejectedAccessToken || stored.accessTokenExpiresAt <= now + 30_000 || rejectedIamCredential) {
        if (stored.refreshTokenExpiresAt <= now || rejectedIamCredential) {
          if (stored.authorizationMethod === 'iam_session' && this.hasIamSession()) {
            try {
              credentials = await this.reenrollFromIamSessionWhileLocked(identity, stored, epoch)
              this.assertCredentialsEpoch(epoch)
              this.credentials = credentials
              return credentials
            } catch (renewalError) {
              // Fall through to the terminal re-authorization report only for
              // a definitive refusal; transient failures stay retryable.
              if (!isDefinitiveIamRenewalRejection(renewalError)) throw renewalError
            }
          }
          if (rejectedIamCredential) {
            throw new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'Device authorization was rejected. Sign in again to authorize this device.',
              false, undefined, phase)
          }
          this.logger?.warn('device token expired; re-authorization required', {
            deviceId: shortId(identity.deviceId),
            code: 'ACCOUNT_AUTH_REQUIRED',
            reason: 'refresh_token_expired',
            phase,
          })
          throw new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'Device refresh token expired. Authorize this device again.', false,
            undefined, phase, 'refresh_token_expired')
        }
        credentials = await this.rotateCredentials(identity, stored, epoch)
      }
      this.assertCredentialsEpoch(epoch)
      this.credentials = credentials
      return credentials
    })
  }

  private async recoverRevokedIdentity(recover: (reset: AuthorizationReset) => Promise<HostIdentity>, epoch: number, generation: string | undefined) {
    await this.store.requireGeneration(generation)
    this.assertCredentialsEpoch(epoch)
    const reset = { deviceId: this.requireIdentity().deviceId, previous: generation, next: uuidV7() }
    await this.store.requireIdentity(reset.deviceId)
    this.assertCredentialsEpoch(epoch)
    const identity = await recover(reset)
    const current = await this.store.authorizationGeneration()
    // A caller supplying an in-memory identity may leave the store unchanged.
    if (current !== reset.next && current !== generation) throw new AuthorizationChangedError()
    // Some recovery callbacks bind their replacement themselves. A separate
    // sign-out or identity switch must still cancel the original login.
    const boundByRecovery = this.credentialsEpoch === epoch + 1 && this.identity?.deviceId === identity.deviceId
    if (!boundByRecovery) this.assertCredentialsEpoch(epoch)
    this.bindIdentity(identity)
    return { identity, epoch: this.credentialsEpoch, generation: current }
  }

  private async register(
    identity: HostIdentity,
    epoch: number,
    generation: string | undefined,
  ): Promise<void> {
    const session = this.iamSession
    if (session === undefined) {
      this.logger?.warn('device registration skipped: IAM session unavailable', {
        code: 'IAM_SESSION_REQUIRED',
        deviceId: shortId(identity.deviceId),
        role: this.role,
      })
      throw new ServerApiError('IAM_SESSION_REQUIRED', 'Sign in through the application before authorizing this device.', false)
    }
    this.assertCredentialsEpoch(epoch)
    const startedAt = Date.now()
    try {
      const body = await this.publicRequest<unknown>(`${IAM_DEVICE_AUTHORITY_PATH}/register`, {
        method: 'POST',
        body: JSON.stringify({
          v: 1,
          device: this.deviceDescriptor(identity),
        }),
      }, undefined, undefined, {
        Authorization: `Bearer ${session.authToken}`,
        'Access-Token': session.accessToken,
      })
      const tokens = unwrapIamResponse<unknown>(body)
      const validated = validateTokens(tokens)
      this.logger?.info('device registration accepted', {
        deviceId: shortId(identity.deviceId),
        role: this.role,
        expiresAt: validated.accessTokenExpiresAt,
        refreshExpiresAt: validated.refreshTokenExpiresAt,
        elapsedMs: Date.now() - startedAt,
      })
      await this.saveTokens(identity, epoch, generation, validated, {
        authorizationMethod: 'iam_session',
      }, undefined, session.scope)
    } catch (error) {
      const code = error instanceof ServerApiError ? error.code : 'INTERNAL_ERROR'
      const status = error instanceof ServerApiError ? error.status : undefined
      const retryable = error instanceof ServerApiError ? error.retryable : false
      this.logger?.warn('device registration rejected', {
        deviceId: shortId(identity.deviceId),
        role: this.role,
        code,
        ...(status === undefined ? {} : { status }),
        retryable,
        elapsedMs: Date.now() - startedAt,
      })
      throw error
    }
  }

  /**
   * Re-register this exact device identity from the in-memory SDKWork IAM
   * session. The caller already holds the refresh lock, so the device pair is
   * replaced atomically without taking the lock a second time.
   *
   * Only the IAM tokens already adopted through `setIamSession` are used; they
   * stay in memory and never reach the log or the credential file.
   */
  private async reenrollFromIamSessionWhileLocked(
    identity: HostIdentity,
    stored: ServerCredentials,
    epoch: number,
  ): Promise<ServerCredentials> {
    const session = this.iamSession
    if (session === undefined) {
      throw new ServerApiError('IAM_SESSION_REQUIRED', 'Sign in through the application before authorizing this device.', false)
    }
    this.assertCredentialsEpoch(epoch)
    const startedAt = Date.now()
    try {
      const body = await this.publicRequest<unknown>(`${IAM_DEVICE_AUTHORITY_PATH}/register`, {
        method: 'POST',
        body: JSON.stringify({ v: 1, device: this.deviceDescriptor(identity) }),
      }, undefined, undefined, {
        Authorization: `Bearer ${session.authToken}`,
        'Access-Token': session.accessToken,
      })
      const validated = validateTokens(unwrapIamResponse<unknown>(body))
      this.assertCredentialsEpoch(epoch)
      await this.store.requireIdentity(identity.deviceId)
      const saved = await this.saveEnrollmentWhileLocked(epoch, {
        ...stored,
        serverUrl: this.baseUrl,
        deviceId: identity.deviceId,
        ...validated,
      })
      const scope = session.scope ?? await this.store.loadIamScope(this.baseUrl, identity.deviceId)
      await this.store.saveIamScope(this.baseUrl, identity.deviceId, scope)
      this.logger?.info('device credentials renewed from the SDKWork IAM session', {
        deviceId: shortId(identity.deviceId),
        role: this.role,
        phase: 'credential_refresh',
        elapsedMs: Date.now() - startedAt,
      })
      return saved
    } catch (error) {
      this.logger?.warn('device credential renewal rejected', {
        deviceId: shortId(identity.deviceId),
        role: this.role,
        code: error instanceof ServerApiError ? error.code : 'INTERNAL_ERROR',
        ...(error instanceof ServerApiError && error.status !== undefined ? { status: error.status } : {}),
        retryable: error instanceof ServerApiError ? error.retryable : false,
        phase: 'credential_refresh',
        elapsedMs: Date.now() - startedAt,
      })
      throw error
    }
  }

  private async registerWithAuthorization(
    identity: HostIdentity,
    authorization: { accountToken: string; account: string; authorizationMethod: 'account' },
    epoch: number,
    generation: string | undefined,
  ): Promise<void> {
    // Registering an existing device invalidates its previous tokens on the Server.
    // Fence the request itself so a slow login cannot revoke a newer grant.
    await this.withRefreshLock(async () => {
      await this.store.requireGeneration(generation)
      await this.store.requireIdentity(identity.deviceId)
      this.assertCredentialsEpoch(epoch)
      const tokens = await this.publicRequest<TokenPair>('/api/v1/devices/register', {
        method: 'POST',
        body: JSON.stringify({ v: 1, device: this.deviceDescriptor(identity) }),
      }, authorization.accountToken)
      this.assertCredentialsEpoch(epoch)
      await this.saveEnrollmentWhileLocked(epoch, {
        serverUrl: this.baseUrl,
        deviceId: identity.deviceId,
        authorizationMethod: authorization.authorizationMethod,
        account: authorization.account,
        ...validateTokens(tokens),
      })
    })
  }

  private deviceDescriptor(identity: HostIdentity): Record<string, unknown> {
    return {
      deviceId: identity.deviceId,
      name: identity.name,
      role: this.role,
      platform: platform(),
      identityKey: identity.publicKey,
      clientVersion: PLUGIN_VERSION,
      ...(this.role === 'host' && this.harnessVersion !== undefined ? { harnessVersion: this.harnessVersion } : {}),
    }
  }

  private async saveTokens(
    identity: HostIdentity,
    epoch: number,
    generation: string | undefined,
    tokens: TokenPair,
    authorization: Pick<ServerCredentials, 'authorizationMethod' | 'account'>,
    source?: OwnedRoleSource,
    iamScope?: string,
  ): Promise<void> {
    await this.withRefreshLock(async () => {
      await this.store.requireGeneration(generation)
      await this.store.requireIdentity(identity.deviceId)
      // Default Host and Client storage share the outer migration lock. Read the
      // source directly here so an account switch cannot interleave with this save.
      await source?.assertCurrent()
      this.assertCredentialsEpoch(epoch)
      await this.saveEnrollmentWhileLocked(epoch, {
        serverUrl: this.baseUrl,
        deviceId: identity.deviceId,
        ...authorization,
        ...tokens,
      })
      if (authorization.authorizationMethod === 'iam_session') {
        await this.store.saveIamScope(this.baseUrl, identity.deviceId, iamScope)
      }
      this.logger?.debug('device enrollment saved', {
        deviceId: shortId(identity.deviceId),
        method: authorization.authorizationMethod,
        role: this.role,
      })
    })
  }

  private async saveEnrollmentWhileLocked(epoch: number, record: Omit<ServerCredentials, 'schemaVersion'>, keepPairing = false): Promise<ServerCredentials> {
    const saved = await this.store.save(record, keepPairing)
    if (epoch !== this.credentialsEpoch) {
      await this.store.clearWhileLocked()
      this.assertCredentialsEpoch(epoch)
    }
    this.credentials = saved
    this.rejectedIamCredential = undefined
    return saved
  }

  private async request<TResult>(path: string, init: RequestInit = {}, baseUrl = this.baseUrl): Promise<TResult> {
    const credentials = await this.authenticate()
    try {
      return await this.publicRequest<TResult>(path, init, credentials.accessToken, baseUrl)
    } catch (error) {
      // The Server may reject a bearer before its locally cached expiry.
      // Only retry an explicitly rejected, read-only request, once.
      if (this.identity?.deviceId !== credentials.deviceId || (init.method ?? 'GET') !== 'GET'
        || !(error instanceof ServerApiError) || error.status !== 401
        || (error.code !== 'AUTH_INVALID' && error.code !== 'TOKEN_EXPIRED')) throw error
      init.signal?.throwIfAborted()
      const next = await this.refreshCredentials(credentials.accessToken)
      if (next.account !== credentials.account || this.identity?.deviceId !== credentials.deviceId) throw error
      return this.publicRequest<TResult>(path, init, next.accessToken, baseUrl)
    }
  }

  /**
   * Authenticated app-api call using the embedding application's IAM session.
   *
   * Used for the account-scoped device surfaces the plugin shares with the
   * SDKWork app-api authority (list/detail/revoke). The tunnel keeps using the
   * device token; this path never persists the IAM pair.
   */
  private async iamRequest<TResult>(path: string, init: RequestInit = {}): Promise<TResult> {
    const session = this.iamSession
    if (session === undefined) {
      throw new ServerApiError('IAM_SESSION_REQUIRED', 'Sign in through the application before reading account devices.', false)
    }
    const body = await this.publicRequest<unknown>(path, init, undefined, undefined, {
      Authorization: `Bearer ${session.authToken}`,
      'Access-Token': session.accessToken,
    })
    return unwrapIamResponse<TResult>(body)
  }

  private async publicRequest<TResult>(
    path: string,
    init: RequestInit,
    accessToken?: string,
    baseUrl = this.baseUrl,
    extraHeaders?: Record<string, string>,
  ): Promise<TResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    const signal = AbortSignal.any([
      this.lifetime.signal,
      controller.signal,
      ...(init.signal == null ? [] : [init.signal]),
    ])
    try {
      signal.throwIfAborted()
      const response = await this.fetchImplementation(`${baseUrl}${path}`, {
        ...init,
        signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(accessToken === undefined ? {} : { Authorization: `Bearer ${accessToken}` }),
          ...init.headers,
          ...extraHeaders,
        },
      })
      const body = await parseBody(response)
      signal.throwIfAborted()
      if (!response.ok) {
        const envelope = normalizeErrorEnvelope(body, response.status)
        // A gateway can challenge requests during startup. Only a protocol
        // error envelope establishes that the device credentials were rejected.
        if ((response.status === 401 || response.status === 403) && envelope === undefined) {
          throw new ServerApiError('CONNECTION_FAILED', 'The Server returned an invalid authorization response.',
            true, response.status, undefined, 'invalid_error_envelope')
        }
        throw new ServerApiError(
          responseErrorCode(response.status, envelope?.error.code),
          envelope?.error.message ?? 'The Server rejected the request.',
          envelope?.error.retryable === true || response.status >= 500 || response.status === 429,
          response.status,
          undefined,
          response.status === 404 && !envelope ? 'invalid_error_envelope' : 'http_error',
        )
      }
      return body as TResult
    } catch (error) {
      if (this.lifetime.signal.aborted) throw this.lifetime.signal.reason
      if (error instanceof ServerApiError) throw error
      throw new ServerApiError('CONNECTION_FAILED', 'Server request failed.', true, undefined, undefined, controller.signal.aborted ? 'timeout' : 'network_error')
    } finally {
      clearTimeout(timer)
    }
  }

  protected requireIdentity(): HostIdentity {
    if (this.identity === undefined) throw new ServerApiError('IDENTITY_INVALID', 'The device identity is not loaded.', false)
    return this.identity
  }

  /** Origin-only label for logs; never includes credentials or a path. */
  private safeServerLabel(): string {
    try {
      return new URL(this.baseUrl).origin
    } catch {
      return 'invalid'
    }
  }
}

function isOAuthEntryPath(value: unknown): value is string {
  return typeof value === 'string' && /^\/api\/v1\/auth\/[^\s\\#]*$/.test(value)
    && !TERMINAL_CONTROL_CHARACTERS.test(value)
    && !value.split('?')[0]?.split('/').some(segment => segment === '.' || segment === '..' || /%/u.test(segment))
}

function invalidOAuthProviders(): ServerApiError {
  return new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid OAuth provider list.', false)
}

function normalizeOAuthScanUrl(value: unknown, baseUrl: string): string | undefined {
  if (typeof value !== 'string' || TERMINAL_CONTROL_CHARACTERS.test(value)) return undefined
  try {
    const normalized = new URL(value).href
    return normalized.startsWith(`${baseUrl}/`) ? normalized : undefined
  } catch {
    return undefined
  }
}

export class ClientServerApi extends HostServerApi {
  constructor(
    serverUrl: string,
    store: ServerCredentialStore,
    fetchImplementation: FetchImplementation = fetch,
    httpServerAllowlist: readonly string[] = [],
    logger?: SafeLogger,
  ) {
    super(serverUrl, store, fetchImplementation, 'client', httpServerAllowlist, logger)
  }

  private readonly peerRoutes = new Map<string, { origin: string; savedAt: number }>()

  override resetCachedCredentials(): void {
    this.peerRoutes.clear()
    super.resetCachedCredentials()
  }

  forgetPeerGateway(hostId: string, origin: string): void {
    if (this.peerRoutes.get(hostId)?.origin === origin) this.peerRoutes.delete(hostId)
  }

  async discoverShareGateway(grant: AgentShareGrant, signal?: AbortSignal): Promise<string> {
    if (grant.clientDeviceId !== this.requireIdentity().deviceId || grant.expiresAt <= Date.now()) {
      throw new ServerApiError('AGENT_SHARE_FORBIDDEN', 'Invalid agent share.', false)
    }
    const route = await this.discoverGateway('/api/v1/routing/hosts/' + encodeURIComponent(grant.hostDeviceId)
      + '?grantId=' + encodeURIComponent(grant.grantId), signal)
    return route?.origin ?? this.baseUrl
  }

  async discoverPeerGateway(hostId: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    // Each API instance is bound to one Server and Client identity.
    const identity = this.requireIdentity()
    const cached = this.peerRoutes.get(hostId)
    const now = Date.now()
    if (cached && now >= cached.savedAt && now - cached.savedAt < GATEWAY_CACHE_MS) return cached.origin
    this.peerRoutes.delete(hostId)
    const route = await this.discoverGateway('/api/v1/routing/hosts/' + encodeURIComponent(hostId), signal)
    signal?.throwIfAborted()
    if (!route) return this.baseUrl
    const { origin } = route
    if (this.requireIdentity().deviceId === identity.deviceId) this.peerRoutes.set(hostId, { origin, savedAt: now })
    return origin
  }
}

export class ServerApiError extends SafeCodedError {
  constructor(
    code: string,
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    readonly phase?: 'credential_lookup' | 'credential_refresh' | 'gateway_discovery',
    readonly reason?: CredentialLookupFailure | 'refresh_token_expired' | 'http_error' | 'invalid_json' | 'invalid_error_envelope' | 'timeout' | 'network_error',
  ) { super(code, message) }
}

/**
 * Whether a failed IAM-session renewal is a definitive refusal of the new
 * credential (the original refresh failure remains the answer) rather than a
 * transient or local failure that the reconnect loop must keep retrying.
 */
function isDefinitiveIamRenewalRejection(error: unknown): boolean {
  return error instanceof ServerApiError && !error.retryable && error.code !== 'CONNECTION_CLOSED'
}

function validateTokens(value: unknown): TokenPair {
  const parsed = deviceTokenPairSchema.safeParse(value)
  if (!parsed.success) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid device credentials.', false)
  }
  return parsed.data
}

export interface AccountVerification {
  challenge: string
  code: string
  serverUrl: string
}

function validateWebLogin(value: unknown): WebLoginResponse {
  const item = requireRecord(value, 'account login')
  if (typeof item.token !== 'string' || item.token.length < 16
    || !Number.isSafeInteger(item.expiresAt)
    || typeof item.account !== 'string' || item.account.length === 0 || item.account.length > 254
    || typeof item.isAdmin !== 'boolean') {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid account session.', false)
  }
  return {
    token: item.token,
    expiresAt: item.expiresAt as number,
    account: item.account,
    profile: item.profile,
    isAdmin: item.isAdmin,
  }
}

function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const error = (value as Record<string, unknown>).error
  if (typeof error !== 'object' || error === null || Array.isArray(error)) return false
  const fields = error as Record<string, unknown>
  return typeof fields.code === 'string' && fields.code.length > 0
    && typeof fields.message === 'string' && typeof fields.retryable === 'boolean'
}

function shortId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}`
}

/**
 * Accept both the DSH error envelope and SDKWork `ProblemDetail`.
 *
 * The app-api authority answers failures with RFC 9457 problem+json
 * (`{ code, title, detail, status }`); the relay answers with
 * `{ error: { code, message, retryable } }`. A caller must be able to tell
 * "the IAM session is invalid" from "the network failed", so neither shape may
 * collapse into an unstructured failure.
 */
function normalizeErrorEnvelope(value: unknown, status: number): ErrorEnvelope | undefined {
  if (isErrorEnvelope(value)) return value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const rawCode = record.code
  const code = typeof rawCode === 'string'
    ? rawCode
    : typeof rawCode === 'number' && Number.isFinite(rawCode) ? String(rawCode) : undefined
  if (code === undefined || code.length === 0) return undefined
  const message = typeof record.detail === 'string' && record.detail.length > 0
    ? record.detail
    : typeof record.title === 'string' && record.title.length > 0
      ? record.title
      : typeof record.message === 'string' && record.message.length > 0
        ? record.message
        : 'The Server rejected the request.'
  return { error: { code, message, retryable: status >= 500 || status === 429 } }
}

/**
 * Unwrap the SDKWork `SdkWorkApiResponse` envelope (`{ code, data }`).
 *
 * A bare object is accepted unchanged so the legacy relay response keeps
 * working during the authority migration.
 */
function unwrapIamResponse<T>(value: unknown): T {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value as T
  const record = value as Record<string, unknown>
  if (!('data' in record)) return value as T
  const data = record.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return data as T
  const item = (data as Record<string, unknown>).item
  return (item === undefined ? data : item) as T
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    const unstructuredAuth = response.status === 401 || response.status === 403
    throw new ServerApiError(unstructuredAuth ? 'CONNECTION_FAILED' : response.ok ? 'INVALID_MESSAGE' : responseErrorCode(response.status, undefined),
      'The Server returned invalid JSON.', unstructuredAuth || response.ok || response.status >= 500 || response.status === 429,
      response.status, undefined, 'invalid_json')
  }
}

function responseErrorCode(status: number, serverCode: unknown): string {
  // Only a specific authorization response may change the local login state.
  // A proxy error or an unclassified rejection must preserve stored credentials.
  if (status >= 500) return 'CONNECTION_FAILED'
  if (status === 429) return 'RATE_LIMITED'
  if ((status === 401 || status === 403) && typeof serverCode === 'string') {
    // SDKWork problem documents carry numeric result codes (40101
    // `AuthenticationRequired`); the plugin classifies them by the transport
    // status so an invalid IAM session clears the right state.
    return /^\d+$/.test(serverCode) ? 'AUTH_INVALID' : serverCode
  }
  if (status === 401 || status === 403) return 'REQUEST_REJECTED'
  if (typeof serverCode === 'string' && !AUTHORIZATION_ERROR_CODES.has(serverCode)) return serverCode
  if (status === 404) return 'DEVICE_NOT_FOUND'
  return 'INVALID_MESSAGE'
}

const AUTHORIZATION_ERROR_CODES = new Set([
  'ACCOUNT_AUTH_REQUIRED',
  'AUTH_INVALID',
  'AUTH_REQUIRED',
  'TOKEN_EXPIRED',
  'DEVICE_REVOKED',
  'DEVICE_OWNERSHIP_REQUIRED',
])

function parseHostDevice(value: unknown): ServerHostDevice {
  const item = requireRecord(value, 'host device')
  if (item.role !== 'host' || typeof item.deviceId !== 'string' || typeof item.name !== 'string'
    || typeof item.platform !== 'string' || typeof item.membershipId !== 'string' || item.membershipId.length === 0) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid host device data.', false)
  }
  return {
    deviceId: item.deviceId,
    name: item.name,
    platform: item.platform,
    membershipId: item.membershipId,
    ...(typeof item.online === 'boolean' ? { online: item.online } : {}),
    ...(typeof item.lastSeenAt === 'number' && Number.isSafeInteger(item.lastSeenAt) ? { lastSeenAt: item.lastSeenAt } : {}),
    ...(typeof item.clientVersion === 'string' ? { clientVersion: item.clientVersion } : {}),
    ...(typeof item.harnessVersion === 'string' ? { harnessVersion: item.harnessVersion } : {}),
  }
}

function parseAuthorizedPeer(value: unknown): AuthorizedPeerDevice {
  const item = requireRecord(value, 'authorized peer')
  if ((item.role !== 'host' && item.role !== 'client')
    || typeof item.deviceId !== 'string' || item.deviceId.length === 0
    || typeof item.name !== 'string' || item.name.length === 0
    || typeof item.platform !== 'string' || item.platform.length === 0
    || typeof item.identityKey !== 'string' || !isIdentityKey(item.identityKey)
    || typeof item.membershipId !== 'string' || item.membershipId.length === 0) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid authorized peer data.', false)
  }
  return {
    deviceId: item.deviceId,
    name: item.name,
    role: item.role,
    platform: item.platform,
    identityKey: item.identityKey,
    membershipId: item.membershipId,
    ...(typeof item.online === 'boolean' ? { online: item.online } : {}),
    ...(typeof item.lastSeenAt === 'number' && Number.isSafeInteger(item.lastSeenAt) ? { lastSeenAt: item.lastSeenAt } : {}),
  }
}

function parseIceServer(value: unknown): RtcIceServer {
  const parsed = parseRtcIceServer(value)
  if (parsed === undefined) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid ICE server.', false)
  }
  return parsed
}

function isIdentityKey(value: string): boolean {
  try {
    const decoded = fromBase64Url(value)
    return decoded.length === 32 && toBase64Url(decoded) === value
  } catch {
    return false
  }
}

function isAccountRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (!isAccountRecord(value)) {
    throw new ServerApiError('INVALID_MESSAGE', `The Server returned invalid ${name} data.`, false)
  }
  return value as Record<string, unknown>
}
