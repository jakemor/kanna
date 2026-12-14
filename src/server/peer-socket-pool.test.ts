import { describe, expect, test } from "bun:test"
import type { ChatSnapshot } from "../shared/types"
import { PeerCallError } from "./peer-client"
import { createPeerSocketPool, type PeerSocketPoolDeps } from "./peer-socket-pool"
import { PEER_SOCKET_LEASE_CLOSE } from "./peer-socket"

/** A WebSocket the test drives: it records what the pool sends and opens, pushes and closes on command. */
class FakeSocket {
  static all: FakeSocket[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  sent: Array<Record<string, unknown>> = []
  closed: number | null = null
  constructor(readonly url: string) {
    FakeSocket.all.push(this)
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close(code = 1000) {
    if (this.closed !== null) return
    this.closed = code
    this.onclose?.({ code })
  }
  open() {
    this.onopen?.()
  }
  push(envelope: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ...envelope }) })
  }
  /** Closed by the worker. */
  end(code: number) {
    this.closed = code
    this.onclose?.({ code })
  }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(1)
  expect(check()).toBe(true)
}

function pool(overrides: Partial<PeerSocketPoolDeps> = {}) {
  FakeSocket.all = []
  const minted: string[] = []
  const deps: PeerSocketPoolDeps = {
    endpoint: async (machine) => {
      minted.push(machine)
      return { wsUrl: `wss://${machine}.kanna.sh/ws`, connectToken: `token-${minted.length}`, expiresInMs: 60_000, peerCaller: "main" }
    },
    supports: async () => true,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    idleCloseMs: 20,
    retryFirstMs: 5,
    retryMaxMs: 20,
    unavailableRetryMs: 10_000,
    ...overrides,
  }
  return { sockets: createPeerSocketPool(deps), minted }
}

function chat(startIndex: number, ids: string[]): ChatSnapshot {
  return {
    runtime: { chatId: "w1" },
    messages: ids.map((_id) => ({ _id, kind: "assistant_text", text: _id })),
    startIndex,
    queuedMessages: [],
  } as unknown as ChatSnapshot
}

