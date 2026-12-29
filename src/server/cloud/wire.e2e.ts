/**
 * Cross-repo wire e2e: the full kanna ↔ kanna-site pairing contract over
 * real HTTP (v2 — named tunnels), with zero production-code test seams.
 *
 *   kanna-site worker (built, under Miniflare via its test harness bridge)
 *     ⇅ real /api/cloud/{pair,heartbeat,offline,machine} + subdomain proxying
 *     → fake Cloudflare API (records tunnel/DNS lifecycle)
 *   real kanna server (startKannaServer + CloudRuntime)
 *     with a DI'd connector (named tunnels connect, they don't mint URLs)
 *
 * Flow: seeded account session → add machine (provisions tunnel + DNS via
 * the fake CF API) → machine pairs with the real api-client (gets connector
 * token + permanent tunnel host) → supervisor connects + heartbeats →
 * browser fetches the app THROUGH the proxy → ws-endpoint (static tunnel WS
 * URL) → direct WebSocket → sidebar snapshot → lockdown → a dev-box boots →
 * delegation from the tunnel machine (the account's main) to the dev-box,
 * secrets across the two included → unpair (CF cleanup).
 *
 * Run with `bun run test:cloud`. Requires ../kanna-site with node_modules
 * and a `bun run build` (dist/kanna_site + dist/client) plus kanna's own
 * dist/client.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Subprocess } from "bun"
import {
  CLOUD_PEER_NOT_MAIN,
  CLOUD_PEER_TOOLS_PATH,
  PEER_API_VERSION,
  PEER_CALLER_HEADER,
  PROXY_AUTH_HEADER,
  type CloudFleetResponse,
  type CloudWsEndpointResponse,
} from "../../shared/cloud-api"
import { FakeCodex } from "../__fixtures__/peer-machines"
import { EventStore } from "../event-store"
import { createPeerClient, NOT_MAIN_ERROR, PEER_CALL_KEY_FIELD, PeerCallError } from "../peer-client"
import { peerKeyedId, peerLinkChatId } from "../peer-handler"
import { parsePeerSessionToken } from "../peer-turn"
import { runCaptured, runSecretCli } from "../secret-cli"
import { EncryptedFileSecretStore } from "../secret-store"
import { SecretsService } from "../secrets"
import { startKannaServer } from "../server"
import { createCloudApiClient } from "./api-client"
import { createFleetCache } from "./fleet"
import { normalizeCloudIdentity, type CloudIdentity } from "./identity"
import { createCloudRuntime, type CloudRuntime } from "./index"

const KANNA_ROOT = path.resolve(import.meta.dir, "..", "..", "..")
const SITE_ROOT = path.resolve(KANNA_ROOT, "..", "kanna-site")
const SESSION_TOKEN = "wire-e2e-session-token"
const GITHUB_LOGIN = "wiretest"
const SUBDOMAIN = `${GITHUB_LOGIN}-mbp`
const KANNA_PORT = 4372
/** Second real kanna server: the dev-box (direct mode, no connector). */
const DEVBOX_SUBDOMAIN = `${GITHUB_LOGIN}-box`
const DEVBOX_KANNA_PORT = 4373
/** Claimed through the device-code flow (machine-initiated pairing). */
const CLAIM_SUBDOMAIN = `${GITHUB_LOGIN}-air`

const missing = [
  !existsSync(path.join(SITE_ROOT, "package.json")) && "../kanna-site checkout",
  !existsSync(path.join(SITE_ROOT, "node_modules", "miniflare")) && "../kanna-site node_modules (run `bun install`)",
  !existsSync(path.join(SITE_ROOT, "dist", "kanna_site", "index.js")) && "../kanna-site build (run `bun run build`)",
  !existsSync(path.join(KANNA_ROOT, "dist", "client", "index.html")) && "kanna client build (run `bun run build`)",
].filter((value): value is string => Boolean(value))

let harness: Subprocess<"ignore", "pipe", "inherit"> | null = null
let controlBase = ""
let kannaStop: (() => Promise<void>) | null = null
let kannaLocalUrl = ""
let cloudRuntime: CloudRuntime | null = null
let identity: CloudIdentity | null = null
let dataDir = ""

// Dev-box side (second real kanna server, direct mode).
let devboxStop: (() => Promise<void>) | null = null
let devboxRuntime: CloudRuntime | null = null
let devboxIdentity: CloudIdentity | null = null
let devboxDataDir = ""
/** A project on the dev-box, for the main machine to start a chat in. */
let devboxProjectDir = ""
let devboxProjectId = ""
/** The dev-box's Codex: its turns stay open, so a delegated chat starts with no CLI and no model call. */
const devboxCodex = new FakeCodex()
/** The tunnel machine's Codex, the same stand-in: a chat there needs a turn to call a tool from. */
const mainCodex = new FakeCodex()
/** The tunnel machine's store, for a project and a chat to delegate from. */
let mainStore: EventStore | null = null
let mainProjectDir = ""
/**
 * Each machine's secrets, in a file store under its data dir: the real
 * service with no keychain of the machine running the tests in it.
 */
let mainSecrets: SecretsService | null = null
let devboxSecrets: SecretsService | null = null

/**
 * Stands where E2B's ingress does, between kanna-site and the dev-box's
 * server, and keeps every peer call that passes: the body kanna-site sent on
 * and the answer it was given back. What the forward route carried, both ways.
 */
const DEVBOX_INGRESS_PORT = 4377
const forwarded: Array<{ tool: string; request: string; answer: string }> = []
let devboxIngress: ReturnType<typeof Bun.serve> | null = null

/** WebSockets the ingress carried to the dev-box, by the path and query they asked for. */
const ingressSockets: string[] = []

interface IngressSocket {
  target: string
  origin: string | null
  backend?: WebSocket
  queued: Array<string | Buffer>
}

