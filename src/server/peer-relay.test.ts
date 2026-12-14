import { describe, expect, test } from "bun:test"
import type { ClientCommand, ServerSnapshot } from "../shared/protocol"
import type { ChatSnapshot } from "../shared/types"
import { createPeerRelay, handleRelayedFile } from "./peer-relay"
import type { PeerSubscriptionListener } from "./peer-socket-pool"

/** The worker's snapshot of its chat w1, in its project there, with a picture and a sub-chat. */
function workerSnapshot(): ChatSnapshot {
  return {
    runtime: {
      chatId: "w1",
      projectId: "p-worker",
      localPath: "/srv/app",
      parentChatId: "w0",
      schedules: [{ id: "s1" }],
      subagents: [{ chatId: "w2", title: "Tests" }],
    },
    messages: [
      { _id: "e1", kind: "assistant_text", text: "Look: ![shot](/api/chats/w1/media/shot.png)" },
      { _id: "e2", kind: "assistant_text", text: "No media here." },
    ],
    startIndex: 0,
    queuedMessages: [{ id: "q-worker", content: "theirs" }],
  } as unknown as ChatSnapshot
}

function setup() {
  const listeners = new Map<string, PeerSubscriptionListener>()
  const commands: Array<{ machine: string; command: ClientCommand }> = []
  const changed: string[] = []
  const answers: Record<string, unknown> = {}
  const relay = createPeerRelay({
    store: {
      getChat: (id: string) => id === "local-1"
        ? { id, projectId: "p-main", parentChatId: "main-parent", sessionToken: "w1:3", remote: { machine: "studio", projectId: "p-worker", delegator: false } }
        : undefined,
      getProject: (id: string) => id === "p-main" ? { id, localPath: "/home/me/app" } : undefined,
      getQueuedMessages: (id: string) => id === "local-1" ? [{ id: "q-local", content: "mine" }] : [],
    } as never,
    pool: {
      subscribe(machine, topic, listener) {
        listeners.set(`${machine}:${topic.type === "chat" ? topic.chatId : topic.type}`, listener)
        return () => listeners.delete(`${machine}:${topic.type === "chat" ? topic.chatId : topic.type}`)
      },
      async command(machine, command) {
        commands.push({ machine, command })
        return answers[command.type]
      },
    },
    appOrigin: async () => "https://studio.kanna.sh",
    onChange: (id) => changed.push(id),
  })
  const push = (key: string, data: ChatSnapshot) => listeners.get(key)!.snapshot!({ type: "chat", data } as ServerSnapshot)
  return { relay, listeners, commands, changed, answers, push }
}

