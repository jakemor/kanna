import { describe, expect, test } from "bun:test"
import { CLOUD_PEER_BAD_ANSWER, CLOUD_PEER_NOT_MAIN, type CloudFleetResponse, type CloudMachineSummary } from "../shared/cloud-api"
import { createFleetCache } from "./cloud/fleet"
import type { CloudIdentity } from "./cloud/identity"
import { createPeerClient, NOT_MAIN_ERROR, PeerCallError } from "./peer-client"

const IDENTITY: CloudIdentity = {
  controlUrl: "https://control.test/api/cloud",
  machineToken: "machine-token",
  proxySecret: "proxy-secret",
  subdomain: "main-mac",
  appOrigin: "https://main-mac.kanna.sh",
  tunnelToken: "connector",
  tunnelHost: "tun-m1.kanna.sh",
  enabled: true,
}

function machine(subdomain: string, extra: Partial<CloudMachineSummary> = {}): CloudMachineSummary {
  return { subdomain, name: subdomain, appOrigin: `https://${subdomain}.kanna.sh`, online: true, lastSeenAt: 1, ...extra }
}

function client(options: {
  machines?: CloudMachineSummary[]
  identity?: CloudIdentity | null
  peer?: (url: string, init: RequestInit) => Response | Promise<Response>
}) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  let fleetCalls = 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    if (url.endsWith("/fleet")) {
      fleetCalls += 1
      const payload: CloudFleetResponse = { self: "main-mac", machines: options.machines ?? [] }
      return Response.json(payload)
    }
    return options.peer ? options.peer(url, init ?? {}) : Response.json({ ok: true })
  }) as typeof fetch
  const identity = options.identity === undefined ? IDENTITY : options.identity
  const peer = createPeerClient({ identity: () => identity, fleet: createFleetCache({ fetchImpl }), fetchImpl })
  return { peer, calls, fleetCalls: () => fleetCalls }
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    if (error instanceof PeerCallError) return error
    throw error
  }
  throw new Error("expected the call to fail")
}

describe("fleet", () => {
  test("this machine is main when kanna.sh marks it so, and the targets are the others that serve the peer tools", async () => {
    const { peer } = client({
      machines: [
        machine("main-mac", { main: true, peerApi: 1 }),
        machine("studio", { peerApi: 1 }),
        machine("box", { peerApi: 2, kind: "e2b", online: false }),
        machine("old-laptop"),
        machine("zero", { peerApi: 0 }),
      ],
    })
    const fleet = await peer.fleet()
    expect(fleet.isMain).toBe(true)
    expect(fleet.targets.map((entry) => entry.subdomain)).toEqual(["studio", "box"])
  })

  test("a machine that is not main has no targets", async () => {
    const { peer } = client({ machines: [machine("main-mac", { peerApi: 1 }), machine("studio", { main: true, peerApi: 1 })] })
    expect(await peer.fleet()).toEqual({ isMain: false, targets: [] })
  })

  test("an older control plane names no main, so nothing delegates", async () => {
    const { peer } = client({ machines: [machine("main-mac"), machine("studio")] })
    expect(await peer.fleet()).toEqual({ isMain: false, targets: [] })
  })

  test("an unpaired machine asks nobody", async () => {
    const { peer, calls } = client({ identity: null })
    expect(await peer.fleet()).toEqual({ isMain: false, targets: [] })
    expect(calls).toEqual([])
  })
})

