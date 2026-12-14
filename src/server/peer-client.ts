/**
 * The main machine's side of delegation: who this machine may hand work to,
 * and the one call that reaches them.
 *
 * Each kanna.sh account has one main machine, and only it delegates. Every
 * call goes through kanna.sh (`POST {controlUrl}/peer/<subdomain>/tools/<tool>`
 * with this machine's token), which checks the caller is main and forwards to
 * the worker with the worker's proxy secret. This machine never talks to a
 * worker directly and holds no credential of one. The worker's half is
 * `peer-handler.ts`; the turn that uses these calls is `peer-turn.ts`.
 */

import {
  CLOUD_PEER_BAD_ANSWER,
  CLOUD_PEER_NOT_MAIN,
  type CloudMachineSummary,
  type CloudPeerWsEndpointResponse,
} from "../shared/cloud-api"
import type { FleetCache } from "./cloud/fleet"
import type { CloudIdentity } from "./cloud/identity"
import { readCapped } from "./read-capped"

/**
 * Longer than a control-plane call's deadline (`CONTROL_PLANE_REQUEST_TIMEOUT_MS`):
 * a dev-box paused for idleness wakes on this request, and that takes a while.
 */
const PEER_REQUEST_TIMEOUT_MS = 60_000

/**
 * The most of a worker's answer that is read. A worker is the less trusted
 * side and its answer is parsed whole, so it is bounded as it arrives. The
 * largest honest answer is a `read_chat` page: 50k characters of text plus
 * summaries, far under this.
 */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024
/**
 * An error carries a sentence, and the socket endpoint a token. Past this an
 * error's words are dropped, and the status still says what happened.
 */
const MAX_ERROR_BYTES = 64 * 1024

/** Hosts a plain `ws:` socket may go to, when the control plane is plain HTTP on one too. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"])
/**
 * The body field that carries a writing call's key: one per call, the same on
 * every retry of it, so a worker that already ran the call answers again
 * instead of running it twice (`peer-handler.ts`). It rides in the body
 * because that is all of a request kanna.sh's forward route passes on; a
 * header would be dropped. It is not a tool input: the worker takes it out
 * before the tool's schema sees the rest.
 */
export const PEER_CALL_KEY_FIELD = "peerCallKey"

export const NOT_MAIN_ERROR = "Only this account's main machine can delegate. Change it at kanna.sh/fleet."
export const FLEET_UNAVAILABLE_ERROR = "kanna.sh could not be reached, so this machine cannot tell which machines it can delegate to. Try again in a moment."

/**
 * A peer call that failed. `final` says a retry cannot help: kanna.sh or the
 * worker refused it (a 4xx, mostly). Anything else (most 5xx, the network, a
 * timeout) may pass, so the caller backs off and tries again.
 */
export class PeerCallError extends Error {
  readonly final: boolean
  readonly status?: number

  constructor(message: string, options: { final: boolean; status?: number }) {
    super(message)
    this.name = "PeerCallError"
    this.final = options.final
    this.status = options.status
  }
}

export interface PeerFleet {
  /** This machine is the account's main one, so it may delegate. */
  isMain: boolean
  /** The other machines that serve the peer tools: where work can be sent. */
  targets: CloudMachineSummary[]
  /**
   * kanna.sh could not be asked and no earlier answer was kept, so `isMain`
   * is false for want of knowing, not because another machine is main.
   */
  unavailable?: true
}

export interface PeerClient {
  /** This machine's name on the account, as kanna.sh gives it to the machines it calls. Null while unpaired. */
  self(): string | null
  fleet(): Promise<PeerFleet>
  /** Runs one chat tool on another machine and returns its result. Throws `PeerCallError`. */
  callPeer(subdomain: string, tool: string, input: unknown, options?: { signal?: AbortSignal }): Promise<unknown>
  /**
   * A connect token for a read-only socket on another machine, and the URL
   * to use it on. Throws `PeerCallError`, final when the answer is not one
   * this machine will dial (see `checkSocketEndpoint`).
   */
  peerSocketEndpoint(subdomain: string, options?: { signal?: AbortSignal }): Promise<CloudPeerWsEndpointResponse>
}

export interface PeerClientDeps {
  /** A getter, because pairing can attach an identity after boot without a restart. */
  identity: () => CloudIdentity | null
  fleet: FleetCache
  fetchImpl?: typeof fetch
  requestTimeoutMs?: number
}

async function readError(response: Response) {
  try {
    const bytes = await readCapped(response.body, MAX_ERROR_BYTES)
    if (!bytes) return { message: null, code: null }
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as { error?: unknown; code?: unknown }
    return {
      message: typeof payload.error === "string" && payload.error ? payload.error : null,
      code: typeof payload.code === "string" ? payload.code : null,
    }
  } catch {
    return { message: null, code: null }
  }
}

function isLoopbackHttp(url: string) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

/**
 * The endpoint answer, if this machine will dial it. kanna.sh built the URL
 * from the target's own origin; this is the check that a control plane
 * gone wrong cannot point this machine at a plain socket, another path, or
 * a token that is not bound to it. The socket is `wss:`, or `ws:` only
 * when the control plane is itself plain HTTP on this machine (a local test
 * or dev setup), so nothing reachable from outside is dialled unencrypted.
 */
