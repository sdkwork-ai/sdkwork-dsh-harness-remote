import type { ControlResult } from './types.js'

export class ControlRouteUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ControlRouteUnavailableError'
  }
}

/** Preserve domain errors across the loopback RPC envelope for auth recovery. */
export function unwrapControlResult<T>(result: ControlResult<T>, fallbackMessage: string): T {
  if (!result.ok) {
    const remoteCode = result.error?.details?.remoteCode
    throw Object.assign(new Error(result.error?.message ?? fallbackMessage), {
      code: typeof remoteCode === 'string' ? remoteCode : result.error?.code,
      details: result.error?.details,
    })
  }
  return result.value as T
}

export function isNonRetryableControlError(reason: unknown): boolean {
  if (typeof reason !== 'object' || reason === null || !('details' in reason)) return false
  const details = (reason as { details?: unknown }).details
  return typeof details === 'object' && details !== null && (details as { retryable?: unknown }).retryable === false
}

/** Decision for a failed IAM session hand-off to the Host control route. */
export interface IamForwardFailurePolicy {
  code: string
  retryable: boolean
  /** Whether the same token snapshot should be replayed on the next tick. */
  replaySnapshot: boolean
}

/**
 * A definitive rejection from the Host (e.g. `AUTH_INVALID` from the device
 * authority, `details.retryable === false`) cannot become valid by replaying
 * the same IAM token pair. Only a fresh token snapshot from the embedding app's
 * TokenManager is worth another attempt. Transient control-route failures and
 * unclassified errors still replay the same snapshot on the next tick.
 */
export function classifyIamForwardFailure(reason: unknown): IamForwardFailurePolicy {
  const code = reason instanceof Error && 'code' in reason && typeof reason.code === 'string'
    ? reason.code
    : reason instanceof ControlRouteUnavailableError ? 'CONTROL_ROUTE_UNAVAILABLE' : 'UNKNOWN'
  const retryable = !isNonRetryableControlError(reason)
  return { code, retryable, replaySnapshot: retryable }
}

/** Share one in-flight promise per key and forget it once settled. */
export function coalesceControlReads(): <T>(key: string | undefined, run: () => Promise<T>) => Promise<T> {
  const inFlight = new Map<string, Promise<unknown>>()
  return <T>(key: string | undefined, run: () => Promise<T>): Promise<T> => {
    // An unkeyed call may mutate both settings and status. Detach earlier
    // reads now, and detach any reads started during the write when it settles.
    if (key === undefined) {
      inFlight.clear()
      return run().finally(() => inFlight.clear())
    }
    const existing = inFlight.get(key)
    if (existing !== undefined) return existing as Promise<T>
    const request = run()
    inFlight.set(key, request)
    const clear = (): void => {
      if (inFlight.get(key) === request) inFlight.delete(key)
    }
    void request.then(clear, clear)
    return request
  }
}