describe("peer socket pool", () => {
  test("one socket per worker, opened with kanna.sh's URL and token, shared by watchers of a topic", async () => {
    const { sockets, minted } = pool()
    const seen: string[] = []
    const stop1 = sockets.subscribe("studio", { type: "chat", chatId: "w1" }, { snapshot: () => seen.push("a") })
    const stop2 = sockets.subscribe("studio", { type: "chat", chatId: "w1" }, { snapshot: () => seen.push("b") })
    await until(() => FakeSocket.all.length === 1)
    const ws = FakeSocket.all[0]!
    expect(ws.url).toBe("wss://studio.kanna.sh/ws?token=token-1")
    expect(minted).toEqual(["studio"])
    ws.open()
    expect(ws.sent).toEqual([{ v: 1, type: "subscribe", id: expect.any(String), topic: { type: "chat", chatId: "w1" } }])
    const id = ws.sent[0]!.id
    ws.push({ type: "snapshot", id, snapshot: { type: "chat", data: chat(0, ["e1"]) } })
    expect(seen).toEqual(["a", "b"])

    // The worker's subscription goes when the last watcher does.
    stop1()
    expect(ws.sent.map((each) => each.type)).toEqual(["subscribe"])
    stop2()
    expect(ws.sent.at(-1)).toEqual({ v: 1, type: "unsubscribe", id })
    sockets.dispose()
  })

  test("closes a while after nothing watches, and opens again for the next watcher", async () => {
    const { sockets, minted } = pool()
    const stop = sockets.subscribe("studio", { type: "sidebar" }, {})
    await until(() => FakeSocket.all.length === 1)
    FakeSocket.all[0]!.open()
    stop()
    expect(FakeSocket.all[0]!.closed).toBeNull()
    await until(() => FakeSocket.all[0]!.closed === 1000)
    sockets.subscribe("studio", { type: "sidebar" }, {})
    await until(() => FakeSocket.all.length === 2)
    expect(minted).toHaveLength(2)
    sockets.dispose()
  })

  test("a watcher back inside the idle wait keeps the socket", async () => {
    const { sockets } = pool({ idleCloseMs: 30 })
    const stop = sockets.subscribe("studio", { type: "sidebar" }, {})
    await until(() => FakeSocket.all.length === 1)
    FakeSocket.all[0]!.open()
    stop()
    sockets.subscribe("studio", { type: "sidebar" }, {})
    await Bun.sleep(50)
    expect(FakeSocket.all).toHaveLength(1)
    expect(FakeSocket.all[0]!.closed).toBeNull()
    sockets.dispose()
  })

  test("the lease's end mints again at once and resubscribes from the window held", async () => {
    const { sockets, minted } = pool({ retryFirstMs: 10_000 })
    const folded: ChatSnapshot[] = []
    sockets.subscribe("studio", { type: "chat", chatId: "w1" }, { snapshot: (snapshot) => folded.push(snapshot.data as ChatSnapshot) })
    await until(() => FakeSocket.all.length === 1)
    const first = FakeSocket.all[0]!
    first.open()
    const id = first.sent[0]!.id
    first.push({ type: "snapshot", id, snapshot: { type: "chat", data: chat(4, ["e4", "e5"]) } })
    first.end(PEER_SOCKET_LEASE_CLOSE)
    await until(() => FakeSocket.all.length === 2)
    expect(minted).toHaveLength(2)
    const second = FakeSocket.all[1]!
    second.open()
    expect(second.sent[0]).toMatchObject({ type: "subscribe", id, topic: { type: "chat", chatId: "w1", cachedSpan: { start: 4, end: 6, endEntryId: "e5" } } })
    sockets.dispose()
  })

  test("any other close reconnects after a wait that grows", async () => {
    const { sockets } = pool({ retryFirstMs: 15 })
    sockets.subscribe("studio", { type: "sidebar" }, {})
    await until(() => FakeSocket.all.length === 1)
    FakeSocket.all[0]!.end(1006)
    await Bun.sleep(5)
    expect(FakeSocket.all).toHaveLength(1)
    await until(() => FakeSocket.all.length === 2)
    sockets.dispose()
  })

  test("tries that never open make the worker unavailable, so a turn can fall back to reading on a timer", async () => {
    const { sockets } = pool({ retryFirstMs: 1, maxFailedAttempts: 3 })
    const heard: string[] = []
    sockets.subscribe("studio", { type: "sidebar" }, { unavailable: (error) => heard.push(error.message) })
    for (let tries = 1; tries <= 3; tries++) {
      await until(() => FakeSocket.all.length === tries)
      FakeSocket.all[tries - 1]!.end(1006)
    }
    await until(() => heard.length === 1)
    expect(heard[0]).toContain("No live connection to studio")
    sockets.dispose()
  })

  test("a frame over the cap closes the socket and is not handled", async () => {
    const { sockets } = pool({ maxFrameBytes: 64, retryFirstMs: 10_000 })
    const seen: unknown[] = []
    sockets.subscribe("studio", { type: "sidebar" }, { snapshot: (snapshot) => seen.push(snapshot) })
    await until(() => FakeSocket.all.length === 1)
    const ws = FakeSocket.all[0]!
    ws.open()
    ws.push({ type: "snapshot", id: ws.sent[0]!.id, snapshot: { type: "sidebar", data: { padding: "x".repeat(200) } } })
    expect(ws.closed).toBe(1009)
    expect(seen).toEqual([])
    sockets.dispose()
  })

  test("a worker too old for a socket is unavailable: watchers hear it, commands reject, nothing is minted", async () => {
    const { sockets, minted } = pool({ supports: async () => false })
    const heard: string[] = []
    sockets.subscribe("studio", { type: "chat", chatId: "w1" }, { unavailable: (error) => heard.push(error.name) })
    await until(() => heard.length === 1)
    expect(heard).toEqual(["PeerSocketUnavailableError"])
    expect(minted).toEqual([])
    expect(FakeSocket.all).toEqual([])
    await expect(sockets.command("studio", { type: "system.ping" })).rejects.toThrow(/too old/)
    sockets.dispose()
  })

  test("a final refusal from kanna.sh is unavailable too; a passing one is retried", async () => {
    let calls = 0
    const { sockets } = pool({
      endpoint: async () => {
        calls += 1
        throw new PeerCallError("studio is not a machine this one can delegate to.", { final: calls > 1, status: calls > 1 ? 403 : 502 })
      },
    })
    const heard: string[] = []
    sockets.subscribe("studio", { type: "sidebar" }, { unavailable: (error) => heard.push(error.message) })
    await until(() => heard.length === 1)
    expect(calls).toBe(2)
    expect(heard[0]).toContain("not a machine")
    sockets.dispose()
  })

  test("a command is answered by its ack or its error, and is sent once the socket opens", async () => {
    const { sockets } = pool()
    const answer = sockets.command("studio", { type: "chat.getToolEntries", chatId: "w1", toolIds: ["t1"] } as never)
    const refused = sockets.command("studio", { type: "system.ping" })
    await until(() => FakeSocket.all.length === 1)
    const ws = FakeSocket.all[0]!
    expect(ws.sent).toEqual([])
    ws.open()
    expect(ws.sent.map((each) => each.type)).toEqual(["command", "command"])
    ws.push({ type: "ack", id: ws.sent[0]!.id, result: [{ _id: "t1" }] })
    ws.push({ type: "error", id: ws.sent[1]!.id, message: "Not available to another machine" })
    expect(await answer).toEqual([{ _id: "t1" }])
    await expect(refused).rejects.toThrow("Not available to another machine")
    // Nothing else holds the socket: it goes after the idle wait.
    await until(() => ws.closed === 1000)
    sockets.dispose()
  })

  test("a command times out, and a close rejects one already sent", async () => {
    const { sockets } = pool({ retryFirstMs: 10_000 })
    const slow = sockets.command("studio", { type: "system.ping" }, { timeoutMs: 10 })
    await expect(slow).rejects.toThrow(/did not answer/)
    const cut = sockets.command("studio", { type: "system.ping" })
    await until(() => FakeSocket.all.length === 1)
    FakeSocket.all[0]!.open()
    FakeSocket.all[0]!.end(1006)
    await expect(cut).rejects.toThrow(/closed/)
    sockets.dispose()
  })

  test("peer.turn events reach the chat's watchers", async () => {
    const { sockets } = pool()
    const turns: string[] = []
    sockets.subscribe("studio", { type: "chat", chatId: "w1" }, { turn: (event) => turns.push(event.status) })
    await until(() => FakeSocket.all.length === 1)
    const ws = FakeSocket.all[0]!
    ws.open()
    ws.push({ type: "event", id: ws.sent[0]!.id, event: { type: "peer.turn", chatId: "w1", status: "running", secretRequests: [], canWrite: true } })
    expect(turns).toEqual(["running"])
    sockets.dispose()
  })
})
