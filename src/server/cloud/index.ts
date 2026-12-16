/**
 * Cloud runtime shell: created in the CLI *before* the server starts (so the
 * request guard and ws-endpoint route are live from the first request), then
 * `start()`ed with the server's local URL to bring the tunnel up.
 */

import { createCloudApiClient, type CloudApiClient } from "./api-client"
import { createConnectTokenManager, type ConnectTokenManager } from "./connect-token"
import {
  startCloudHeartbeatLoop,
  type CloudHeartbeatLoop,
  type HeartbeatLoopDeps,
} from "./heartbeat-loop"
import { normalizeTunnelHost, updateStoredTunnelHost, type CloudIdentity } from "./identity"
import {
  startCloudTunnelSupervisor,
  type CloudTunnelSupervisor,
  type TunnelSupervisorDeps,
} from "./tunnel-supervisor"

export interface CloudRuntime {
  identity: CloudIdentity
  connectTokens: ConnectTokenManager
  start(args: {
    localUrl: string
    log?: (message: string) => void
    warn?: (message: string) => void
    onTunnelUp?: (kind: "started" | "recovered") => void
  }): void
  /**
   * Stops the tunnel and best-effort tells the control plane we're offline
   * (so the dashboard/proxy flip immediately instead of waiting out the
   * heartbeat window). Resolves within ~2s even if the control plane is
   * unreachable.
   */
  stop(): Promise<void>
}

export interface CloudRuntimeDeps {
  apiClient?: CloudApiClient
  supervisorDeps?: TunnelSupervisorDeps
  heartbeatDeps?: HeartbeatLoopDeps
  /** Saves an adopted tunnel host to cloud.json (updateStoredTunnelHost). */
  saveTunnelHost?: (args: { machineToken: string; tunnelHost: string }) => Promise<unknown>
}

export function createCloudRuntime(
  identity: CloudIdentity,
  deps: CloudRuntimeDeps = {},
): CloudRuntime {
  const apiClient = deps.apiClient ?? createCloudApiClient({ controlUrl: identity.controlUrl })
  const connectTokens = createConnectTokenManager()
  let supervisor: CloudTunnelSupervisor | null = null
  let heartbeatLoop: CloudHeartbeatLoop | null = null
  const saveTunnelHost = deps.saveTunnelHost ?? ((args) => updateStoredTunnelHost(args))

  /**
   * The control plane's word on where this machine's tunnel is reached, from
   * a heartbeat. Machine tunnels moved from tun-<id>.kanna.sh to
   * tun-<id>.kanna-tunnel.com, and a machine paired before keeps the old
   * host in cloud.json until told. The identity is shared with the server,
   * so the ws-endpoint's wsUrl and the supervisor's health check follow at
   * once; the file is updated so the next launch starts there too.
   */
  function adoptTunnelHost(value: string, log: (message: string) => void, warn: (message: string) => void) {
    const tunnelHost = normalizeTunnelHost(value)
    if (!tunnelHost || tunnelHost === identity.tunnelHost) return
    log(`cloud: tunnel host is now ${tunnelHost} (was ${identity.tunnelHost})`)
    identity.tunnelHost = tunnelHost
    saveTunnelHost({ machineToken: identity.machineToken, tunnelHost }).catch((error) =>
      warn(`cloud: could not save the new tunnel host to cloud.json: ${error instanceof Error ? error.message : String(error)}`))
  }

  return {
    identity,
    connectTokens,

    start(args) {
      if (supervisor || heartbeatLoop) return
      if (identity.mode === "direct") {
        // Dev-box (E2B): the proxy reaches us via our public sandbox URL — no
        // connector to run, just keep the control plane's liveness fresh.
        heartbeatLoop = startCloudHeartbeatLoop({
          localUrl: args.localUrl,
          identity,
          apiClient,
          log: args.log,
          warn: args.warn,
          onUp: args.onTunnelUp,
          deps: deps.heartbeatDeps,
        })
        return
      }
      const log = args.log ?? (() => {})
      const warn = args.warn ?? log
      supervisor = startCloudTunnelSupervisor({
        localUrl: args.localUrl,
        identity,
        apiClient,
        log: args.log,
        warn: args.warn,
        onTunnelUp: args.onTunnelUp,
        onTunnelHost: (host) => adoptTunnelHost(host, log, warn),
        deps: deps.supervisorDeps,
      })
    },

    async stop() {
      const wasRunning = supervisor !== null || heartbeatLoop !== null
      supervisor?.stop()
      supervisor = null
      heartbeatLoop?.stop()
      heartbeatLoop = null

      if (wasRunning) {
        // Graceful offline signal, capped so shutdown never hangs on it.
        await Promise.race([
          apiClient.markOffline(identity.machineToken).catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ])
      }
    },
  }
}