function startDevboxIngress() {
  devboxIngress = Bun.serve<IngressSocket>({
    hostname: "127.0.0.1",
    port: DEVBOX_INGRESS_PORT,
    // As E2B's does: a WebSocket goes on to the sandbox's server under the
    // sandbox's Host, frames and close codes passed through both ways.
    websocket: {
      open(socket) {
        const backend = new WebSocket(`ws://127.0.0.1:${DEVBOX_KANNA_PORT}${socket.data.target}`, {
          headers: { host: devboxIdentity!.tunnelHost, ...(socket.data.origin ? { origin: socket.data.origin } : {}) },
        } as unknown as string[])
        socket.data.backend = backend
        backend.addEventListener("open", () => {
          for (const frame of socket.data.queued.splice(0)) backend.send(frame)
        })
        backend.addEventListener("message", (event) => socket.send(event.data as string))
        backend.addEventListener("close", (event) => socket.close(event.code === 1005 || event.code === 1006 ? 1011 : event.code, event.reason))
      },
      message(socket, message) {
        const backend = socket.data.backend
        if (backend?.readyState === WebSocket.OPEN) backend.send(message)
        else socket.data.queued.push(message)
      },
      close(socket, code, reason) {
        socket.data.backend?.close(code === 1005 || code === 1006 ? 1000 : code, reason)
      },
    },
    async fetch(req, server) {
      const url = new URL(req.url)
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        ingressSockets.push(`${url.pathname}${url.search}`)
        if (server.upgrade(req, { data: { target: `${url.pathname}${url.search}`, origin: req.headers.get("origin"), queued: [] } })) return undefined
        return new Response("Upgrade failed", { status: 400 })
      }
      const request = req.method === "GET" || req.method === "HEAD" ? "" : await req.text()
      const response = await fetch(`http://127.0.0.1:${DEVBOX_KANNA_PORT}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        ...(request ? { body: request } : {}),
        redirect: "manual",
      })
      const answer = await response.text()
      if (url.pathname.startsWith(`${CLOUD_PEER_TOOLS_PATH}/`)) {
        forwarded.push({ tool: url.pathname.slice(CLOUD_PEER_TOOLS_PATH.length + 1), request, answer })
      }
      // Sent on as read: the length and encoding are the new body's to state.
      const headers = new Headers(response.headers)
      headers.delete("content-encoding")
      headers.delete("content-length")
      return new Response(answer, { status: response.status, headers })
    },
  })
}

// Fake Cloudflare API: records the tunnel/DNS lifecycle calls.
let fakeCf: ReturnType<typeof Bun.serve> | null = null
const cfCalls: Array<{ method: string; path: string }> = []

// Fake E2B (API + envd): records the sandbox lifecycle and captures the
// cloud.json the worker injects through the envd files endpoint.
let fakeE2b: ReturnType<typeof Bun.serve> | null = null
const e2bCalls: Array<{ method: string; path: string }> = []
let injectedCloudJson: Record<string, unknown> | null = null

// The DI'd connector records what it was started with.
const connectorStarts: Array<{ localUrl: string; token: string }> = []

function startFakeE2b() {
  fakeE2b = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      e2bCalls.push({ method: req.method, path: url.pathname + url.search })
      if (url.pathname === "/sandboxes" && req.method === "POST") {
        return Response.json(
          { sandboxID: "wire-sbx", envdAccessToken: "wire-envd-token" },
          { status: 201 },
        )
      }
      if (url.pathname.startsWith("/sandboxes/") && req.method === "DELETE") {
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/files" && req.method === "POST") {
        const form = await req.formData()
        const file = form.get("file")
        if (file instanceof Blob) {
          injectedCloudJson = JSON.parse(await file.text()) as Record<string, unknown>
        }
        return Response.json([{ name: "cloud.json" }])
      }
      return Response.json({ error: "unexpected e2b call" }, { status: 500 })
    },
  })
}

function startFakeCf() {
  fakeCf = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      cfCalls.push({ method: req.method, path: url.pathname + url.search })
      if (url.pathname.endsWith("/cfd_tunnel") && req.method === "POST") {
        return Response.json({ success: true, result: { id: "wire-tunnel-uuid", token: "wire-connector-token" } })
      }
      if (url.pathname.includes("/dns_records") && req.method === "POST") {
        return Response.json({ success: true, result: { id: "wire-dns-id" } })
      }
      if (url.pathname.includes("/workers/routes") && req.method === "POST") {
        return Response.json({ success: true, result: { id: "wire-route-id" } })
      }
      return Response.json({ success: true, result: {} })
    },
  })
}

async function startHarness() {
  harness = Bun.spawn(
    [
      "node",
      path.join(SITE_ROOT, "test", "harness", "serve.mjs"),
      "--session-token", SESSION_TOKEN,
      "--github-login", GITHUB_LOGIN,
      "--cf-api-base", `http://127.0.0.1:${fakeCf!.port}`,
      // The proxy forwards to this instead of https://tun-<id>.kanna-tunnel.com —
      // pointed straight at the kanna server, exactly where the real tunnel
      // would deliver the bytes.
      "--tunnel-origin-override", `http://127.0.0.1:${KANNA_PORT}`,
      // Same trick for dev-boxes: instead of https://3210-<sbx>.e2b.app, the
      // proxy delivers straight to the direct-mode kanna server.
      "--e2b-api-base", `http://127.0.0.1:${fakeE2b!.port}`,
      "--e2b-origin-override", `http://127.0.0.1:${DEVBOX_INGRESS_PORT}`,
      "--e2b-envd-origin-override", `http://127.0.0.1:${fakeE2b!.port}`,
    ],
    { cwd: SITE_ROOT, stdout: "pipe", stderr: "inherit" },
  )

  const reader = harness.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value)
    const match = buffer.match(/KANNA_SITE_HARNESS_READY port=(\d+)/)
    if (match) {
      reader.releaseLock()
      return Number(match[1])
    }
  }
  throw new Error(`kanna-site harness did not become ready. output: ${buffer}`)
}

/** Browser-side request through the kanna.sh proxy (simulated host header). */
function proxyFetch(pathname: string, options: Omit<RequestInit, "session"> & { host?: string; session?: boolean } = {}) {
  // The helper's own options stay out of fetch: Bun's fetch has a `session`
  // option of its own, and throws on a boolean there.
  const { host, session, ...init } = options
  const headers = new Headers(init.headers)
  headers.set("x-kanna-test-host", host ?? `${SUBDOMAIN}.kanna.sh`)
  if (session !== false) {
    headers.set("cookie", `kanna_cloud_session=${SESSION_TOKEN}`)
  }
  return fetch(`${controlBase}${pathname}`, { ...init, headers, redirect: "manual" })
}

async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await Bun.sleep(50)
  }
  throw new Error("waitFor timed out")
}

