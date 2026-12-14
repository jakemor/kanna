import { describe, expect, test } from "bun:test"
import type { PeerTurnEvent } from "../shared/protocol"
import { PROTOCOL_VERSION } from "../shared/types"
import { createEmptyState } from "./events"
import { PEER_SOCKET_LEASE_CLOSE, PEER_SOCKET_REVOKED_CLOSE } from "./peer-socket"
import { createWsRouter } from "./ws-router"

/**
 * The main machine's read-only socket on a worker (peer-socket.ts), as the
 * worker's router serves it: what it may subscribe to and send, how long it
 * lives, and the `peer.turn` events it is pushed.
 */

class FakeSocket {
  readonly sent: Array<Record<string, any>> = []
  closed: { code?: number; reason?: string } | null = null
  readonly data: Record<string, any>

  constructor(peer?: { caller: string; mintedAt: number }) {
    this.data = { subscriptions: new Map(), snapshotSignatures: new Map(), ...(peer ? { peer } : {}) }
  }

  send(message: string) {
    this.sent.push(JSON.parse(message))
  }

  close(code?: number, reason?: string) {
    this.closed = { code, reason }
  }
}

function createRouter(overrides: Record<string, unknown> = {}) {
  const state = createEmptyState()
  state.projectsById.set("project-1", { id: "project-1", localPath: "/tmp/project", title: "Project", createdAt: 1, updatedAt: 1 })
  for (const id of ["chat-1", "chat-2"]) {
    state.chatsById.set(id, {
      id, projectId: "project-1", title: id, createdAt: 1, updatedAt: 1, unread: false,
      provider: null, planMode: false, autoPlan: false, sessionToken: null, lastTurnOutcome: null,
      ...(id === "chat-2" ? { peerMachine: "main-mbp" } : {}),
    } as never)
  }
  const entries = [{ _id: "p1", createdAt: 1, kind: "user_prompt", content: "hi" }]
  const store = {
    state,
    getSidebarProjectOrder: () => [],
    pruneStaleEmptyChats: async () => [],
    getChat: (chatId: string) => state.chatsById.get(chatId) ?? null,
    getProject: (projectId: string) => state.projectsById.get(projectId) ?? null,
    getClientTranscript: () => ({ messages: entries, startIndex: 0, readAnchor: null }),
    getEntryIdAt: () => null,
    getInitialTranscriptWindowStart: () => 0,
    widenTranscriptWindowStart: (_chatId: string, current: number) => current,
    getEntriesById: () => [],
  }
  return createWsRouter({
    store: store as never,
    diffStore: { getProjectSnapshot: () => null, getSnapshotVersion: () => 0 } as never,
    worktreeProbe: { getStates: () => new Map(), getRepoLabels: () => new Map(), getProjectsWithoutRepo: () => new Set() },
    agent: { getActiveStatuses: () => new Map(), getDrainingChatIds: () => new Set() } as never,
    terminals: { getSnapshot: () => null, onEvent: () => () => {} } as never,
    keybindings: { getSnapshot: () => ({ bindings: {} }), onChange: () => () => {} } as never,
    appSettings: {
      getSnapshot: () => ({ transcript: { windowAssistantMessages: 50 } }),
      onChange: () => () => {},
    } as never,
    llmProvider: {} as never,
    refreshDiscovery: async () => [],
    getDiscoveredProjects: () => [],
    machineDisplayName: "Worker",
    updateManager: null,
    ...overrides,
  })
}

const subscribe = (id: string, topic: Record<string, unknown>) => JSON.stringify({ v: PROTOCOL_VERSION, type: "subscribe", id, topic })
const command = (id: string, body: Record<string, unknown>) => JSON.stringify({ v: PROTOCOL_VERSION, type: "command", id, command: body })

