/**
 * Headless browser half of `ds-harness-remote`.
 *
 * The plugin renders no UI of its own. User login, registration, 2FA and OAuth
 * are owned by the embedding application's SDKWork IAM runtime; this module only
 *
 *   1. keeps the plugin-route fetch shim and the loopback control carrier alive,
 *   2. reads the shared `sdkworkTokenManager` Cordis service, and
 *   3. forwards the dual-token pair to the Host over `account.tokens.set`.
 *
 * The Host uses the pair once to register a device and then keeps only the
 * device token pair. The IAM tokens are never persisted and never rendered.
 */
import { installRemoteUploadCarrier, type UploadService } from './remote-upload-client.js'
import { ControlRouteUnavailableError, classifyIamForwardFailure, coalesceControlReads, unwrapControlResult } from './client/control-result.js'
import { followCodexLocale, type CommandLocaleSource } from './client/codex-command-locale.js'
import type { ControlResult, RemoteStatus, SessionsClientServiceLike } from './client/types.js'
import { CONTROL_RPC_PREFIX, STATUS_STREAM_PATH } from './control-route.js'
import { createPluginRouteCatalogGuard, createPluginRouteFetch } from './plugin-route-client.js'
import type { StatusFeed } from './status-stream.js'
import { createStatusFeed } from './status-stream.js'
import { subscribeRemoteRecovery } from './client-recovery.js'
import { createClientLogger } from './client/logger.js'
import { createConsoleDiagnostics } from './client/console-diagnostics.js'
import { createLanWebProbe } from './client/lan-web.js'
import { hostcPageCookie } from './dsh-web-page.js'

declare global {
  interface Window {
    __ModuleLoader__: {
      load(input: { id: string; factory: (require: (id: string) => unknown) => unknown }): void
    }
    __DS_HARNESS_REMOTE_CLIENT_ACTIVE__?: boolean
  }
}

declare const DSH_REMOTE_CLIENT_MODULE_ID: string | undefined

const clientModuleId = typeof DSH_REMOTE_CLIENT_MODULE_ID === 'string'
  ? DSH_REMOTE_CLIENT_MODULE_ID
  : 'ds-harness-remote'
const controlRouteBackoffStepsMs = [1_000, 2_000, 5_000, 10_000, 30_000] as const
const tokenSyncIntervalMs = 5_000
const log = createClientLogger('client')

/** The subset of `@sdkwork/sdk-common` `AuthTokenManager` this module needs. */
interface AuthTokenManagerLike {
  getAccessToken(): string | undefined
  getAuthToken(): string | undefined
}

/** Optional event source published by the embedding SDKWork IAM runtime. */
interface IamAuthTokenSourceLike {
  onAuthToken?(listener: () => void): () => void
}

/** Optional server-projected login scope (tenant, organization, account). */
interface IamProfileSourceLike {
  profileSnapshot?(): {
    tenantId?: unknown
    organizationId?: unknown
    accountId?: unknown
  }
}

// Install before ModuleLoader activation: other plugins may fetch their roster
// as soon as their own apply() runs.
const isHostcTunnel = (() => {
  try {
    return document.cookie.split(';').some(cookie => cookie.trim() === hostcPageCookie)
  } catch {
    return false
  }
})()
const originalPluginFetch = window.fetch
const lanOrigin = window.location?.protocol === 'http:' && /^(?:[\d.]+|\[[0-9a-f:]+\])$/i.test(window.location.hostname)
const desktopWindow = window as Window & { __TAURI_INTERNALS__?: unknown; __TAURI__?: unknown; dshDesktop?: unknown }
const isDesktopShell = desktopWindow.__TAURI_INTERNALS__ !== undefined
  || desktopWindow.__TAURI__ !== undefined
  || desktopWindow.dshDesktop !== undefined
  || (typeof document !== 'undefined'
    && typeof document.documentElement?.hasAttribute === 'function'
    && document.documentElement.hasAttribute('data-windows-titlebar'))
let readyPluginSessions: (sessions: SessionsClientServiceLike) => void
const pluginSessions = new Promise<SessionsClientServiceLike>(resolve => { readyPluginSessions = resolve })
// HostC already proxies the Host's own bot API and blocks loopback control.
const pluginRouteFetch = !isHostcTunnel && typeof originalPluginFetch === 'function' && typeof document !== 'undefined'
  ? createPluginRouteFetch(originalPluginFetch.bind(window), document.baseURI, {
    beforeResponse: createPluginRouteCatalogGuard(() => pluginSessions),
    isLanWeb: createLanWebProbe(originalPluginFetch.bind(window), window.location, { desktop: isDesktopShell }),
  })
  : undefined
if (pluginRouteFetch !== undefined) window.fetch = pluginRouteFetch

function controlRouteUnavailableStatus(): RemoteStatus {
  return {
    mode: 'local',
    available: false,
    controlUnavailable: true,
    connected: false,
    transport: 'Disconnected',
    remoteFeatures: { commandList: false, terminal: false, codex: false, pluginRoute: false, cursor: false, antigravity: false, pi: false, opencode: false },
    hostAuthorizationAvailable: false,
  }
}