describe("callPeer", () => {
  test("posts the input to kanna.sh's forward route with the machine token, and follows no redirect", async () => {
    const { peer, calls } = client({ peer: () => Response.json({ chatId: "w1" }) })
    expect(await peer.callPeer("studio", "create_chat", { message: "hi" })).toEqual({ chatId: "w1" })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://control.test/api/cloud/peer/studio/tools/create_chat")
    expect(calls[0]!.init.method).toBe("POST")
    expect(calls[0]!.init.redirect).toBe("manual")
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe("Bearer machine-token")
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ message: "hi" })
  })

  test("a 4xx is final, with the message the far side gave", async () => {
    const bad = client({ peer: () => Response.json({ error: 'Codex has no model "x".' }, { status: 400 }) })
    expect(await failure(bad.peer.callPeer("studio", "create_chat", {}))).toMatchObject({ final: true, status: 400, message: 'Codex has no model "x".' })

    // The worker's own miss is a plain-text 404.
    const gone = client({ peer: () => new Response("Not found", { status: 404 }) })
    const error = await failure(gone.peer.callPeer("studio", "read_chat", {}))
    expect(error).toMatchObject({ final: true, status: 404 })
    expect(error.message).toContain("studio")

    const revoked = client({ peer: () => Response.json({ error: "Unauthorized" }, { status: 401 }) })
    expect(await failure(revoked.peer.callPeer("studio", "read_chat", {}))).toMatchObject({ final: true, status: 401 })

    const tooBig = client({ peer: () => Response.json({ error: "Body too large" }, { status: 413 }) })
    expect(await failure(tooBig.peer.callPeer("studio", "create_chat", {}))).toMatchObject({ final: true, status: 413 })
  })

  test("an offline target, a server error and a network error can pass on a retry", async () => {
    const offline = client({ peer: () => Response.json({ error: "Machine offline" }, { status: 503 }) })
    expect(await failure(offline.peer.callPeer("studio", "read_chat", {}))).toMatchObject({ final: false, status: 503 })

    const broken = client({ peer: () => new Response("oops", { status: 500 }) })
    expect(await failure(broken.peer.callPeer("studio", "read_chat", {}))).toMatchObject({ final: false, status: 500 })

    const unreachable = client({ peer: () => { throw new TypeError("fetch failed") } })
    const error = await failure(unreachable.peer.callPeer("studio", "read_chat", {}))
    expect(error.final).toBe(false)
    expect(error.message).toContain("Could not reach studio")
  })

  test("a redirect is never followed and never retried: kanna.sh's 502 for one, or a 3xx itself", async () => {
    const viaControlPlane = client({ peer: () => Response.json({ error: "Bad answer from the machine", code: CLOUD_PEER_BAD_ANSWER }, { status: 502 }) })
    expect(await failure(viaControlPlane.peer.callPeer("studio", "read_chat", {}))).toMatchObject({ final: true, status: 502 })

    const direct = client({ peer: () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } }) })
    expect(await failure(direct.peer.callPeer("studio", "read_chat", {}))).toMatchObject({ final: true, status: 302 })
    expect(direct.calls).toHaveLength(1)
  })

  test("not being main is final, says where to change it, and drops the cached fleet", async () => {
    const { peer, fleetCalls } = client({
      machines: [machine("main-mac", { main: true, peerApi: 1 }), machine("studio", { peerApi: 1 })],
      peer: () => Response.json({ error: "nope", code: CLOUD_PEER_NOT_MAIN }, { status: 403 }),
    })
    await peer.fleet()
    await peer.fleet()
    expect(fleetCalls()).toBe(1)

    expect(await failure(peer.callPeer("studio", "create_chat", {}))).toMatchObject({ final: true, status: 403, message: NOT_MAIN_ERROR })
    // Not in 15 seconds: the next question goes to kanna.sh.
    await peer.fleet()
    expect(fleetCalls()).toBe(2)
  })

  test("a 403 for another reason keeps the cache and the server's message", async () => {
    const { peer, fleetCalls } = client({
      machines: [machine("main-mac", { main: true, peerApi: 1 })],
      peer: () => Response.json({ error: "Forbidden" }, { status: 403 }),
    })
    await peer.fleet()
    expect(await failure(peer.callPeer("studio", "create_chat", {}))).toMatchObject({ final: true, message: "Forbidden" })
    await peer.fleet()
    expect(fleetCalls()).toBe(1)
  })

  test("an unpaired machine cannot call, and says so", async () => {
    const { peer, calls } = client({ identity: null })
    expect(await failure(peer.callPeer("studio", "create_chat", {}))).toMatchObject({ final: true })
    expect(calls).toEqual([])
  })

  test("an abort from the caller ends the request", async () => {
    const controller = new AbortController()
    const { peer } = client({
      peer: (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      }),
    })
    const pending = failure(peer.callPeer("studio", "read_chat", {}, { signal: controller.signal }))
    controller.abort()
    expect((await pending).final).toBe(false)
  })

  test("any other 502 is the way there, and can pass", async () => {
    const edge = client({ peer: () => new Response("<html>Bad gateway</html>", { status: 502 }) })
    expect(await failure(edge.peer.callPeer("studio", "read_chat", {}))).toMatchObject({ final: false, status: 502 })
  })

  test("an answer is read up to 4 MiB, and one over is final", async () => {
    const huge = client({ peer: () => new Response(JSON.stringify({ text: "x".repeat(5 * 1024 * 1024) }), { status: 200 }) })
    const error = await failure(huge.peer.callPeer("studio", "read_chat", {}))
    expect(error.final).toBe(true)
    expect(error.message).toContain("over")

    // An error's words past 64 KiB are dropped; its status still decides.
    const loud = client({ peer: () => Response.json({ error: "y".repeat(100 * 1024) }, { status: 400 }) })
    expect(await failure(loud.peer.callPeer("studio", "read_chat", {}))).toMatchObject({ final: true, status: 400, message: "studio answered 400" })
  })

  test("a deadline that lands while the answer is being read is a timeout, not a bad answer", async () => {
    const encoder = new TextEncoder()
    const slow = createPeerClient({
      identity: () => IDENTITY,
      fleet: createFleetCache(),
      requestTimeoutMs: 30,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("{\"partial\":"))
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("The operation timed out.", "TimeoutError")))
        },
      }))) as unknown as typeof fetch,
    })
    const error = await failure(slow.callPeer("studio", "read_chat", {}))
    expect(error.final).toBe(false)
    expect(error.message).toContain("did not answer within")
    expect(error.message).not.toContain("not JSON")
  })
})