describe("peer sockets", () => {
  test("subscribe to the chat list and chats only, and nothing is registered otherwise", async () => {
    const router = createRouter()
    const ws = new FakeSocket({ caller: "main-mbp", mintedAt: Date.now() })
    router.handleOpen(ws as never)

    for (const topic of [{ type: "terminal", terminalId: "t1" }, { type: "app-settings" }, { type: "project-git", projectId: "project-1" }, { type: "keybindings" }]) {
      await router.handleMessage(ws as never, subscribe(`sub-${topic.type}`, topic))
    }
    expect(ws.data.subscriptions.size).toBe(0)
    expect(ws.sent.every((message) => message.type === "error" && message.message === "Not available to another machine")).toBe(true)

    await router.handleMessage(ws as never, subscribe("sidebar", { type: "sidebar" }))
    await router.handleMessage(ws as never, subscribe("chat", { type: "chat", chatId: "chat-1" }))
    expect([...ws.data.subscriptions.keys()]).toEqual(["sidebar", "chat"])
    expect(ws.sent.filter((message) => message.type === "snapshot").map((message) => message.snapshot.type)).toEqual(["sidebar", "chat"])
  })

  test("only read commands run: writes, terminals, settings and raw debug data are refused", async () => {
    const created: string[] = []
    const router = createRouter({
      chatCommands: { delete: async (chatId: string) => { created.push(chatId); return {} } } as never,
    })
    const ws = new FakeSocket({ caller: "main-mbp", mintedAt: Date.now() })
    router.handleOpen(ws as never)

    const refused = [
      { type: "chat.delete", chatId: "chat-1" },
      { type: "chat.send", chatId: "chat-1", content: "rm -rf" },
      { type: "terminal.create", projectId: null, terminalId: "t", cols: 80, rows: 24, scrollback: 100 },
      { type: "settings.writeAppSettings", analyticsEnabled: true },
      { type: "secrets.list" },
      { type: "chat.getEntryDebugRaw", chatId: "chat-1", entryId: "p1" },
      { type: "chat.setReadAnchor", chatId: "chat-1", messageId: "p1", atEnd: true },
      { type: "fs.list" },
    ]
    for (const [index, body] of refused.entries()) await router.handleMessage(ws as never, command(`c${index}`, body))
    expect(created).toEqual([])
    expect(ws.sent).toHaveLength(refused.length)
    expect(ws.sent.every((message) => message.type === "error")).toBe(true)

    await router.handleMessage(ws as never, command("ping", { type: "system.ping" }))
    await router.handleMessage(ws as never, command("tools", { type: "chat.getToolEntries", chatId: "chat-1", entryIds: [] }))
    expect(ws.sent.slice(-2).map((message) => [message.type, message.id])).toEqual([["ack", "ping"], ["ack", "tools"]])
  })

  test("a browser's socket is not held to the list", async () => {
    const router = createRouter()
    const ws = new FakeSocket()
    router.handleOpen(ws as never)
    await router.handleMessage(ws as never, subscribe("settings", { type: "app-settings" }))
    expect(ws.data.subscriptions.has("settings")).toBe(true)
  })

  test("the lease closes the socket with the code main reconnects on", async () => {
    const router = createRouter({ peerSocketLeaseMs: 20 })
    const ws = new FakeSocket({ caller: "main-mbp", mintedAt: Date.now() })
    router.handleOpen(ws as never)
    expect(ws.closed).toBeNull()
    await Bun.sleep(40)
    expect(ws.closed?.code).toBe(PEER_SOCKET_LEASE_CLOSE)
  })

  test("the lease counts from the mint, not the open", () => {
    const router = createRouter({ peerSocketLeaseMs: 60_000 })
    const ws = new FakeSocket({ caller: "main-mbp", mintedAt: Date.now() - 61_000 })
    router.handleOpen(ws as never)
    return Bun.sleep(5).then(() => expect(ws.closed?.code).toBe(PEER_SOCKET_LEASE_CLOSE))
  })

  test("a new caller closes every other caller's sockets at once, and leaves browsers alone", () => {
    const router = createRouter()
    const old = new FakeSocket({ caller: "old-main", mintedAt: Date.now() })
    const browser = new FakeSocket()
    router.handleOpen(old as never)
    router.handleOpen(browser as never)

    const fresh = new FakeSocket({ caller: "new-main", mintedAt: Date.now() })
    router.handleOpen(fresh as never)
    expect(old.closed?.code).toBe(PEER_SOCKET_REVOKED_CLOSE)
    expect(fresh.closed).toBeNull()
    expect(browser.closed).toBeNull()

    // A peer call (or a mint) from a caller does the same.
    router.peerCallerSeen("third-main")
    expect(fresh.closed?.code).toBe(PEER_SOCKET_REVOKED_CLOSE)
    router.dispose()
    for (const ws of [old, fresh, browser]) router.handleClose(ws as never)
  })

  test("deleting a caller's link chat closes that caller's sockets", async () => {
    const router = createRouter({
      chatCommands: { delete: async () => ({ result: undefined }) } as never,
    })
    const peer = new FakeSocket({ caller: "main-mbp", mintedAt: Date.now() })
    const browser = new FakeSocket()
    router.handleOpen(peer as never)
    router.handleOpen(browser as never)

    await router.handleMessage(browser as never, command("del-1", { type: "chat.delete", chatId: "chat-1" }))
    expect(peer.closed).toBeNull()
    // chat-2 is main-mbp's link chat (`peerMachine`).
    await router.handleMessage(browser as never, command("del-2", { type: "chat.delete", chatId: "chat-2" }))
    expect(peer.closed?.code).toBe(PEER_SOCKET_REVOKED_CLOSE)
    expect(browser.closed).toBeNull()
    router.handleClose(peer as never)
  })

  test("a chat gets its standing on subscribe and on every change, when the worker gives one", async () => {
    const states = new Map<string, PeerTurnEvent>()
    states.set("chat-1", { type: "peer.turn", chatId: "chat-1", status: "running", secretRequests: [], canWrite: true })
    const router = createRouter({
      peerTurnState: (caller: string, chatId: string) => (caller === "main-mbp" ? states.get(chatId) ?? null : null),
    })
    const ws = new FakeSocket({ caller: "main-mbp", mintedAt: Date.now() })
    router.handleOpen(ws as never)
    await router.handleMessage(ws as never, subscribe("own", { type: "chat", chatId: "chat-1" }))
    await router.handleMessage(ws as never, subscribe("other", { type: "chat", chatId: "chat-2" }))

    const events = () => ws.sent.filter((message) => message.type === "event")
    expect(events()).toEqual([{ v: PROTOCOL_VERSION, type: "event", id: "own", event: states.get("chat-1") }])

    // A pull: pushed at once, with no transcript change behind it.
    states.set("chat-1", { type: "peer.turn", chatId: "chat-1", status: "running", secretRequests: [{ id: "r1", keys: ["API_KEY"], key: "k" }], canWrite: true })
    router.pushPeerTurnState("chat-1")
    expect(events().at(-1)?.event.secretRequests).toEqual([{ id: "r1", keys: ["API_KEY"], key: "k" }])

    // Unchanged: nothing more is sent.
    const count = events().length
    router.pushPeerTurnState("chat-1")
    await router.broadcastSnapshots()
    expect(events()).toHaveLength(count)

    // A resubscribe after a reconnect replays the pull still waiting.
    await router.handleMessage(ws as never, subscribe("own", { type: "chat", chatId: "chat-1" }))
    expect(events()).toHaveLength(count + 1)
    expect(events().at(-1)?.event.secretRequests).toHaveLength(1)
    expect(events().every((message) => message.id === "own")).toBe(true)
  })

  test("a browser socket on the same chat never sees peer.turn events or secret requests", async () => {
    const router = createRouter({
      peerTurnState: () => ({ type: "peer.turn", chatId: "chat-1", status: "running", secretRequests: [{ id: "r1", keys: ["K"], key: "k" }], canWrite: true }),
    })
    const browser = new FakeSocket()
    router.handleOpen(browser as never)
    await router.handleMessage(browser as never, subscribe("chat", { type: "chat", chatId: "chat-1" }))
    router.pushPeerTurnState("chat-1")
    await router.broadcastSnapshots()
    expect(browser.sent.some((message) => message.type === "event")).toBe(false)
  })
})