describe("peer relay", () => {
  test("targets: a stand-in names the worker's chat by its session token; a peer id opens read-only", () => {
    const { relay } = setup()
    expect(relay.target("local-1")).toMatchObject({ machine: "studio", chatId: "w1", local: { id: "local-1" } })
    expect(relay.target("peer.studio.w9")).toEqual({ machine: "studio", chatId: "w9", local: null })
    expect(relay.target("plain-local")).toBeNull()
    expect(relay.target("peer.Studio.w9")).toBeNull()
  })

  test("a delegated chat's view: ids, project and path are this machine's, and the worker's are under remote", async () => {
    const { relay, push, changed } = setup()
    relay.retain("local-1")
    await Bun.sleep(1)
    const pushed = workerSnapshot()
    push("studio:w1", pushed)
    const view = relay.view("local-1")!
    expect(view.runtime).toMatchObject({
      chatId: "local-1",
      projectId: "p-main",
      localPath: "/home/me/app",
      parentChatId: "main-parent",
      subagents: [{ chatId: "peer.studio.w2", title: "Tests" }],
      remote: { machine: "studio", chatId: "w1", projectId: "p-worker", localPath: "/srv/app", delegated: true, appUrl: "https://studio.kanna.sh/chat/w1" },
    })
    expect(view.runtime).not.toHaveProperty("schedules")
    // Media is fetched through this machine; entries without any are the worker's objects.
    expect((view.messages[0] as { text: string }).text).toBe("Look: ![shot](/api/chats/local-1/media/shot.png)")
    expect(view.messages[1]).toBe(pushed.messages[1]!)
    // Messages queued here are shown beside the worker's.
    expect(view.queuedMessages.map((each) => (each as { id: string }).id)).toEqual(["q-worker", "q-local"])
    expect(changed).toContain("local-1")
  })

  test("a read-only view keeps the worker's project, has no parent here, and merges no queue", () => {
    const { relay, push } = setup()
    relay.retain("peer.studio.w1")
    push("studio:w1", workerSnapshot())
    const view = relay.view("peer.studio.w1")!
    expect(view.runtime).toMatchObject({ chatId: "peer.studio.w1", projectId: "p-worker", localPath: "/srv/app", remote: { delegated: false } })
    expect(view.runtime).not.toHaveProperty("parentChatId")
    expect(view.queuedMessages).toHaveLength(1)
    expect((view.messages[0] as { text: string }).text).toContain("/api/chats/peer.studio.w1/media/shot.png")
  })

  test("the view is built once per worker snapshot", () => {
    const { relay, push } = setup()
    relay.retain("peer.studio.w1")
    push("studio:w1", workerSnapshot())
    expect(relay.view("peer.studio.w1")).toBe(relay.view("peer.studio.w1"))
  })

  test("retain and release share one subscription; ready waits for the window or the worker's no", async () => {
    const { relay, listeners, push } = setup()
    relay.retain("peer.studio.w1")
    relay.retain("peer.studio.w1")
    expect(listeners.size).toBe(1)
    let ready = false
    void relay.ready("peer.studio.w1", 1_000).then(() => { ready = true })
    await Bun.sleep(1)
    expect(ready).toBe(false)
    push("studio:w1", workerSnapshot())
    await Bun.sleep(1)
    expect(ready).toBe(true)
    relay.release("peer.studio.w1")
    expect(listeners.size).toBe(1)
    relay.release("peer.studio.w1")
    expect(listeners.size).toBe(0)
    expect(relay.view("peer.studio.w1")).toBeNull()

    relay.retain("peer.studio.w3")
    listeners.get("studio:w3")!.unavailable!(new Error("too old"))
    await relay.ready("peer.studio.w3", 1_000)
    expect(relay.view("peer.studio.w3")).toBeNull()
  })

  test("offline: the stand-in's transcript, marked as the worker's chat", () => {
    const { relay } = setup()
    const data = { runtime: { chatId: "local-1" }, messages: [] } as unknown as ChatSnapshot
    expect(relay.offline("local-1", data).runtime.remote).toEqual({ machine: "studio", chatId: "w1", projectId: "p-worker", localPath: "", delegated: true })
    expect(relay.offline("plain", data)).toBe(data)
  })

  test("reads go to the worker under its chat id, and tool bodies come back with this machine's media URLs", async () => {
    const { relay, commands, answers } = setup()
    relay.retain("local-1")
    answers["chat.getToolEntries"] = [{ _id: "t1", kind: "tool_result", content: "/api/chats/w1/media/a.png" }]
    const entries = await relay.command("local-1", { type: "chat.getToolEntries", chatId: "local-1", toolIds: ["t1"] } as never)
    expect(commands[0]).toEqual({ machine: "studio", command: { type: "chat.getToolEntries", chatId: "w1", toolIds: ["t1"] } as never })
    expect(entries).toEqual([{ _id: "t1", kind: "tool_result", content: "/api/chats/local-1/media/a.png" }])
    expect(relay.forwards("chat.loadOlder")).toBe(true)
    expect(relay.forwards("chat.send")).toBe(false)
    await expect(relay.command("peer.studio.w5", { type: "chat.loadOlder", chatId: "peer.studio.w5" } as never)).rejects.toThrow(/not open/)
  })

  test("files and media are asked of the worker by its project and chat", async () => {
    const { relay, commands, push } = setup()
    await relay.readMedia("peer.studio.w1", "shot.png")
    expect(commands.at(-1)!.command).toEqual({ type: "peer.readMedia", chatId: "w1", name: "shot.png" })
    // Before the worker's snapshot, the stand-in's record says the project.
    await relay.readFile("local-1", "src/a.ts")
    expect(commands.at(-1)!.command).toEqual({ type: "peer.readFile", projectId: "p-worker", path: "src/a.ts" })
    relay.retain("peer.studio.w1")
    push("studio:w1", workerSnapshot())
    await relay.readFile("peer.studio.w1", "README.md")
    expect(commands.at(-1)!.command).toEqual({ type: "peer.readFile", projectId: "p-worker", path: "README.md" })
    await expect(relay.readFile("peer.studio.w7", "x")).rejects.toThrow(/not said which project/)
  })
})

describe("relayed file routes", () => {
  function relayAnswering(answer: () => Promise<unknown>) {
    return {
      target: (id: string) => id.startsWith("peer.") ? { machine: "studio", chatId: "w1", local: null } : null,
      readFile: answer,
      readMedia: answer,
    } as never
  }
  const get = (path: string) => [new Request(`http://localhost${path}`), new URL(`http://localhost${path}`)] as const

  test("serves the worker's bytes with this machine's headers", async () => {
    const relay = relayAnswering(async () => ({ contentType: "image/png", size: 3, base64: Buffer.from("png").toString("base64") }))
    const response = (await handleRelayedFile(...get("/api/chats/peer.studio.w1/media/shot.png"), relay))!
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("png")
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("content-type")).toBe("image/png")
  })

  test("a content type the worker made up is not passed on", async () => {
    const relay = relayAnswering(async () => ({ contentType: "text/html\r\nSet-Cookie: a=b", size: 1, base64: "YQ==" }))
    const response = (await handleRelayedFile(...get("/api/chats/peer.studio.w1/files/a.html/content"), relay))!
    expect(response.headers.get("content-type")).not.toContain("html")
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  test("errors map to statuses; a chat here is left to the local routes", async () => {
    for (const [message, status] of [["File not found", 404], ["Invalid project file path", 400], ["The file is over 1 MiB. Open it on its own machine.", 413], ["studio did not answer within 30 s.", 502]] as const) {
      const response = (await handleRelayedFile(...get("/api/chats/peer.studio.w1/files/x/content"), relayAnswering(async () => { throw new Error(message) })))!
      expect(response.status).toBe(status)
    }
    expect(await handleRelayedFile(...get("/api/chats/local/media/a.png"), relayAnswering(async () => ({})))).toBeNull()
    expect(await handleRelayedFile(...get("/api/chats/peer.studio.w1/window"), relayAnswering(async () => ({})))).toBeNull()
  })
})