function checkSocketEndpoint(value: unknown, identity: CloudIdentity): CloudPeerWsEndpointResponse | null {
  if (!value || typeof value !== "object") return null
  const answer = value as Partial<CloudPeerWsEndpointResponse>
  if (answer.peerCaller !== identity.subdomain) return null
  if (typeof answer.connectToken !== "string" || !answer.connectToken) return null
  if (typeof answer.expiresInMs !== "number" || !Number.isFinite(answer.expiresInMs) || answer.expiresInMs <= 0) return null
  if (typeof answer.wsUrl !== "string") return null
  let url: URL
  try {
    url = new URL(answer.wsUrl)
  } catch {
    return null
  }
  const secure = url.protocol === "wss:"
  const local = url.protocol === "ws:" && isLoopbackHttp(identity.controlUrl) && LOOPBACK_HOSTS.has(url.hostname)
  if (!(secure || local) || url.pathname !== "/ws" || url.search || url.username || url.password) return null
  return { wsUrl: answer.wsUrl, connectToken: answer.connectToken, expiresInMs: answer.expiresInMs, peerCaller: answer.peerCaller }
}

export function createPeerClient(deps: PeerClientDeps): PeerClient {
  const fetchImpl = deps.fetchImpl ?? fetch
  const requestTimeoutMs = deps.requestTimeoutMs ?? PEER_REQUEST_TIMEOUT_MS

  /**
   * One POST to the control plane's peer routes, answered with the parsed
   * body. Every failure is a `PeerCallError`, `final` when a retry cannot help.
   */
  async function post(identity: CloudIdentity, subdomain: string, path: string, body: unknown, options?: { signal?: AbortSignal }, limit = MAX_ANSWER_BYTES) {
    const timeout = AbortSignal.timeout(requestTimeoutMs)
    const signal = options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout
    // A deadline or a stop, at any point of the exchange, said as such: a
    // body cut off by one is not a worker that answered badly.
    const interrupted = (error: unknown) => new PeerCallError(
      timeout.aborted && !options?.signal?.aborted
        ? `${subdomain} did not answer within ${requestTimeoutMs / 1000}s`
        : `Could not reach ${subdomain}: ${error instanceof Error ? error.message : String(error)}`,
      { final: false },
    )
    let response: Response
    try {
      response = await fetchImpl(`${identity.controlUrl}/peer/${encodeURIComponent(subdomain)}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${identity.machineToken}` },
        body: JSON.stringify(body ?? {}),
        // Never followed: the request carries this machine's token, and
        // kanna.sh answers a call itself or forwards it, with no redirect.
        redirect: "manual",
        signal,
      })
    } catch (error) {
      throw interrupted(error)
    }
    if (response.ok) {
      let bytes: Uint8Array | null
      try {
        bytes = await readCapped(response.body, limit)
      } catch (error) {
        throw interrupted(error)
      }
      // The same call gets the same answer, so a retry would only fetch it again.
      if (!bytes) throw new PeerCallError(`${subdomain} sent an answer over ${Math.round(limit / 1024)} KiB`, { final: true, status: response.status })
      try {
        return JSON.parse(new TextDecoder().decode(bytes)) as unknown
      } catch {
        throw new PeerCallError(`${subdomain} sent an answer that is not JSON`, { final: false, status: response.status })
      }
    }
    const { message, code } = await readError(response)
    if (response.status === 403 && code === CLOUD_PEER_NOT_MAIN) {
      // The cached list still names this machine main. Dropped, so the next
      // `get_context` stops offering machines at once instead of in 15 s.
      deps.fleet.invalidate()
      throw new PeerCallError(NOT_MAIN_ERROR, { final: true, status: 403 })
    }
    // A 5xx may pass: the worker is offline, asleep or restarting (503), or
    // something between is (a 502 from an edge). Not kanna.sh's own 502 for
    // an answer it would not pass on, which says so with its code: the
    // worker tried to redirect the call, and that will not change.
    const final = response.status < 500 || (response.status === 502 && code === CLOUD_PEER_BAD_ANSWER)
    throw new PeerCallError(
      message ?? (response.status === 404
        ? `${subdomain} is not a machine this one can delegate to, or the chat there is gone.`
        : `${subdomain} answered ${response.status}`),
      { final, status: response.status },
    )
  }

  return {
    self: () => deps.identity()?.subdomain ?? null,

    async fleet() {
      const identity = deps.identity()
      if (!identity) return { isMain: false, targets: [] }
      const { self, machines, unavailable } = await deps.fleet.get(identity)
      if (unavailable) return { isMain: false, targets: [], unavailable }
      // kanna.sh says who is main; this machine keeps no copy to go stale.
      // An older control plane sends no `main`, so nothing delegates.
      const isMain = machines.some((machine) => machine.subdomain === self && machine.main === true)
      return {
        isMain,
        targets: isMain
          ? machines.filter((machine) => machine.subdomain !== self && (machine.peerApi ?? 0) >= 1)
          : [],
      }
    },

    async callPeer(subdomain, tool, input, options) {
      const identity = deps.identity()
      if (!identity) throw new PeerCallError("This machine is not paired with kanna.sh.", { final: true })
      return post(identity, subdomain, `tools/${encodeURIComponent(tool)}`, input, options)
    },

    async peerSocketEndpoint(subdomain, options) {
      const identity = deps.identity()
      if (!identity) throw new PeerCallError("This machine is not paired with kanna.sh.", { final: true })
      const answer = checkSocketEndpoint(await post(identity, subdomain, "ws-endpoint", {}, options, MAX_ERROR_BYTES), identity)
      if (!answer) {
        throw new PeerCallError(`kanna.sh did not hand over a read-only socket for ${subdomain}, so none is opened.`, { final: true })
      }
      return answer
    },
  }
}