describe("peerSocketEndpoint", () => {
  const ANSWER = { wsUrl: "wss://tun-w1.kanna.sh/ws", connectToken: "tok-tok-tok-tok-tok", expiresInMs: 60_000, peerCaller: "main-mac" }

  test("asks kanna.sh's socket route with the machine token and returns a socket it will dial", async () => {
    const { peer, calls } = client({ peer: () => Response.json(ANSWER) })
    expect(await peer.peerSocketEndpoint("studio")).toEqual(ANSWER)
    expect(calls[0]!.url).toBe("https://control.test/api/cloud/peer/studio/ws-endpoint")
    expect(calls[0]!.init.method).toBe("POST")
    expect(calls[0]!.init.redirect).toBe("manual")
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe("Bearer machine-token")
  })

  test("fails closed on a token not bound to this machine, a plain socket, or another path", async () => {
    for (const answer of [
      { ...ANSWER, peerCaller: undefined },
      { ...ANSWER, peerCaller: "someone-else" },
      { ...ANSWER, wsUrl: "ws://tun-w1.kanna.sh/ws" },
      { ...ANSWER, wsUrl: "ws://127.0.0.1:3210/ws" },
      { ...ANSWER, wsUrl: "wss://tun-w1.kanna.sh/api/x" },
      { ...ANSWER, wsUrl: "https://tun-w1.kanna.sh/ws" },
      { ...ANSWER, connectToken: "" },
      { ...ANSWER, expiresInMs: 0 },
    ]) {
      const { peer } = client({ peer: () => Response.json(answer) })
      expect(await failure(peer.peerSocketEndpoint("studio"))).toMatchObject({ final: true })
    }
  })

  test("a plain ws: socket on loopback only with a control plane that is plain HTTP on loopback too", async () => {
    const local = { ...IDENTITY, controlUrl: "http://127.0.0.1:8787/api/cloud" }
    const answer = { ...ANSWER, wsUrl: "ws://127.0.0.1:4377/ws" }
    const fetchImpl = (async () => Response.json(answer)) as unknown as typeof fetch
    const peer = createPeerClient({ identity: () => local, fleet: createFleetCache({ fetchImpl }), fetchImpl })
    expect(await peer.peerSocketEndpoint("studio")).toEqual(answer)
  })

  test("the route's refusals come through as for a tool call", async () => {
    const old = client({ peer: () => Response.json({ error: "Not found" }, { status: 404 }) })
    expect(await failure(old.peer.peerSocketEndpoint("studio"))).toMatchObject({ final: true, status: 404 })
    const offline = client({ peer: () => Response.json({ error: "Machine is offline" }, { status: 503 }) })
    expect(await failure(offline.peer.peerSocketEndpoint("studio"))).toMatchObject({ final: false, status: 503 })
  })
})

describe("fleet when kanna.sh is down", () => {
  test("is unavailable, not \"not main\"", async () => {
    const fetchImpl = (async () => new Response("down", { status: 500 })) as unknown as typeof fetch
    const peer = createPeerClient({ identity: () => IDENTITY, fleet: createFleetCache({ fetchImpl }), fetchImpl })
    expect(await peer.fleet()).toEqual({ isMain: false, targets: [], unavailable: true })
  })
})