window.__ModuleLoader__.load({
  id: clientModuleId,
  factory: require => {
    const module = { exports: {} as Record<string, unknown> }
    const inject = ['connection', 'sessions']

    function apply(ctx: {
      connection: { rpc: { call(channel: string, endpoint: string, payload: unknown): Promise<ControlResult> }; reconnect?(): void }
      sessions: SessionsClientServiceLike
      get<T = unknown>(name: string): T | undefined
      effect(effect: () => (() => void), label: string): void
      inject(services: string[], callback: (ctx: {
        effect(effect: () => (() => void), label: string): void
        get<T = unknown>(name: string): T | undefined
      }) => void): void
    }): void {
      if (window.__DS_HARNESS_REMOTE_CLIENT_ACTIVE__) return
      window.__DS_HARNESS_REMOTE_CLIENT_ACTIVE__ = true
      log.info('client activated', { hostcTunnel: isHostcTunnel, lanOrigin, debug: log.enabled('debug') })
      readyPluginSessions(ctx.sessions)
      ctx.effect(() => () => { window.__DS_HARNESS_REMOTE_CLIENT_ACTIVE__ = false }, 'ds-harness-remote: client singleton')
      ctx.effect(() => () => {
        if (pluginRouteFetch !== undefined && window.fetch === pluginRouteFetch) window.fetch = originalPluginFetch
      }, 'ds-harness-remote: plugin route fetch')

      let controlRouteRetryAfter = 0
      let controlRouteBackoffIndex = 0
      const shareControlRead = coalesceControlReads()
      const sharedControlReadKey = (endpoint: string, payload: unknown): string | undefined => {
        if (endpoint !== 'status' && endpoint !== 'settings.get') return undefined
        if (payload === undefined) return endpoint
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
        return Object.keys(payload).length === 0 ? endpoint : undefined
      }
      const control = <T,>(endpoint: string, payload: unknown = {}): Promise<T> =>
        shareControlRead(sharedControlReadKey(endpoint, payload), async (): Promise<T> => {
          if (endpoint === 'status' && (isHostcTunnel || Date.now() < controlRouteRetryAfter)) {
            return controlRouteUnavailableStatus() as T
          }
          let result: ControlResult
          try {
            result = await ctx.connection.rpc.call(CONTROL_RPC_PREFIX, endpoint, payload)
            controlRouteRetryAfter = 0
            controlRouteBackoffIndex = 0
          } catch (reason) {
            if (!isMissingControlRoute(reason)) throw reason
            const delayMs = controlRouteBackoffStepsMs[Math.min(controlRouteBackoffIndex, controlRouteBackoffStepsMs.length - 1)]!
            controlRouteBackoffIndex += 1
            controlRouteRetryAfter = Date.now() + delayMs
            if (endpoint === 'status') return controlRouteUnavailableStatus() as T
            throw new ControlRouteUnavailableError('Remote control is unavailable.')
          }
          return unwrapControlResult(result, 'The Remote request failed.') as T
        })
      void require

      const statusFeed: StatusFeed<RemoteStatus> = isHostcTunnel
        ? { getSnapshot: () => undefined, subscribe: () => () => {}, close: () => {} }
        : createStatusFeed<RemoteStatus>({
          url: STATUS_STREAM_PATH.slice(1),
          readStatus: () => control<RemoteStatus>('status'),
          onFallback: reason => {
            log.warn('status event stream unavailable; polling status instead', {
              reason,
            })
          },
        })
      const hostLocale = ctx.get<CommandLocaleSource>('locale')
      if (!isHostcTunnel && hostLocale) {
        ctx.effect(() => followCodexLocale(hostLocale, statusFeed, locale => control('codex.commands.locale', { locale })),
          'ds-harness-remote: Codex command language')
      }
      ctx.inject(['fileUpload'], uploadContext => {
        const service = uploadContext.get<UploadService>('fileUpload')
        if (service === undefined || isHostcTunnel || typeof originalPluginFetch !== 'function') return
        uploadContext.effect(() => installRemoteUploadCarrier(service, statusFeed, originalPluginFetch.bind(window), document.baseURI),
          'ds-harness-remote: attachment upload carrier')
      })
      ctx.effect(() => () => statusFeed.close(), 'ds-harness-remote: status stream')
      ctx.effect(() => subscribeRemoteRecovery(statusFeed, () => {
        log.warn('page carrier recovered; reconnecting the Harness stream')
        ctx.connection.reconnect?.()
      }), 'ds-harness-remote: carrier recovery')

      // Connection diagnostics in the page console: WebSocket lifecycle, Host
      // status transitions, and the Host plugin log tail (Server control socket
      // and client-mode gateway events happen in the Host process). The mirror
      // is skipped on a HostC tunnel page, which blocks the loopback route.
      const diagnostics = createConsoleDiagnostics({
        log,
        page: window,
        readHostLogs: isHostcTunnel
          ? undefined
          : async () => unwrapControlResult<unknown>(
            await ctx.connection.rpc.call(CONTROL_RPC_PREFIX, 'settings.logs.get', { filter: 'all', limit: 100 }),
            'The Remote log request failed.',
          ),
      })
      ctx.effect(() => diagnostics.start(), 'ds-harness-remote: console diagnostics')
      ctx.effect(() => statusFeed.subscribe(status => diagnostics.observeStatus(status)), 'ds-harness-remote: console status diagnostics')

      let syncTokens: (() => void) | undefined
      // The ONE credential source: the embedding application's global SDKWork
      // TokenManager. `inject` is scoped, so a standalone install without IAM
      // still activates and simply never registers a device.
      ctx.inject(['sdkworkTokenManager'], tokenCtx => {
        const manager = tokenCtx.get<AuthTokenManagerLike>('sdkworkTokenManager')
        if (manager === undefined) {
          log.warn('sdkworkTokenManager unavailable; device registration waits')
          return
        }
        log.info('sdkworkTokenManager available')
        let lastKey = '\u0000'
        let pushing = false
        let pendingSync = false
        const readScope = (): string => {
          try {
            const profile = ctx.get<IamProfileSourceLike>('iam')?.profileSnapshot?.()
            if (profile === undefined) return ''
            const tenant = typeof profile.tenantId === 'string' ? profile.tenantId.trim() : ''
            const organization = typeof profile.organizationId === 'string' ? profile.organizationId.trim() : ''
            const account = typeof profile.accountId === 'string' ? profile.accountId.trim() : ''
            if (tenant.length === 0 && organization.length === 0 && account.length === 0) return ''
            return `${tenant}|${organization.length > 0 ? organization : '0'}|${account}`
          } catch {
            return ''
          }
        }
        const sync = async (): Promise<void> => {
          if (pushing) { pendingSync = true; return }
          pushing = true
          try {
            do {
              pendingSync = false
              const authToken = manager.getAuthToken?.()?.trim() ?? ''
              const accessToken = manager.getAccessToken?.()?.trim() ?? ''
              const scope = authToken.length > 0 && accessToken.length > 0 ? readScope() : ''
              const key = `${authToken}\n${accessToken}\n${scope}`
              if (key === lastKey) continue
              lastKey = key
              try {
                const tokens = authToken.length > 0 && accessToken.length > 0
                  ? { authToken, accessToken, ...(scope.length > 0 ? { scope } : {}) }
                  : undefined
                log.info('IAM session forwarding', {
                  authenticated: tokens !== undefined,
                  hasAuth: authToken.length > 0,
                  hasAccess: accessToken.length > 0,
                  hasScope: scope.length > 0,
                })
                await control('account.tokens.set', tokens ?? { clear: true })
                log.info('IAM session forwarded', { authenticated: tokens !== undefined })
              } catch (reason) {
                const policy = classifyIamForwardFailure(reason)
                if (policy.replaySnapshot) {
                  // The control route is not up yet (or a transient failure). Keep
                  // the sentinel so the next tick retries the same snapshot.
                  lastKey = '\u0000'
                  log.warn('IAM session forward failed; retrying', {
                    code: policy.code,
                    retryable: true,
                    retryInMs: tokenSyncIntervalMs,
                  })
                } else {
                  // A definitive rejection from the Host (e.g. `AUTH_INVALID` from
                  // the device authority, `details.retryable === false`) cannot
                  // become valid by replaying the same IAM token pair. Keep `lastKey`
                  // so this snapshot is not replayed until the embedding app's
                  // TokenManager actually rotates the session.
                  log.warn('IAM session forward rejected', { code: policy.code, retryable: false })
                }
              }
            } while (pendingSync)
          } finally {
            pushing = false
          }
        }
        const requestSync = (): void => { void sync() }
        syncTokens = requestSync
        void sync()
        const timer = setInterval(requestSync, tokenSyncIntervalMs)
        tokenCtx.effect(() => () => {
          if (syncTokens === requestSync) syncTokens = undefined
          clearInterval(timer)
        }, 'ds-harness-remote: SDKWork IAM session sync')
      })
      // IAM publishes credential-change events without exposing them on the
      // generic AuthTokenManager, so follow them when present and keep the
      // polling fallback for hosts that publish only TokenManager.
      ctx.inject(['iam'], iamCtx => {
        const iam = iamCtx.get<IamAuthTokenSourceLike>('iam')
        const onAuthToken = iam?.onAuthToken?.bind(iam)
        if (onAuthToken === undefined) return
        iamCtx.effect(() => onAuthToken(() => { syncTokens?.() }), 'ds-harness-remote: IAM session events')
      })
    }

    module.exports.apply = apply
    module.exports.inject = inject
    return module.exports
  },
})

function isMissingControlRoute(reason: unknown): boolean {
  return reason instanceof Error
    && reason.message.startsWith(`transport failure for ${CONTROL_RPC_PREFIX}/`)
    && (reason.message.endsWith(': HTTP 404') || reason.message.endsWith(': HTTP 405'))
}