describe.if(missing.length === 0)("kanna ↔ kanna-site wire e2e (named tunnels)", () => {
  beforeAll(async () => {
    startFakeCf()
    startFakeE2b()
    startDevboxIngress()
    const harnessPort = await startHarness()
    controlBase = `http://127.0.0.1:${harnessPort}`

    dataDir = await mkdtemp(path.join(tmpdir(), "kanna-wire-e2e-"))
    devboxDataDir = await mkdtemp(path.join(tmpdir(), "kanna-wire-e2e-devbox-"))
    devboxProjectDir = await mkdtemp(path.join(tmpdir(), "kanna-wire-e2e-devbox-project-"))
    mainProjectDir = await mkdtemp(path.join(tmpdir(), "kanna-wire-e2e-main-project-"))
  }, 90_000)

  afterAll(async () => {
    await cloudRuntime?.stop()
    await kannaStop?.()
    await devboxRuntime?.stop()
    await devboxStop?.()
    harness?.kill()
    fakeCf?.stop(true)
    fakeE2b?.stop(true)
    devboxIngress?.stop(true)
    for (const dir of [dataDir, devboxDataDir, devboxProjectDir, mainProjectDir]) {
      if (dir) {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  let pairingCode = ""
  let machineId = ""

  test("dashboard: add machine → tunnel + DNS provisioned, pairing code issued", async () => {
    const response = await proxyFetch("/api/cloud/machines", {
      method: "POST",
      host: "kanna.sh",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: SUBDOMAIN }),
    })
    expect(response.status).toBe(201)
    const payload = await response.json() as {
      machine: { id: string }
      pairing: { pairingCode: string }
    }
    pairingCode = payload.pairing.pairingCode
    machineId = payload.machine.id

    const paths = cfCalls.map((call) => `${call.method} ${call.path}`)
    expect(paths.some((p) => p.includes("POST") && p.includes("/cfd_tunnel"))).toBe(true)
    expect(paths.some((p) => p.includes("/configurations"))).toBe(true)
    expect(paths.some((p) => p.includes("/dns_records"))).toBe(true)
    cfCalls.length = 0
  })

  test("machine: pair with the real api-client → connector credentials", async () => {
    const client = createCloudApiClient({ controlUrl: `${controlBase}/api/cloud` })
    const response = await client.pair(pairingCode, "Wire E2E Machine")
    expect(response.subdomain).toBe(SUBDOMAIN)
    expect(response.appOrigin).toBe(`https://${SUBDOMAIN}.kanna.sh`)
    expect(response.tunnelToken).toBe("wire-connector-token")
    // kanna-tunnel.com once the sibling kanna-site has the tunnel move;
    // kanna.sh from one that does not yet.
    expect([`tun-${machineId}.kanna-tunnel.com`, `tun-${machineId}.kanna.sh`]).toContain(response.tunnelHost)

    identity = {
      controlUrl: `${controlBase}/api/cloud`,
      machineToken: response.machineToken,
      proxySecret: response.proxySecret,
      subdomain: response.subdomain,
      appOrigin: response.appOrigin,
      tunnelToken: response.tunnelToken,
      tunnelHost: response.tunnelHost,
      enabled: true,
    }
  })

  test("machine: server + connector come online via heartbeat", async () => {
    if (!identity) throw new Error("pairing did not run")

    // DI'd connector: named tunnels just connect (no URL); real traffic is
    // delivered by the proxy's TUNNEL_ORIGIN_OVERRIDE → this server.
    cloudRuntime = createCloudRuntime(identity, {
      apiClient: createCloudApiClient({ controlUrl: identity.controlUrl }),
      supervisorDeps: {
        startTunnelImpl: async (localUrl, token) => {
          connectorStarts.push({ localUrl, token })
          return { publicUrl: null, stop: () => {} }
        },
      },
    })

    mainSecrets = new SecretsService({ dataDir, store: new EncryptedFileSecretStore(path.join(dataDir, "secrets")) })
    const server = await startKannaServer({
      dataDir,
      port: KANNA_PORT,
      strictPort: true,
      cloud: cloudRuntime,
      trustProxy: true,
      machine: { codexManager: mainCodex as never, secrets: mainSecrets },
    })
    mainStore = server.store
    kannaStop = server.stop
    kannaLocalUrl = `http://127.0.0.1:${server.port}`
    cloudRuntime.start({ localUrl: kannaLocalUrl })

    // The supervisor heartbeats the moment the connector is up — no
    // propagation wait, no URL registration.
    await waitFor(async () => {
      const response = await proxyFetch("/__cloud/machines")
      if (response.status !== 200) return false
      const payload = await response.json() as { machines: Array<{ online: boolean }> }
      return payload.machines[0]?.online === true
    })

    expect(connectorStarts).toEqual([
      { localUrl: kannaLocalUrl, token: "wire-connector-token" },
    ])
  }, 30_000)

  test("browser: the app is served through the proxy", async () => {
    const response = await proxyFetch("/")
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain("<!doctype html>")
    expect(body.toLowerCase()).toContain("kanna")
  })

  test("browser without a session: login redirect at the proxy", async () => {
    const response = await proxyFetch("/", { session: false })
    expect(response.status).toBe(302)
    expect(response.headers.get("location") ?? "").toContain("kanna.sh/login")
  })

  test("browser: ws-endpoint → static tunnel WS URL → direct WebSocket → sidebar snapshot", async () => {
    if (!identity) throw new Error("pairing did not run")
    const endpointResponse = await proxyFetch("/api/cloud/ws-endpoint")
    expect(endpointResponse.status).toBe(200)
    const endpoint = await endpointResponse.json() as CloudWsEndpointResponse
    expect(endpoint.wsUrl).toBe(`wss://${identity.tunnelHost}/ws`)
    expect(typeof endpoint.connectToken).toBe("string")

    // In production the browser dials that hostname and Cloudflare delivers
    // it to this server; here we dial the server directly while simulating
    // the tunnel Host + page Origin — same guard path.
    const socket = new WebSocket(
      `ws://127.0.0.1:${KANNA_PORT}/ws?token=${endpoint.connectToken}`,
      { headers: { host: identity.tunnelHost, origin: identity.appOrigin } } as unknown as string[],
    )
    const snapshot = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no snapshot within 10s")), 10_000)
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ v: 1, type: "subscribe", id: "wire-e2e", topic: { type: "sidebar" } }))
      })
      socket.addEventListener("message", (event) => {
        const payload = JSON.parse(String(event.data)) as { type?: string; id?: string }
        if (payload.type === "snapshot" && payload.id === "wire-e2e") {
          clearTimeout(timer)
          resolve(payload)
        }
      })
      socket.addEventListener("error", () => {
        clearTimeout(timer)
        reject(new Error("websocket error"))
      })
    })
    socket.close()
    expect(snapshot).toBeTruthy()
  }, 20_000)

  test("proxy injects the auth header; raw tunnel traffic is locked down", async () => {
    if (!identity) throw new Error("pairing did not run")
    // Through the proxy: full app.
    const proxied = await proxyFetch("/health")
    expect(proxied.status).toBe(200)

    // Raw tunnel-host hit (no proxy header): only /health + token-gated /ws.
    const rawHealth = await fetch(`${kannaLocalUrl}/health`, {
      headers: { host: identity.tunnelHost },
    })
    expect(rawHealth.status).toBe(200)
    const rawApp = await fetch(`${kannaLocalUrl}/`, {
      headers: { host: identity.tunnelHost },
    })
    expect(rawApp.status).toBe(404)

    // A spoofed proxy header with the wrong secret stays untrusted.
    const spoofed = await fetch(`${kannaLocalUrl}/`, {
      headers: { host: identity.tunnelHost, [PROXY_AUTH_HEADER]: "wrong-secret" },
    })
    expect(spoofed.status).toBe(404)
  })

  // -------------------------------------------------------------------------
  // Dev-box (E2B) flow: the worker provisions a sandbox and injects a
  // complete cloud.json; a REAL kanna server boots from that exact identity
  // in direct mode (what `kanna --cloud` does inside the box) — no
  // connector, heartbeat-loop liveness, proxied straight to the server.
  // -------------------------------------------------------------------------

  test("dashboard: create dev-box → sandbox + injected identity, no Cloudflare, no pairing", async () => {
    cfCalls.length = 0
    e2bCalls.length = 0
    const response = await proxyFetch("/api/cloud/machines", {
      method: "POST",
      host: "kanna.sh",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: DEVBOX_SUBDOMAIN, kind: "e2b" }),
    })
    expect(response.status).toBe(201)
    const payload = await response.json() as {
      machine: { kind?: string; paired: boolean }
      pairing?: unknown
    }
    expect(payload.machine.kind).toBe("e2b")
    expect(payload.machine.paired).toBe(true)
    expect(payload.pairing).toBeUndefined()

    expect(cfCalls.length).toBe(0)
    expect(e2bCalls.map((call) => `${call.method} ${call.path.split("?")[0]}`)).toEqual([
      "POST /sandboxes",
      "POST /files",
    ])
    expect(injectedCloudJson).not.toBeNull()
  })

  test("dev-box: real kanna boots direct mode from the injected cloud.json → heartbeat-only online", async () => {
    // The injected file must parse as a valid identity through the SAME
    // normalizer `kanna --cloud` uses at boot. Only controlUrl is swapped:
    // the worker writes the real https://kanna.sh/api/cloud, the test talks
    // to the harness.
    const parsed = normalizeCloudIdentity(injectedCloudJson, (message) => {
      throw new Error(`injected cloud.json rejected: ${message}`)
    })
    if (!parsed) throw new Error("injected cloud.json did not normalize")
    expect(parsed.mode).toBe("direct")
    expect(parsed.tunnelToken).toBe("")
    expect(parsed.tunnelHost).toBe("3210-wire-sbx.e2b.app")
    expect(parsed.subdomain).toBe(DEVBOX_SUBDOMAIN)
    devboxIdentity = { ...parsed, controlUrl: `${controlBase}/api/cloud` }

    // A project for the delegation tests below, in the store the server is
    // about to load. A dev-box gets its projects the same way a laptop does,
    // from its user; none of that is under test here.
    const seed = new EventStore(devboxDataDir)
    await seed.initialize()
    devboxProjectId = (await seed.openProject(devboxProjectDir)).id
    devboxSecrets = new SecretsService({ dataDir: devboxDataDir, store: new EncryptedFileSecretStore(path.join(devboxDataDir, "secrets")) })

    devboxRuntime = createCloudRuntime(devboxIdentity, {
      apiClient: createCloudApiClient({ controlUrl: devboxIdentity.controlUrl }),
      supervisorDeps: {
        startTunnelImpl: async () => {
          throw new Error("direct mode must never start a tunnel connector")
        },
      },
    })

    const server = await startKannaServer({
      dataDir: devboxDataDir,
      port: DEVBOX_KANNA_PORT,
      strictPort: true,
      cloud: devboxRuntime,
      trustProxy: true,
      machine: { codexManager: devboxCodex as never, secrets: devboxSecrets },
    })
    devboxStop = server.stop
    devboxRuntime.start({ localUrl: `http://127.0.0.1:${server.port}` })

    await waitFor(async () => {
      const response = await proxyFetch("/__cloud/machines", { host: `${DEVBOX_SUBDOMAIN}.kanna.sh` })
      if (response.status !== 200) return false
      const payload = await response.json() as {
        machines: Array<{ subdomain: string; online: boolean; kind?: string }>
      }
      const devbox = payload.machines.find((machine) => machine.subdomain === DEVBOX_SUBDOMAIN)
      return devbox?.online === true && devbox.kind === "e2b"
    })
  }, 30_000)

  test("browser: dev-box app through the proxy; ws-endpoint → sandbox-host WS → sidebar snapshot", async () => {
    if (!devboxIdentity) throw new Error("dev-box did not boot")

    const app = await proxyFetch("/", { host: `${DEVBOX_SUBDOMAIN}.kanna.sh` })
    expect(app.status).toBe(200)
    expect((await app.text()).toLowerCase()).toContain("kanna")

    const endpointResponse = await proxyFetch("/api/cloud/ws-endpoint", {
      host: `${DEVBOX_SUBDOMAIN}.kanna.sh`,
    })
    expect(endpointResponse.status).toBe(200)
    const endpoint = await endpointResponse.json() as CloudWsEndpointResponse
    expect(endpoint.wsUrl).toBe("wss://3210-wire-sbx.e2b.app/ws")
    expect(typeof endpoint.connectToken).toBe("string")

    // In production the browser dials the sandbox host and E2B's ingress
    // delivers it to this server; here we dial the server directly while
    // simulating the sandbox Host + page Origin — same guard path.
    const socket = new WebSocket(
      `ws://127.0.0.1:${DEVBOX_KANNA_PORT}/ws?token=${endpoint.connectToken}`,
      { headers: { host: devboxIdentity.tunnelHost, origin: devboxIdentity.appOrigin } } as unknown as string[],
    )
    const snapshot = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no snapshot within 10s")), 10_000)
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ v: 1, type: "subscribe", id: "wire-devbox", topic: { type: "sidebar" } }))
      })
      socket.addEventListener("message", (event) => {
        const payload = JSON.parse(String(event.data)) as { type?: string; id?: string }
        if (payload.type === "snapshot" && payload.id === "wire-devbox") {
          clearTimeout(timer)
          resolve(payload)
        }
      })
      socket.addEventListener("error", () => {
        clearTimeout(timer)
        reject(new Error("websocket error"))
      })
    })
    socket.close()
    expect(snapshot).toBeTruthy()

    // Raw sandbox-host traffic (no proxy header) is locked down like a tunnel.
    const rawApp = await fetch(`http://127.0.0.1:${DEVBOX_KANNA_PORT}/`, {
      headers: { host: devboxIdentity.tunnelHost },
    })
    expect(rawApp.status).toBe(404)
    const rawHealth = await fetch(`http://127.0.0.1:${DEVBOX_KANNA_PORT}/health`, {
      headers: { host: devboxIdentity.tunnelHost },
    })
    expect(rawHealth.status).toBe(200)
  }, 20_000)

  // -------------------------------------------------------------------------
  // Delegation: both machines are up. The tunnel machine was the account's
  // first local machine, so it is main; the dev-box is its worker. Every peer
  // call below goes machine → kanna-site's forward route → the dev-box's
  // real peer handler, as in production.
  // -------------------------------------------------------------------------

  /** A machine's own view of the account, asked with its token. */
  async function fleetAs(machine: CloudIdentity) {
    const response = await fetch(`${controlBase}/api/cloud/fleet`, {
      headers: { Authorization: `Bearer ${machine.machineToken}` },
    })
    expect(response.status).toBe(200)
    return await response.json() as CloudFleetResponse
  }

  /** The forward route, called by hand with a machine's token. */
  function forward(machine: CloudIdentity, target: string, tool: string, body: unknown = {}) {
    return fetch(`${controlBase}/api/cloud/peer/${target}/tools/${tool}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${machine.machineToken}` },
      body: JSON.stringify(body),
      redirect: "manual",
    })
  }

  /** What the dev-box's own sidebar shows, read as its user would on the box. */
  async function devboxSidebar() {
    const socket = new WebSocket(`ws://127.0.0.1:${DEVBOX_KANNA_PORT}/ws`)
    try {
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no sidebar snapshot within 10s")), 10_000)
        socket.addEventListener("open", () => {
          socket.send(JSON.stringify({ v: 1, type: "subscribe", id: "wire-peer", topic: { type: "sidebar" } }))
        })
        socket.addEventListener("message", (event) => {
          const payload = JSON.parse(String(event.data)) as { type?: string; id?: string }
          if (payload.type === "snapshot" && payload.id === "wire-peer") {
            clearTimeout(timer)
            resolve(String(event.data))
          }
        })
        socket.addEventListener("error", () => {
          clearTimeout(timer)
          reject(new Error("websocket error"))
        })
      })
    } finally {
      socket.close()
    }
  }

  test("delegation: the first local machine is main, and both report the peer tools", async () => {
    if (!identity || !devboxIdentity) throw new Error("both machines must be up")
    const fleet = await fleetAs(identity)
    expect(fleet.self).toBe(SUBDOMAIN)
    const self = fleet.machines.find((machine) => machine.subdomain === SUBDOMAIN)
    const devbox = fleet.machines.find((machine) => machine.subdomain === DEVBOX_SUBDOMAIN)
    expect(self).toMatchObject({ main: true, peerApi: PEER_API_VERSION })
    expect(devbox).toMatchObject({ peerApi: PEER_API_VERSION, kind: "e2b" })
    expect(devbox?.main).toBeUndefined()

    // The same answer from the dev-box's side, and what each machine's own
    // peer client makes of it.
    const seenByDevbox = await fleetAs(devboxIdentity)
    expect(seenByDevbox.machines.find((machine) => machine.main)?.subdomain).toBe(SUBDOMAIN)
    const asMain = await createPeerClient({ identity: () => identity, fleet: createFleetCache() }).fleet()
    expect(asMain.isMain).toBe(true)
    expect(asMain.targets.map((machine) => machine.subdomain)).toEqual([DEVBOX_SUBDOMAIN])
    const asDevbox = await createPeerClient({ identity: () => devboxIdentity, fleet: createFleetCache() }).fleet()
    expect(asDevbox).toEqual({ isMain: false, targets: [] })
  }, 30_000)

  test("delegation: main's token runs chat tools on the dev-box through the control route", async () => {
    if (!identity) throw new Error("pairing did not run")
    const peer = createPeerClient({ identity: () => identity, fleet: createFleetCache() })

    const context = await peer.callPeer(DEVBOX_SUBDOMAIN, "get_context", {}) as {
      appOrigin: string
      peerApi: number
      projects: Array<{ projectId: string }>
      chat?: unknown
    }
    expect(context.appOrigin).toBe(`https://${DEVBOX_SUBDOMAIN}.kanna.sh`)
    expect(context.peerApi).toBe(PEER_API_VERSION)
    expect(context.projects.map((project) => project.projectId)).toEqual([devboxProjectId])
    expect(context.chat).toBeUndefined()

    // With a call key, as the peer turn sends one. It rides in the body,
    // which is all of the request the forward route passes on.
    const callKey = crypto.randomUUID()
    const createInput = {
      message: "say hello from the dev-box",
      title: "Wire delegated chat",
      delegator: false,
      projectId: devboxProjectId,
      provider: "codex",
      [PEER_CALL_KEY_FIELD]: callKey,
    }
    const created = await peer.callPeer(DEVBOX_SUBDOMAIN, "create_chat", createInput) as {
      chatId: string; appUrl: string; createdByChatId: string; parentChatId?: string; hidden?: boolean; status: string
    }
    // The key reached the dev-box: it fixed the chat's id there.
    expect(created.chatId).toBe(peerKeyedId("chat", SUBDOMAIN, callKey))
    // Started by the link chat for this caller, listed, and nobody's sub-chat.
    expect(created.createdByChatId).toBe(peerLinkChatId(SUBDOMAIN, 0))
    expect(created.parentChatId).toBeUndefined()
    expect(created.hidden).toBeUndefined()
    expect(created.status).toBe("running")
    expect(created.appUrl).toBe(`https://${DEVBOX_SUBDOMAIN}.kanna.sh/chat/${created.chatId}`)

    // The work reached the dev-box's agent, sent by the link chat.
    await waitFor(() => devboxCodex.hasOpenTurn(created.chatId))
    expect(devboxCodex.turn(created.chatId).content).toContain("say hello from the dev-box")
    expect(devboxCodex.turn(created.chatId).content).toContain(`an agent on ${SUBDOMAIN}, another of this account's machines`)

    // The same call again, as after an answer that never came back: the
    // same chat, and no second turn.
    const repeated = await peer.callPeer(DEVBOX_SUBDOMAIN, "create_chat", createInput) as { chatId: string }
    expect(repeated.chatId).toBe(created.chatId)
    expect(devboxCodex.turns.filter((turn) => turn.content.includes("say hello from the dev-box"))).toHaveLength(1)
    // A follow-up with one key, sent twice, is in the chat's queue once.
    const followUp = {
      chatId: created.chatId, message: "and say goodbye", title: "Wire delegated chat", delivery: "queue", [PEER_CALL_KEY_FIELD]: crypto.randomUUID(),
    }
    await peer.callPeer(DEVBOX_SUBDOMAIN, "send_message", followUp)
    await peer.callPeer(DEVBOX_SUBDOMAIN, "send_message", followUp)
    const queued = await peer.callPeer(DEVBOX_SUBDOMAIN, "read_chat", { chatId: created.chatId }) as { queue: unknown[] }
    expect(queued.queue).toHaveLength(1)

    // Both chats are in the dev-box's own sidebar.
    const sidebar = await devboxSidebar()
    expect(sidebar).toContain(`"peerMachine":"${SUBDOMAIN}"`)
    expect(sidebar).toContain("\"Wire delegated chat\"")

    // The reply comes back by reading the chat, as the peer turn does.
    devboxCodex.finish(created.chatId, "Hello from the dev-box.")
    await waitFor(async () => {
      const read = await peer.callPeer(DEVBOX_SUBDOMAIN, "read_chat", {
        chatId: created.chatId,
        after: -1,
        kinds: ["assistant_text", "result", "interrupted"],
      }) as { chat: { status: string }; entries: Array<{ kind: string; text: string }> }
      return read.entries.some((entry) => entry.text === "Hello from the dev-box.")
    })
    // The queued follow-up runs next, once, and the chat settles after it.
    await waitFor(() => devboxCodex.turnsFor(created.chatId).length === 2)
    expect(devboxCodex.turn(created.chatId).content).toContain("and say goodbye")
    devboxCodex.finish(created.chatId, "Goodbye.")
    await waitFor(async () => {
      const read = await peer.callPeer(DEVBOX_SUBDOMAIN, "read_chat", { chatId: created.chatId }) as { chat: { status: string } }
      return read.chat.status === "completed"
    })
    expect(devboxCodex.turnsFor(created.chatId)).toHaveLength(2)

    // Any chat there reads, and says whether the caller may write to it; a
    // chat that does not exist is a 404 the caller will not retry, and so is
    // a tool's own refusal (400).
    const stranger = await peer.callPeer(DEVBOX_SUBDOMAIN, "read_chat", { chatId: peerLinkChatId(SUBDOMAIN, 0) }) as { canWrite: boolean }
    expect(stranger.canWrite).toBe(false)
    const listed = await peer.callPeer(DEVBOX_SUBDOMAIN, "list_chats", {}) as { chats: Array<{ chatId: string }> }
    expect(listed.chats.map((chat) => chat.chatId)).toContain(created.chatId)
    const missing = await peer.callPeer(DEVBOX_SUBDOMAIN, "read_chat", { chatId: "no-such-chat" }).catch((error) => error)
    expect(missing).toBeInstanceOf(PeerCallError)
    expect(missing).toMatchObject({ final: true, status: 404 })
    const refused = await peer.callPeer(DEVBOX_SUBDOMAIN, "create_chat", {
      message: "x", title: "No such project", delegator: false, projectId: "not-a-project",
    }).catch((error) => error)
    expect(refused).toMatchObject({ final: true, status: 400 })
    // A machine that is not on the account, and a tool that is not served.
    expect((await forward(identity, "no-such-machine", "get_context")).status).toBe(404)
    expect((await forward(identity, SUBDOMAIN, "get_context")).status).toBe(404)
    expect((await forward(identity, DEVBOX_SUBDOMAIN, "update_chat")).status).toBe(404)
    // A tool newer than kanna.sh's own code passes too, and its refusal comes
    // back whole: a 400, where a machine without it answers 404.
    const noFork = await peer.callPeer(DEVBOX_SUBDOMAIN, "fork_chat", { chatId: "no-such-chat", title: "x" }).catch((error) => error)
    expect(noFork).toMatchObject({ final: true, status: 400, message: `${DEVBOX_SUBDOMAIN} has no chat no-such-chat.` })
  }, 30_000)

  /**
   * A WebSocket to the dev-box's server as E2B's ingress delivers kanna.sh's
   * `wsUrl`: dialled at the server, with the sandbox's Host, and no Origin,
   * as Bun's client (main's) sends none.
   */
  function devboxSocket(token: string, headers: Record<string, string> = {}) {
    return new WebSocket(
      `ws://127.0.0.1:${DEVBOX_KANNA_PORT}/ws?token=${token}`,
      { headers: { host: devboxIdentity!.tunnelHost, ...headers } } as unknown as string[],
    )
  }

  /** Every frame the socket gets, and a wait for the first that matches. */
  function frames(socket: WebSocket) {
    const seen: Array<Record<string, unknown>> = []
    let closed: number | null = null
    socket.addEventListener("message", (event) => seen.push(JSON.parse(String(event.data))))
    socket.addEventListener("close", (event) => { closed = event.code })
    const opened = new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve())
      socket.addEventListener("close", () => reject(new Error("closed before it opened")))
    })
    async function next(match: (frame: Record<string, unknown>) => boolean) {
      await waitFor(() => seen.some(match), 10_000)
      return seen.find(match)!
    }
    return { seen, opened, next, closed: () => closed }
  }

  test("peer socket: kanna.sh mints it for main alone, with its own URL, and the dev-box serves it read-only", async () => {
    if (!identity || !devboxIdentity) throw new Error("both machines must be up")
    const peer = createPeerClient({ identity: () => identity, fleet: createFleetCache() })

    // The URL is kanna.sh's, from the dev-box's origin; only the token and
    // expiry came from the dev-box, minted for main by name.
    const endpoint = await peer.peerSocketEndpoint(DEVBOX_SUBDOMAIN)
    // The dev-box's origin here is the ingress, plain http on loopback, which
    // main takes as ws: only because kanna.sh itself is on loopback.
    expect(endpoint).toMatchObject({ wsUrl: `ws://127.0.0.1:${DEVBOX_INGRESS_PORT}/ws`, peerCaller: SUBDOMAIN })
    expect(endpoint.expiresInMs).toBeLessThanOrEqual(60_000)
    // Not the other way: the dev-box is no main, and asks for nothing of main's.
    const reverse = await fetch(`${controlBase}/api/cloud/peer/${SUBDOMAIN}/ws-endpoint`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devboxIdentity.machineToken}` },
    })
    expect(reverse.status).toBe(403)
    expect((await fetch(`${controlBase}/api/cloud/peer/${DEVBOX_SUBDOMAIN}/ws-endpoint`, { method: "POST" })).status).toBe(401)

    // A page's Origin on main's token is refused at the upgrade.
    const browser = frames(devboxSocket(endpoint.connectToken, { origin: devboxIdentity.appOrigin }))
    await expect(browser.opened).rejects.toThrow()
    // The token was spent by that try: a fresh one opens.
    const { connectToken } = await peer.peerSocketEndpoint(DEVBOX_SUBDOMAIN)
    const socket = devboxSocket(connectToken)
    const wire = frames(socket)
    await wire.opened
    try {
      const send = (envelope: Record<string, unknown>) => socket.send(JSON.stringify({ v: 1, ...envelope }))
      send({ type: "subscribe", id: "side", topic: { type: "sidebar" } })
      const sidebar = await wire.next((frame) => frame.id === "side" && frame.type === "snapshot")
      expect(JSON.stringify(sidebar)).toContain("Wire delegated chat")

      const listed = await peer.callPeer(DEVBOX_SUBDOMAIN, "list_chats", { query: "Wire delegated chat" }) as { chats: Array<{ chatId: string }> }
      const chatId = listed.chats[0]!.chatId
      send({ type: "subscribe", id: "chat", topic: { type: "chat", chatId } })
      const chat = await wire.next((frame) => frame.id === "chat" && frame.type === "snapshot")
      expect(JSON.stringify(chat)).toContain("Hello from the dev-box.")
      const turn = await wire.next((frame) => frame.id === "chat" && frame.type === "event")
      expect(turn).toMatchObject({ event: { type: "peer.turn", chatId, status: "completed", canWrite: true, secretRequests: [] } })

      // Reads only: a write, the terminal and settings are refused, and so is any other topic.
      send({ type: "command", id: "write", command: { type: "chat.send", chatId, content: "x" } })
      expect(await wire.next((frame) => frame.id === "write")).toMatchObject({ type: "error", message: "Not available to another machine" })
      send({ type: "subscribe", id: "settings", topic: { type: "app-settings" } })
      expect(await wire.next((frame) => frame.id === "settings")).toMatchObject({ type: "error" })
      send({ type: "command", id: "ping", command: { type: "system.ping" } })
      expect(await wire.next((frame) => frame.id === "ping")).toMatchObject({ type: "ack" })
      expect(devboxCodex.turnsFor(chatId)).toHaveLength(2)
    } finally {
      socket.close()
    }
  }, 30_000)

  test("relay: a page on main shows a dev-box chat it did not start, read-only, as the dev-box renders it", async () => {
    if (!identity || !devboxIdentity) throw new Error("both machines must be up")
    const peer = createPeerClient({ identity: () => identity, fleet: createFleetCache() })
    const listed = await peer.callPeer(DEVBOX_SUBDOMAIN, "list_chats", { query: "Wire delegated chat" }) as { chats: Array<{ chatId: string }> }
    const viewId = `peer.${DEVBOX_SUBDOMAIN}.${listed.chats[0]!.chatId}`

    // The first window, as iOS asks for it before subscribing.
    const window = await fetch(`${kannaLocalUrl}/api/chats/${viewId}/window`)
    expect(window.status).toBe(200)
    const opened = await window.json() as { runtime: { chatId: string; remote?: Record<string, unknown> }; messages: unknown[] }
    expect(opened.runtime.chatId).toBe(viewId)
    expect(opened.runtime.remote).toMatchObject({ machine: DEVBOX_SUBDOMAIN, chatId: listed.chats[0]!.chatId, delegated: false })
    expect(JSON.stringify(opened.messages)).toContain("Hello from the dev-box.")

    // The page's socket: the same snapshot, and a write refused here, before it reaches anything.
    const socket = new WebSocket(`${kannaLocalUrl.replace(/^http/, "ws")}/ws`)
    const wire = frames(socket)
    await wire.opened
    try {
      socket.send(JSON.stringify({ v: 1, type: "subscribe", id: "view", topic: { type: "chat", chatId: viewId } }))
      const snapshot = await wire.next((frame) => frame.id === "view" && frame.type === "snapshot")
      expect(JSON.stringify(snapshot)).toContain("Hello from the dev-box.")
      socket.send(JSON.stringify({ v: 1, type: "command", id: "write", command: { type: "chat.send", chatId: viewId, content: "x" } }))
      expect(await wire.next((frame) => frame.id === "write")).toMatchObject({ type: "error" })
      expect(mainStore!.getChat(viewId)).toBeFalsy()
    } finally {
      socket.close()
    }
  }, 30_000)

  test("delegation: a machine that is not main is refused by the control plane", async () => {
    if (!identity || !devboxIdentity) throw new Error("both machines must be up")
    const response = await forward(devboxIdentity, SUBDOMAIN, "get_context")
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: CLOUD_PEER_NOT_MAIN })

    // As the dev-box's own peer client reads that answer.
    const peer = createPeerClient({ identity: () => devboxIdentity, fleet: createFleetCache() })
    const error = await peer.callPeer(SUBDOMAIN, "get_context", {}).catch((caught) => caught)
    expect(error).toMatchObject({ final: true, status: 403, message: NOT_MAIN_ERROR })

    // No token at all.
    const anonymous = await fetch(`${controlBase}/api/cloud/peer/${DEVBOX_SUBDOMAIN}/tools/get_context`, { method: "POST", body: "{}" })
    expect(anonymous.status).toBe(401)
  }, 30_000)

  test("delegation: the peer path answers nobody but the forward route", async () => {
    if (!identity || !devboxIdentity) throw new Error("both machines must be up")
    const peerPath = `${CLOUD_PEER_TOOLS_PATH}/get_context`
    const post = { method: "POST", body: "{}" }

    // A signed-in browser through the proxy, forging the caller header: the
    // proxy strips it, and the machine sees a proxied request naming nobody.
    for (const host of [`${DEVBOX_SUBDOMAIN}.kanna.sh`, `${SUBDOMAIN}.kanna.sh`]) {
      const forged = await proxyFetch(peerPath, {
        ...post,
        host,
        headers: { "Content-Type": "application/json", [PEER_CALLER_HEADER]: SUBDOMAIN },
      })
      expect(forged.status).toBe(404)
      expect(await forged.text()).toBe("Not found")
    }

    // Raw on the tunnel origin, with the header and without the proxy secret.
    const raw = await fetch(`${kannaLocalUrl}${peerPath}`, {
      ...post,
      headers: { host: identity.tunnelHost, "Content-Type": "application/json", [PEER_CALLER_HEADER]: DEVBOX_SUBDOMAIN },
    })
    expect(raw.status).toBe(404)
    expect(await raw.text()).toBe("Not found")
    const rawDevbox = await fetch(`http://127.0.0.1:${DEVBOX_KANNA_PORT}${peerPath}`, {
      ...post,
      headers: { host: devboxIdentity.tunnelHost, "Content-Type": "application/json", [PEER_CALLER_HEADER]: SUBDOMAIN },
    })
    expect(rawDevbox.status).toBe(404)

    // On the machine itself, with the header: still not the app's index.html.
    const local = await fetch(`http://127.0.0.1:${DEVBOX_KANNA_PORT}${peerPath}`, {
      ...post,
      headers: { "Content-Type": "application/json", [PEER_CALLER_HEADER]: SUBDOMAIN },
    })
    expect(local.status).toBe(404)
    expect(await local.text()).toBe("Not found")
    const localGet = await fetch(`http://127.0.0.1:${DEVBOX_KANNA_PORT}/api/peer/anything`)
    expect(localGet.status).toBe(404)
    expect(await localGet.text()).toBe("Not found")
  }, 30_000)

  test("delegation: a chat on the dev-box uses a secret that lives on main, and main imports one the dev-box made", async () => {
    if (!identity || !mainStore || !mainSecrets || !devboxSecrets) throw new Error("both machines must be up")
    const STRIPE = "sk_live_wire_4f9a2c7e9b1d"
    const TOKEN = "tok_live_wire_8c1e5f20a7"
    forwarded.length = 0

    // A chat on main, in a project that holds the secret, with a turn to call tools from.
    const project = await mainStore.openProject(mainProjectDir)
    await mainSecrets.set({ id: project.id, localPath: project.localPath }, "STRIPE_KEY", STRIPE)
    const root = await mainStore.createChat(project.id)
    const socket = new WebSocket(`ws://127.0.0.1:${KANNA_PORT}/ws`)
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ v: 1, type: "command", id: "send-1", command: { type: "chat.send", chatId: root.id, provider: "codex", content: "deploy to the dev-box" } }))
        resolve()
      })
      socket.addEventListener("error", () => reject(new Error("websocket error")))
    })
    await waitFor(() => mainCodex.tools.has(root.id) && mainCodex.hasOpenTurn(root.id))
    socket.close()
    const mainTool = async (name: string, input: Record<string, unknown>) => {
      const result = await mainCodex.tools.get(root.id)!.execute(name, input)
      if (result.isError) throw new Error(`${name}: ${result.content[0]!.text}`)
      return JSON.parse(result.content[0]!.text) as Record<string, unknown>
    }

    // Main, as the account's main machine, starts the chat on the dev-box.
    const context = await mainTool("get_context", {})
    expect(context.machines).toMatchObject([{ name: DEVBOX_SUBDOMAIN, kind: "e2b" }])
    const remote = await mainTool("create_chat", {
      message: "deploy it", title: "Wire deploy", delegator: false, machine: DEVBOX_SUBDOMAIN, projectId: devboxProjectId, provider: "codex",
    })
    const remoteChatId = String(remote.chatId)
    await waitFor(() => parsePeerSessionToken(mainStore!.getChat(remoteChatId)?.sessionToken) !== null)
    const devboxChatId = parsePeerSessionToken(mainStore.getChat(remoteChatId)!.sessionToken)!.chatId
    await waitFor(() => devboxCodex.hasOpenTurn(devboxChatId) && devboxCodex.tools.has(devboxChatId))

    /** `kanna secret`, as a command in the dev-box chat's shell runs it. */
    const devboxSecretCli = async (argv: string[]) => {
      const out = { code: 0, stdout: "", stderr: "", env: null as Record<string, string | undefined> | null }
      out.code = await runSecretCli(argv, {
        cwd: devboxProjectDir,
        env: {},
        stdout: (text) => { out.stdout += text },
        stderr: (text) => { out.stderr += text },
        service: devboxSecrets!,
        run: async (_command, _args, env) => {
          out.env = env
          return 0
        },
        capture: runCaptured,
        tool: (name, input) => devboxCodex.tools.get(devboxChatId)!.execute(name, input),
      })
      return out
    }

    // The names came with the turn. The value comes when a command needs it:
    // the dev-box's request rides main's next read of the chat, and main
    // answers through the forward route, sealed.
    const listed = JSON.parse((await devboxCodex.tools.get(devboxChatId)!.execute("list_secrets", {})).content[0]!.text) as { secrets: unknown[]; fromSender?: unknown }
    expect(listed.secrets).toEqual([])
    expect(listed.fromSender).toEqual([{ key: "STRIPE_KEY", from: SUBDOMAIN }])
    const used = await devboxSecretCli(["exec", "STRIPE_KEY", "--", "true"])
    expect(used.stderr).toBe("")
    expect(used.code).toBe(0)
    expect(used.env).toEqual({ STRIPE_KEY: STRIPE })
    // Used there, and saved nowhere there.
    expect(await devboxSecrets.listAll()).toEqual([])

    // The other way: the dev-box's chat saves a credential it made, and main imports it by name.
    const captured = await devboxSecretCli(["capture", "DEPLOY_TOKEN", "--", "printf", TOKEN])
    expect(captured.code).toBe(0)
    expect(captured.stdout + captured.stderr).not.toContain(TOKEN)
    const onDevbox = await mainTool("list_secrets", { machine: DEVBOX_SUBDOMAIN })
    expect(onDevbox.projects).toMatchObject([{ projectId: devboxProjectId, secrets: [{ key: "DEPLOY_TOKEN" }] }])
    expect(await mainTool("import_secret", { chatId: remoteChatId, key: "DEPLOY_TOKEN", as: "DEVBOX_DEPLOY_TOKEN" }))
      .toMatchObject({ imported: "DEVBOX_DEPLOY_TOKEN", machine: DEVBOX_SUBDOMAIN })
    expect(await mainSecrets.read(project.id, ["DEVBOX_DEPLOY_TOKEN"])).toEqual({ DEVBOX_DEPLOY_TOKEN: TOKEN })

    // What kanna-site carried, both ways: the calls were made, the names were
    // in the clear, and neither value was in any body.
    const tools = forwarded.map((entry) => entry.tool)
    for (const tool of ["offer_secrets", "lend_secrets", "get_secret", "list_secrets"]) expect(tools).toContain(tool)
    // Main heard of the request over its socket on the dev-box, not on a
    // read of the chat: the lend went before any read.
    expect(ingressSockets.some((target) => target.startsWith("/ws?token="))).toBe(true)
    expect(tools.indexOf("lend_secrets")).toBeLessThan(tools.includes("read_chat") ? tools.indexOf("read_chat") : Infinity)
    const lent = forwarded.find((entry) => entry.tool === "lend_secrets")!
    expect(JSON.parse(lent.request)).toMatchObject({ chatId: devboxChatId, keys: ["STRIPE_KEY"] })
    const got = forwarded.find((entry) => entry.tool === "get_secret")!
    expect(Object.keys(JSON.parse(got.answer) as object).sort()).toEqual(["data", "from", "iv", "key"])
    const carried = JSON.stringify(forwarded)
    expect(carried).toContain("STRIPE_KEY")
    expect(carried).toContain("DEPLOY_TOKEN")
    expect(carried).not.toContain(STRIPE)
    expect(carried).not.toContain(TOKEN)

    // Stopped from main, which stops the dev-box's chat with it, so nothing is left reading.
    await mainTool("cancel_chat", { chatId: remoteChatId })
    await waitFor(() => !devboxCodex.hasOpenTurn(devboxChatId))
  }, 60_000)

  test("delegation: only the signed-in account chooses main, and never a dev-box", async () => {
    const list = await proxyFetch("/api/cloud/machines", { host: "kanna.sh" })
    const machines = (await list.json() as { machines: Array<{ id: string; subdomain: string }> }).machines
    const devbox = machines.find((machine) => machine.subdomain === DEVBOX_SUBDOMAIN)
    if (!devbox) throw new Error("dev-box missing from dashboard list")

    const withSession = await proxyFetch(`/api/cloud/machines/${devbox.id}/main`, { method: "POST", host: "kanna.sh" })
    expect(withSession.status).toBe(400)
    const withoutSession = await proxyFetch(`/api/cloud/machines/${devbox.id}/main`, { method: "POST", host: "kanna.sh", session: false })
    expect(withoutSession.status).toBe(401)
    // A machine token is not a session.
    if (!identity) throw new Error("pairing did not run")
    const withMachineToken = await proxyFetch(`/api/cloud/machines/${machineId}/main`, {
      method: "POST",
      host: "kanna.sh",
      session: false,
      headers: { Authorization: `Bearer ${identity.machineToken}` },
    })
    expect(withMachineToken.status).toBe(401)

    // Nothing moved.
    const fleet = await fleetAs(identity)
    expect(fleet.machines.filter((machine) => machine.main).map((machine) => machine.subdomain)).toEqual([SUBDOMAIN])
  }, 30_000)

  test("delegation: a heartbeat without peerApi takes the machine out of the targets", async () => {
    if (!identity || !devboxIdentity) throw new Error("both machines must be up")
    // What a machine on a version before the peer tools sends. Last in this
    // block: the dev-box's own next heartbeat, two minutes out, restores it.
    const client = createCloudApiClient({ controlUrl: devboxIdentity.controlUrl })
    await client.heartbeat(devboxIdentity.machineToken, { localUrl: `http://127.0.0.1:${DEVBOX_KANNA_PORT}` })

    const fleet = await fleetAs(identity)
    const devbox = fleet.machines.find((machine) => machine.subdomain === DEVBOX_SUBDOMAIN)
    expect(devbox).toBeDefined()
    expect(devbox?.peerApi).toBeUndefined()
    expect((await forward(identity, DEVBOX_SUBDOMAIN, "get_context")).status).toBe(404)
    const targets = (await createPeerClient({ identity: () => identity, fleet: createFleetCache() }).fleet()).targets
    expect(targets).toEqual([])
  }, 30_000)

  test("dashboard: delete dev-box → sandbox killed, proxy forgets it", async () => {
    // Find the dev-box id via the dashboard list.
    const list = await proxyFetch("/api/cloud/machines", { host: "kanna.sh" })
    const machines = (await list.json() as { machines: Array<{ id: string; subdomain: string }> }).machines
    const devbox = machines.find((machine) => machine.subdomain === DEVBOX_SUBDOMAIN)
    if (!devbox) throw new Error("dev-box missing from dashboard list")

    e2bCalls.length = 0
    cfCalls.length = 0
    const response = await proxyFetch(`/api/cloud/machines/${devbox.id}`, {
      method: "DELETE",
      host: "kanna.sh",
    })
    expect(response.status).toBe(200)
    expect(e2bCalls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "DELETE /sandboxes/wire-sbx",
    ])
    expect(cfCalls.length).toBe(0)

    await devboxRuntime?.stop()
    devboxRuntime = null
    const after = await proxyFetch("/", { host: `${DEVBOX_SUBDOMAIN}.kanna.sh` })
    expect(after.status).toBe(404)
  })

  // The tunnel machine's teardown comes after the dev-box and the delegation
  // tests, which need it online and paired as the account's main machine.

  test("graceful stop flips the machine offline via the offline signal", async () => {
    if (!cloudRuntime) throw new Error("runtime missing")
    await cloudRuntime.stop()

    const response = await proxyFetch("/__cloud/machines")
    const payload = await response.json() as { machines: Array<{ subdomain: string; online: boolean }> }
    expect(payload.machines.find((machine) => machine.subdomain === SUBDOMAIN)?.online).toBe(false)
  })

  test("machine: unpair via the contract → CF cleanup, proxy forgets it", async () => {
    if (!identity) throw new Error("pairing did not run")
    cfCalls.length = 0
    const client = createCloudApiClient({ controlUrl: identity.controlUrl })
    await client.removeMachine(identity.machineToken)

    const paths = cfCalls.map((call) => `${call.method} ${call.path}`)
    expect(paths.some((p) => p.startsWith("DELETE") && p.includes("/dns_records/wire-dns-id"))).toBe(true)
    expect(paths.some((p) => p.startsWith("DELETE") && p.includes("/cfd_tunnel/wire-tunnel-uuid"))).toBe(true)

    const response = await proxyFetch("/")
    expect(response.status).toBe(404)
  })

  // -------------------------------------------------------------------------
  // Device-code flow: the machine mints the claim link itself, a signed-in
  // browser names the machine at kanna.sh/machine?pair=…, and the machine's
  // next poll returns the same credentials `/pair` would have.
  // -------------------------------------------------------------------------

  test("device code: machine mints a claim link → browser claims → machine polls credentials", async () => {
    const client = createCloudApiClient({ controlUrl: `${controlBase}/api/cloud` })
    const issued = await client.requestDeviceCode("Wire E2E Laptop")
    expect(issued.code.length).toBeGreaterThan(6)
    expect(issued.deviceToken).not.toBe(issued.code)
    const claimUrl = new URL(issued.claimUrl)
    expect(claimUrl.pathname).toBe("/machine")
    expect(claimUrl.searchParams.get("pair")).toBe(issued.code)

    // Nothing claimed yet.
    expect((await client.pollDeviceCode(issued.deviceToken)).status).toBe("pending")

    // Browser half: the claim page reads what's waiting…
    const lookup = await proxyFetch(`/api/cloud/device-code/${issued.code}`, { host: "kanna.sh" })
    expect(lookup.status).toBe(200)
    const waiting = await lookup.json() as { suggestedName: string | null; machine: unknown }
    expect(waiting.suggestedName).toBe("Wire E2E Laptop")
    expect(waiting.machine).toBeNull()

    // …the code alone must not be enough to collect credentials.
    const unauthenticatedLookup = await proxyFetch(`/api/cloud/device-code/${issued.code}`, {
      host: "kanna.sh",
      session: false,
    })
    expect(unauthenticatedLookup.status).toBe(401)

    cfCalls.length = 0
    const claim = await proxyFetch(`/api/cloud/device-code/${issued.code}/claim`, {
      method: "POST",
      host: "kanna.sh",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subdomain: CLAIM_SUBDOMAIN }),
    })
    expect(claim.status).toBe(201)
    const claimed = await claim.json() as { machine: { id: string; subdomain: string; name: string } }
    expect(claimed.machine.subdomain).toBe(CLAIM_SUBDOMAIN)
    expect(claimed.machine.name).toBe("Wire E2E Laptop")

    // Claiming provisions the same transport the dashboard path does.
    const paths = cfCalls.map((call) => `${call.method} ${call.path}`)
    expect(paths.some((p) => p.startsWith("POST") && p.includes("/cfd_tunnel"))).toBe(true)
    expect(paths.some((p) => p.includes("/dns_records"))).toBe(true)

    const result = await client.pollDeviceCode(issued.deviceToken)
    expect(result.status).toBe("claimed")
    expect(result.pairing?.subdomain).toBe(CLAIM_SUBDOMAIN)
    expect(result.pairing?.appOrigin).toBe(`https://${CLAIM_SUBDOMAIN}.kanna.sh`)
    expect(result.pairing?.tunnelToken).toBe("wire-connector-token")
    expect([`tun-${claimed.machine.id}.kanna-tunnel.com`, `tun-${claimed.machine.id}.kanna.sh`]).toContain(result.pairing?.tunnelHost ?? "")
    expect(result.pairing?.machineToken).toBeTruthy()

    // The credentials are handed out exactly once.
    await expect(client.pollDeviceCode(issued.deviceToken)).rejects.toThrow()

    // Cleanup so the subdomain doesn't linger for reruns of this suite.
    await createCloudApiClient({ controlUrl: `${controlBase}/api/cloud` })
      .removeMachine(result.pairing!.machineToken)
  }, 30_000)

  test("device code: an unknown code is rejected on both halves", async () => {
    const client = createCloudApiClient({ controlUrl: `${controlBase}/api/cloud` })
    await expect(client.pollDeviceCode("not-a-real-device-token")).rejects.toThrow()

    const lookup = await proxyFetch("/api/cloud/device-code/ZZZZZZZZZZZZ", { host: "kanna.sh" })
    expect(lookup.status).toBe(404)
  })
})

if (missing.length > 0) {
  test("wire e2e (skipped)", () => {
    console.warn(`Skipping kanna ↔ kanna-site wire e2e — missing: ${missing.join(", ")}`)
    expect(true).toBe(true)
  })
}
