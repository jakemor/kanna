/**
 * The Fleet (the account's machines) for this machine's own UI:
 * `GET /api/cloud/fleet` on localhost, for the sidebar's picker and Kanna for
 * Mac's Fleet menu. Neither has a kanna.sh session there, so the machine asks
 * the control plane with its own credentials (`GET {controlUrl}/fleet`).
 *
 * Kept outside CloudApiClient on purpose: it's the one call a UI drives, so
 * it caches, and every fake client in the tests stays as it is.
 */

import type { CloudFleetResponse, CloudLocalFleetResponse } from "../../shared/cloud-api"
import { CONTROL_PLANE_REQUEST_TIMEOUT_MS } from "./api-client"
import type { CloudIdentity } from "./identity"

/** The picker and the Mac app each poll; kanna.sh sees one call per window. */
const FLEET_CACHE_MS = 15_000
/**
 * After a failed fetch, how long the last good list is served before kanna.sh
 * is asked again. Short: the list is only being kept because of the blip, and
 * a whole cache window would hold delegation on it for 15 s more.
 */
const FLEET_RETRY_MS = 2_000

/**
 * The list, or, when kanna.sh could not be asked and nothing was cached, this
 * machine alone with `unavailable` set. "Not main" and "could not tell" look
 * the same as an empty list, and need different words (peer-client.ts).
 */
export type FleetResult = CloudLocalFleetResponse & { unavailable?: true }

export interface FleetCache {
  get(identity: CloudIdentity | null): Promise<FleetResult>
  /**
   * Drops the cached list, so the next `get` asks kanna.sh. For when a call
   * there shows the list is stale: the main machine changed (peer-client.ts).
   */
  invalidate(): void
}

export function createFleetCache(deps: { fetchImpl?: typeof fetch; now?: () => number } = {}): FleetCache {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? Date.now
  /** Served without asking again until `until`. */
  let cached: { token: string; until: number; value: CloudLocalFleetResponse } | null = null
  /** One fetch at a time per machine token: a re-pair gets its own. */
  let inflight: { token: string; promise: Promise<FleetResult> } | null = null
  /**
   * Bumped by `invalidate`. A fetch writes back only if the generation it
   * started in still holds, so a list asked for before main changed cannot
   * land after the change was noticed.
   */
  let generation = 0

  async function load(identity: CloudIdentity): Promise<CloudLocalFleetResponse | null> {
    try {
      const response = await fetchImpl(`${identity.controlUrl}/fleet`, {
        headers: { Authorization: `Bearer ${identity.machineToken}`, Accept: "application/json" },
        // Bun's fetch has no deadline of its own, and `get_context` waits on
        // this list now, so a kanna.sh that never answers must not hold it.
        signal: AbortSignal.timeout(CONTROL_PLANE_REQUEST_TIMEOUT_MS),
      })
      if (!response.ok) return null
      const payload = await response.json() as CloudFleetResponse
      if (!Array.isArray(payload.machines)) return null
      return { self: payload.self ?? identity.subdomain, machines: payload.machines }
    } catch {
      return null
    }
  }

  return {
    async get(identity) {
      if (!identity) return { self: null, machines: [] }
      const token = identity.machineToken
      if (cached && cached.token === token && now() < cached.until) return cached.value
      if (inflight?.token === token) return inflight.promise
      const started = generation
      const promise = load(identity).then((value): FleetResult => {
        const current = started === generation
        if (value) {
          if (current) cached = { token, until: now() + FLEET_CACHE_MS, value }
          return value
        }
        // Failed. The last good list for this token is truer than an empty
        // one, so it stays, to be asked about again soon. With none, this
        // machine alone, marked as a guess, and not kept.
        if (current && cached?.token === token) {
          cached.until = now() + FLEET_RETRY_MS
          return cached.value
        }
        return { self: identity.subdomain, machines: [], unavailable: true }
      }).finally(() => {
        if (inflight?.promise === promise) inflight = null
      })
      inflight = { token, promise }
      return promise
    },
    invalidate() {
      generation += 1
      cached = null
      inflight = null
    },
  }
}
