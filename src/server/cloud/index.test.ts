import { PEER_API_VERSION } from "../../shared/cloud-api"
import { describe, expect, test } from "bun:test"
import { DEFAULT_CLOUD_CONTROL_URL, type CloudHeartbeatRequest } from "../../shared/cloud-api"
import type { CloudApiClient } from "./api-client"
import type { CloudIdentity } from "./identity"
import { createCloudRuntime } from "./index"

const DIRECT_IDENTITY: CloudIdentity = {
  controlUrl: DEFAULT_CLOUD_CONTROL_URL,
  machineToken: "machine-token",
  proxySecret: "proxy-secret",
  subdomain: "my-box",
  appOrigin: "https://my-box.kanna.sh",
  tunnelToken: "",
  tunnelHost: "3210-sbx123.e2b.app",
  enabled: true,
  mode: "direct",
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out")
    await Bun.sleep(2)
  }
}

describe("createCloudRuntime direct mode", () => {
  test("start() runs the heartbeat loop, never a tunnel connector; stop() marks offline", async () => {
    const heartbeats: CloudHeartbeatRequest[] = []
    let offlines = 0
    const apiClient: CloudApiClient = {
      controlUrl: DEFAULT_CLOUD_CONTROL_URL,
      pair: async () => {
        throw new Error("not used")
      },
      requestDeviceCode: async () => {
        throw new Error("not used")
      },
      pollDeviceCode: async () => {
        throw new Error("not used")
      },
      heartbeat: async (_token, update) => {
        heartbeats.push(update)
      },
      markOffline: async () => {
        offlines += 1
      },
      removeMachine: async () => {},
    }

    const runtime = createCloudRuntime(DIRECT_IDENTITY, {
      apiClient,
      supervisorDeps: {
        startTunnelImpl: () => {
          throw new Error("direct mode must not start a tunnel connector")
        },
      },
      heartbeatDeps: { sleepImpl: () => new Promise(() => {}) },
    })

    const ups: string[] = []
    runtime.start({ localUrl: "http://localhost:3210", onTunnelUp: (kind) => ups.push(kind) })
    await waitFor(() => heartbeats.length === 1)
    expect(heartbeats[0]).toEqual({ localUrl: "http://localhost:3210", peerApi: PEER_API_VERSION })
    expect(ups).toEqual(["started"])

    // Idempotent start.
    runtime.start({ localUrl: "http://localhost:3210" })
    expect(heartbeats.length).toBe(1)

    await runtime.stop()
    expect(offlines).toBe(1)
  })
})

describe("createCloudRuntime tunnel mode", () => {
  test("start() twice runs one supervisor with one connector; stop() stops it and marks offline", async () => {
    let offlines = 0
    const starts: number[] = []
    const stops: number[] = []
    const apiClient: CloudApiClient = {
      controlUrl: DEFAULT_CLOUD_CONTROL_URL,
      pair: async () => {
        throw new Error("not used")
      },
      requestDeviceCode: async () => {
        throw new Error("not used")
      },
      pollDeviceCode: async () => {
        throw new Error("not used")
      },
      heartbeat: async () => {},
      markOffline: async () => {
        offlines += 1
      },
      removeMachine: async () => {},
    }

    const runtime = createCloudRuntime({ ...DIRECT_IDENTITY, mode: undefined, tunnelToken: "connector-token" }, {
      apiClient,
      supervisorDeps: {
        startTunnelImpl: async () => {
          const index = starts.length
          starts.push(index)
          return { publicUrl: null, stop: () => stops.push(index) }
        },
        sleepImpl: () => new Promise(() => {}),
      },
    })

    runtime.start({ localUrl: "http://localhost:3210" })
    runtime.start({ localUrl: "http://localhost:3210" })
    await waitFor(() => starts.length === 1)
    await Bun.sleep(10)
    expect(starts).toEqual([0])

    await runtime.stop()
    expect(stops).toEqual([0])
    expect(offlines).toBe(1)
  })
})

describe("createCloudRuntime: the tunnel host a heartbeat names", () => {
  function runtimeAnswering(tunnelHost: string, identity: CloudIdentity) {
    const saved: Array<{ machineToken: string; tunnelHost: string }> = []
    const logs: string[] = []
    let beats = 0
    const apiClient: CloudApiClient = {
      controlUrl: DEFAULT_CLOUD_CONTROL_URL,
      pair: async () => {
        throw new Error("not used")
      },
      requestDeviceCode: async () => {
        throw new Error("not used")
      },
      pollDeviceCode: async () => {
        throw new Error("not used")
      },
      heartbeat: async () => {
        beats += 1
        return { ok: true, tunnelHost }
      },
      markOffline: async () => {},
      removeMachine: async () => {},
    }
    const runtime = createCloudRuntime(identity, {
      apiClient,
      supervisorDeps: {
        startTunnelImpl: async () => ({ publicUrl: null, stop: () => {} }),
        sleepImpl: () => new Promise(() => {}),
      },
      saveTunnelHost: async (args) => {
        saved.push(args)
      },
    })
    runtime.start({ localUrl: "http://localhost:3210", log: (line) => logs.push(line) })
    return { runtime, saved, logs, beats: () => beats }
  }

  const TUNNEL_IDENTITY: CloudIdentity = {
    ...DIRECT_IDENTITY,
    mode: undefined,
    tunnelToken: "connector-token",
    tunnelHost: "tun-m1.kanna.sh",
  }

  test("a new host is adopted on the shared identity and saved for the next launch", async () => {
    const identity = { ...TUNNEL_IDENTITY }
    const { runtime, saved, logs } = runtimeAnswering("TUN-m1.Kanna-Tunnel.com", identity)
    await waitFor(() => saved.length === 1)
    expect(identity.tunnelHost).toBe("tun-m1.kanna-tunnel.com")
    expect(runtime.identity.tunnelHost).toBe("tun-m1.kanna-tunnel.com")
    expect(saved).toEqual([{ machineToken: "machine-token", tunnelHost: "tun-m1.kanna-tunnel.com" }])
    expect(logs.some((line) => line.includes("tunnel host is now tun-m1.kanna-tunnel.com (was tun-m1.kanna.sh)"))).toBe(true)
    await runtime.stop()
  })

  test("the same host, or something that is not a hostname, changes nothing", async () => {
    for (const answer of ["tun-m1.kanna.sh", "https://evil.example/x", "evil.example:443", "", "user@evil.example"]) {
      const identity = { ...TUNNEL_IDENTITY }
      const { runtime, saved, beats } = runtimeAnswering(answer, identity)
      await waitFor(() => beats() === 1)
      await Bun.sleep(5)
      expect(identity.tunnelHost, answer).toBe("tun-m1.kanna.sh")
      expect(saved, answer).toEqual([])
      await runtime.stop()
    }
  })
})
