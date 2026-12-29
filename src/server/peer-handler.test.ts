import { afterEach, describe, expect, test } from "bun:test"
import { CLOUD_PEER_TOOLS_PATH, PEER_API_VERSION, PEER_CALLER_HEADER, PROXY_AUTH_HEADER } from "../shared/cloud-api"
import { fakeControlPlane, startMachine, until, type TestMachine } from "./__fixtures__/peer-machines"
import type { CloudRequestClass } from "./cloud/guard"
import { EventStore } from "./event-store"
import { createPeerHandler, peerKeyedId, peerLinkChatId, peerNotFound } from "./peer-handler"
import { createSecretsInbox, sealSecrets } from "./peer-secrets"

/**
 * The worker's handler, called the way `server.ts` calls it: a request, its
 * URL and the class the cloud guard gave it. Behind it are the real store,
 * orchestrator and coordinator, with a provider whose turns end by hand.
 */

const CALLER = "main-mac"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function worker() {
  const machine = await startMachine(fakeControlPlane(), "studio")
  cleanups.push(machine.cleanup)
  return machine
}

interface CallOptions {
  requestClass?: CloudRequestClass
  caller?: string | null
  method?: string
  headers?: Record<string, string>
  path?: string
  rawBody?: BodyInit
}

function call(machine: Pick<TestMachine, "handle" | "identity">, tool: string, body: unknown = {}, options: CallOptions = {}) {
  const url = new URL(`https://${machine.identity.tunnelHost}${options.path ?? `${CLOUD_PEER_TOOLS_PATH}/${tool}`}`)
  const method = options.method ?? "POST"
  const caller = options.caller === undefined ? CALLER : options.caller
  return machine.handle(new Request(url, {
    method,
    headers: {
      "content-type": "application/json",
      [PROXY_AUTH_HEADER]: machine.identity.proxySecret,
      ...(caller !== null ? { [PEER_CALLER_HEADER]: caller } : {}),
      ...options.headers,
    },
    ...(method === "GET" ? {} : { body: options.rawBody ?? JSON.stringify(body) }),
  }), url, options.requestClass ?? "proxied")
}

async function ok<T = Record<string, unknown>>(response: Response | Promise<Response>) {
  const resolved = await response
  const text = await resolved.text()
  if (resolved.status !== 200) throw new Error(`expected 200, got ${resolved.status}: ${text}`)
  return JSON.parse(text) as T
}

/** Every miss must be this and nothing more: the status and body of a path that is not served. */
async function expectNotFound(response: Response | Promise<Response>) {
  const resolved = await response
  const expected = peerNotFound()
  expect(resolved.status).toBe(expected.status)
  expect(await resolved.text()).toBe(await expected.text())
  expect(resolved.headers.get("content-type")).toBe(expected.headers.get("content-type"))
}

function createInput(machine: TestMachine, extra: Record<string, unknown> = {}) {
  return { message: "fix the build", title: "Fix the build", delegator: false, projectId: machine.project.id, provider: "codex", ...extra }
}

describe("refusals", () => {
  test("a request that did not come through kanna.sh's proxy is not found, whatever its class", async () => {
    const machine = await worker()
    await expectNotFound(call(machine, "get_context", {}, { requestClass: "local" }))
    await expectNotFound(call(machine, "get_context", {}, { requestClass: "untrusted" }))
    await expectNotFound(call(machine, "create_chat", createInput(machine), { requestClass: "local" }))
    expect(machine.store.state.chatsById.size).toBe(0)
  })

  test("a proxied request with no caller header, or one that is not a subdomain, is not found", async () => {
    const machine = await worker()
    // What the browser proxy forwards: the proxy secret, and never the caller header.
    await expectNotFound(call(machine, "get_context", {}, { caller: null }))
    await expectNotFound(call(machine, "get_context", {}, { caller: "" }))
    await expectNotFound(call(machine, "get_context", {}, { caller: "not a subdomain" }))
    await expectNotFound(call(machine, "get_context", {}, { caller: "../etc" }))
    await expectNotFound(call(machine, "get_context", {}, { caller: "-leading" }))
  })

  test("a request with an Origin is a page's, and is not found", async () => {
    const machine = await worker()
    await expectNotFound(call(machine, "get_context", {}, { headers: { origin: machine.identity.appOrigin } }))
  })

  test("a tool outside the ones served, another method, or another path under the prefix is not found", async () => {
    const machine = await worker()
    for (const tool of ["update_chat", "set_schedule", "request_secrets", "GET_CONTEXT", "get_context/extra", ""]) {
      await expectNotFound(call(machine, tool))
    }
    await expectNotFound(call(machine, "get_context", {}, { method: "GET" }))
    await expectNotFound(call(machine, "get_context", {}, { method: "PUT" }))
    await expectNotFound(call(machine, "", {}, { path: "/api/peer/" }))
    await expectNotFound(call(machine, "", {}, { path: "/api/peer/other" }))
    await expectNotFound(call(machine, "", {}, { path: "/api/peer/tools" }))
  })

  test("a body over 1 MB is not found, counted as it arrives and not by its Content-Length", async () => {
    const machine = await worker()
    const big = JSON.stringify(createInput(machine, { message: "x".repeat(1024 * 1024) }))
    await expectNotFound(call(machine, "create_chat", {}, { rawBody: big }))
    await expectNotFound(call(machine, "create_chat", {}, { rawBody: big, headers: { "content-length": "10" } }))
    expect(machine.store.state.chatsById.size).toBe(0)
    // Just under the cap goes through.
    const fits = createInput(machine, { message: "x".repeat(1024 * 1024 - 1024) })
    expect((await call(machine, "create_chat", fits)).status).toBe(200)
  })

  test("a body that is not a JSON object is not found", async () => {
    const machine = await worker()
    await expectNotFound(call(machine, "get_context", {}, { rawBody: "{not json" }))
    await expectNotFound(call(machine, "get_context", {}, { rawBody: "[]" }))
    await expectNotFound(call(machine, "get_context", {}, { rawBody: "\"text\"" }))
  })

  test("a machine that is not paired serves nothing", async () => {
    const machine = await worker()
    const handle = createPeerHandler({
      store: machine.store,
      orchestrator: machine.orchestrator,
      commands: machine.commands,
      identity: () => null,
      machineName: "unpaired",
      push: () => {},
      secrets: () => machine.secrets,
    })
    await expectNotFound(call({ handle, identity: machine.identity }, "get_context"))
  })
})

describe("get_context", () => {
  test("says what can be started here, with no chat in it", async () => {
    const machine = await worker()
    const context = await ok(call(machine, "get_context"))
    expect(context).toMatchObject({
      machineName: "studio (name)",
      appOrigin: "https://studio.kanna.sh",
      peerApi: PEER_API_VERSION,
      projects: [{ projectId: machine.project.id, path: machine.project.localPath }],
      limits: { maxDepth: 3 },
    })
    expect((context.providers as Array<{ provider: string }>).map((entry) => entry.provider)).toContain("codex")
    expect(context).not.toHaveProperty("chat")
    expect(context).not.toHaveProperty("machines")
    // It makes no link chat: asking is not starting anything.
    expect(machine.store.state.chatsById.size).toBe(0)
  })
})

describe("create_chat", () => {
  test("makes a listed chat started by the link chat, and answers with where to open it", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string; appUrl: string; status: string; title: string }>(call(machine, "create_chat", createInput(machine)))
    expect(created).toMatchObject({ title: "Fix the build", status: "running", appUrl: `https://studio.kanna.sh/chat/${created.chatId}` })

    const linkId = peerLinkChatId(CALLER, 0)
    expect(linkId).toMatch(UUID)
    expect(machine.store.getChat(linkId)).toMatchObject({ title: CALLER, peerMachine: CALLER, projectId: machine.project.id })
    expect(machine.store.getChat(linkId)?.delegator).toBeUndefined()
    expect(machine.store.getChat(linkId)?.hidden).toBeUndefined()

    const chat = machine.store.getChat(created.chatId)!
    expect(chat).toMatchObject({ createdByChatId: linkId, title: "Fix the build" })
    // Not a sub-chat, so it is in the sidebar and owes nobody a report.
    expect(chat.parentChatId).toBeUndefined()
    expect(chat.hidden).toBeUndefined()
    expect(chat.reportOwed).toBeFalsy()
    await until(() => machine.codex.hasOpenTurn(created.chatId), "the delegated turn")
    expect(machine.codex.turn(created.chatId).content).toContain("fix the build")
  })

  test("the fields that would make the chat the caller's own, or send it on, are dropped", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine, {
      subchat: true,
      showInSidebar: false,
      adopt: true,
      machine: "a-third-machine",
    })))
    const chat = machine.store.getChat(created.chatId)!
    expect(chat.parentChatId).toBeUndefined()
    expect(chat.hidden).toBeUndefined()
    expect(chat.remote).toBeUndefined()
  })

  test("needs a project on this machine, and says so as an error that will not pass on a retry", async () => {
    const machine = await worker()
    const missing = await call(machine, "create_chat", createInput(machine, { projectId: undefined }))
    expect(missing.status).toBe(400)
    expect((await missing.json() as { error: string }).error).toContain("needs projectId")
    const unknown = await call(machine, "create_chat", createInput(machine, { projectId: "not-a-project" }))
    expect(unknown.status).toBe(400)
    expect((await unknown.json() as { error: string }).error).toContain("Project not-a-project not found on studio")
    // Refused before the link chat was made.
    expect(machine.store.state.chatsById.size).toBe(0)
  })

  test("a tool error comes back as a 400 with its message, not as a 200", async () => {
    const machine = await worker()
    const badModel = await call(machine, "create_chat", createInput(machine, { model: "a-model-only-main-has" }))
    expect(badModel.status).toBe(400)
    expect((await badModel.json() as { error: string }).error).toContain('has no model "a-model-only-main-has"')
    const noTitle = await call(machine, "create_chat", createInput(machine, { title: undefined }))
    expect(noTitle.status).toBe(400)
    expect((await noTitle.json() as { error: string }).error).toContain("create_chat needs a title")
  })

  test("two first calls at once make one link chat, and both chats", async () => {
    const machine = await worker()
    const [first, second] = await Promise.all([
      call(machine, "create_chat", createInput(machine, { title: "One" })),
      call(machine, "create_chat", createInput(machine, { title: "Two" })),
    ])
    const one = await ok<{ chatId: string }>(first)
    const two = await ok<{ chatId: string }>(second)
    const linkId = peerLinkChatId(CALLER, 0)
    expect(machine.store.getChat(one.chatId)?.createdByChatId).toBe(linkId)
    expect(machine.store.getChat(two.chatId)?.createdByChatId).toBe(linkId)
    const links = [...machine.store.state.chatsById.values()].filter((chat) => chat.peerMachine === CALLER)
    expect(links.map((chat) => chat.id)).toEqual([linkId])
  })

  test("the link chat's transcript is the audit log: a row per write, none for a read", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    const linkId = peerLinkChatId(CALLER, 0)
    const rows = () => machine.entries(linkId)
    expect(rows().map((entry) => entry.kind)).toEqual(["tool_call", "tool_result"])
    expect(rows()[0]).toMatchObject({ kind: "tool_call", tool: { toolName: "create_chat", rawInput: { message: "fix the build", subchat: false } } })

    await ok(call(machine, "read_chat", { chatId: created.chatId }))
    expect(rows()).toHaveLength(2)

    await ok(call(machine, "send_message", { chatId: created.chatId, message: "and the tests", title: "Fix the build", delivery: "queue" }))
    await ok(call(machine, "cancel_chat", { chatId: created.chatId }))
    expect(rows().flatMap((entry) => entry.kind === "tool_call" ? [entry.tool.toolName] : [])).toEqual(["create_chat", "send_message", "cancel_chat"])
  })
})

describe("a delegated chat's turn is an agent's", () => {
  const SECRETS = { title: "Stripe key", fields: [{ key: "STRIPE_KEY" }] }

  test("its prompt carries the link chat as its source, so it is refused every prompt for the user", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    const linkId = peerLinkChatId(CALLER, 0)
    expect(machine.prompts(created.chatId)[0]).toMatchObject({ content: "fix the build", source: { kind: "agent", chatId: linkId } })
    // The model is told who is asking, and not to stop for the user.
    expect(machine.codex.turn(created.chatId).content).toContain(`an agent on ${CALLER}, another of this account's machines`)
    expect(machine.codex.turn(created.chatId).content).toContain("not typed by the user")

    await until(() => machine.codex.tools.has(created.chatId), "the chat's tools")
    const refused = await machine.codex.tools.get(created.chatId)!.execute("request_secrets", SECRETS)
    expect(refused.isError).toBe(true)
    expect(refused.content[0]!.text).toStartWith("Another chat sent you this work, and nobody is watching this chat")
    expect(machine.agent.getChatStatuses().get(created.chatId)).not.toBe("waiting_for_user")
  })

  test("a follow-up from the caller is refused prompts too", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    machine.codex.finish(created.chatId, "Done.")
    await until(() => machine.orchestrator.readChat({ chatId: created.chatId }).chat.status === "completed", "the first turn's end")
    machine.codex.tools.delete(created.chatId)

    await ok(call(machine, "send_message", { chatId: created.chatId, message: "deploy it", title: "Fix the build", delivery: "queue" }))
    await until(() => machine.codex.turnsFor(created.chatId).length === 2, "the follow-up's turn")
    expect(machine.prompts(created.chatId)[1]).toMatchObject({ content: "deploy it", source: { kind: "agent", chatId: peerLinkChatId(CALLER, 0) } })
    await until(() => machine.codex.tools.has(created.chatId), "the chat's tools")
    const refused = await machine.codex.tools.get(created.chatId)!.execute("request_secrets", SECRETS)
    expect(refused.isError).toBe(true)
    expect(refused.content[0]!.text).toStartWith("Another chat sent you this work")
  })

  test("the user of this machine typing into it is asked as usual", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    machine.codex.finish(created.chatId, "Need STRIPE_KEY.")
    await until(() => machine.orchestrator.readChat({ chatId: created.chatId }).chat.status === "completed", "the first turn's end")
    machine.codex.tools.delete(created.chatId)

    await machine.agent.send({ type: "chat.send", chatId: created.chatId, provider: "codex", content: "I'll enter it" })
    await until(() => machine.codex.tools.has(created.chatId), "the chat's tools")
    const pending = machine.codex.tools.get(created.chatId)!.execute("request_secrets", SECRETS)
    await until(() => machine.agent.getChatStatuses().get(created.chatId) === "waiting_for_user", "the form")
    await machine.agent.cancel(created.chatId)
    expect((await pending).content[0]!.text).not.toContain("Another chat sent you this work")
  })
})

describe("scope", () => {
  test("the caller reaches the chats it started, and reads their replies", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    machine.codex.finish(created.chatId, "Build fixed.")
    await until(() => machine.orchestrator.readChat({ chatId: created.chatId }).chat.status === "completed", "the turn's end")

    const read = await ok<{ chat: { status: string }; entries: Array<{ kind: string; text: string }> }>(
      call(machine, "read_chat", { chatId: created.chatId, after: -1, kinds: ["assistant_text", "result", "interrupted"] }),
    )
    expect(read.chat.status).toBe("completed")
    expect(read.entries).toMatchObject([{ kind: "assistant_text", text: "Build fixed." }])
  })

  test("a chat the caller did not start can be read, and not written to: the user's own, and the link chat itself", async () => {
    const machine = await worker()
    const own = await machine.userChat("the user's own work")
    await ok(call(machine, "create_chat", createInput(machine)))
    for (const chatId of [own, peerLinkChatId(CALLER, 0)]) {
      await ok(call(machine, "read_chat", { chatId }))
      await expectNotFound(call(machine, "send_message", { chatId, message: "hello", title: "Hello", delivery: "queue" }))
      await expectNotFound(call(machine, "cancel_chat", { chatId }))
      await expectNotFound(call(machine, "get_secret", { chatId, key: "API_KEY", sealTo: "x" }))
      await expectNotFound(call(machine, "offer_secrets", { chatId, names: ["API_KEY"] }))
    }
    const read = await ok<{ entries: Array<{ kind: string; text: string }> }>(call(machine, "read_chat", { chatId: own, after: -1 }))
    expect(read.entries).toMatchObject([{ kind: "user_prompt", text: "the user's own work" }])
    await expectNotFound(call(machine, "read_chat", { chatId: "no-such-chat" }))
    await expectNotFound(call(machine, "read_chat", {}))
    await expectNotFound(call(machine, "read_chat", { chatId: 7 }))
    // A bad position is the schema's 400, as from the tool.
    expect((await call(machine, "read_chat", { chatId: own, limit: 0 })).status).toBe(400)
    // Nothing reached the user's chat, and the reads left no audit row.
    expect(machine.prompts(own)).toHaveLength(1)
    expect(machine.codex.hasOpenTurn(own)).toBe(true)
    expect(machine.entries(peerLinkChatId(CALLER, 0)).map((entry) => entry.kind)).toEqual(["tool_call", "tool_result"])
  })

  test("a read makes no link chat", async () => {
    const machine = await worker()
    const own = await machine.userChat("the user's own work")
    await ok(call(machine, "read_chat", { chatId: own }))
    await ok(call(machine, "list_chats", {}))
    expect(machine.store.state.chatsById.has(peerLinkChatId(CALLER, 0))).toBe(false)
  })

  test("list_chats lists every chat here, with no link chat needed", async () => {
    const machine = await worker()
    const own = await machine.userChat("the user's own work")
    const listed = await ok<{ total: number; chats: Array<{ chatId: string }> }>(call(machine, "list_chats", {}))
    expect(listed.chats.map((chat) => chat.chatId)).toEqual([own])
    const theirs = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine), { caller: "other-main" }))
    const again = await ok<{ chats: Array<{ chatId: string }> }>(call(machine, "list_chats", { query: "Fix" }))
    expect(again.chats.map((chat) => chat.chatId)).toContain(theirs.chatId)
    expect((await call(machine, "list_chats", { limit: 1000 })).status).toBe(400)
  })

  test("a chat another caller started can be read, and not written to", async () => {
    const machine = await worker()
    const theirs = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine), { caller: "other-main" }))
    await ok(call(machine, "create_chat", createInput(machine)))
    await ok(call(machine, "read_chat", { chatId: theirs.chatId }))
    await expectNotFound(call(machine, "cancel_chat", { chatId: theirs.chatId }))
    await ok(call(machine, "cancel_chat", { chatId: theirs.chatId }, { caller: "other-main" }))
  })

  test("a chat that a chat of the caller's started on its own can be read, and not written to", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    const grandchild = await machine.orchestrator.createChat(created.chatId, { message: "a part of it", title: "A part" })
    await ok(call(machine, "read_chat", { chatId: grandchild.chatId }))
    await expectNotFound(call(machine, "send_message", { chatId: grandchild.chatId, message: "hi", title: "A part", delivery: "queue" }))
  })

  test("send_message cannot adopt, and cancel_chat stops the chat", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    await ok(call(machine, "send_message", {
      chatId: created.chatId, message: "also the docs", title: "Fix the build", delivery: "queue", adopt: true, showInSidebar: false,
    }))
    expect(machine.store.getChat(created.chatId)?.parentChatId).toBeUndefined()
    expect(machine.store.getChat(created.chatId)?.hidden).toBeUndefined()
    expect(machine.store.getQueuedMessages(created.chatId)).toHaveLength(1)

    const stopped = await ok<{ status: string }>(call(machine, "cancel_chat", { chatId: created.chatId }))
    expect(stopped.status).toBe("cancelled")
    expect(machine.codex.hasOpenTurn(created.chatId)).toBe(false)
  })

  test("send_message to a chat with a bad model is a 400, not a 404", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    const response = await call(machine, "send_message", { chatId: created.chatId, message: "again", title: "Fix the build", delivery: "queue", model: "nope" })
    expect(response.status).toBe(400)
  })
})

describe("a writing call that arrives twice", () => {
  const KEY = "11111111-2222-4333-8444-555555555555"
  const OTHER_KEY = "99999999-2222-4333-8444-555555555555"

  /** The chats the caller has started here. */
  function started(machine: TestMachine, caller = CALLER) {
    return [...machine.store.state.chatsById.values()].filter((chat) => chat.createdByChatId === peerLinkChatId(caller, 0))
  }

  /** The same machine after a restart: a new process on the same files, remembering nothing. */
  async function restart(plane: ReturnType<typeof fakeControlPlane>, machine: TestMachine) {
    await machine.stop()
    const rebooted = await startMachine(plane, machine.subdomain, { dataDir: machine.dataDir, projectDir: machine.projectDir })
    cleanups.push(async () => rebooted.stop())
    return rebooted
  }

  async function workerOn(plane: ReturnType<typeof fakeControlPlane>) {
    const machine = await startMachine(plane, "studio")
    cleanups.push(machine.cleanup)
    return machine
  }

  test("create_chat with the same key makes one chat, and the repeat gets the first answer", async () => {
    const machine = await worker()
    const input = createInput(machine, { peerCallKey: KEY })
    const first = await ok<{ chatId: string; appUrl: string }>(call(machine, "create_chat", input))
    const second = await ok(call(machine, "create_chat", input))
    expect(second).toEqual(first)
    // The key fixes the chat's id, and never reaches the tool, whose schema would refuse it.
    expect(first.chatId).toBe(peerKeyedId("chat", CALLER, KEY))
    expect(first.chatId).toMatch(UUID)
    expect(started(machine).map((chat) => chat.id)).toEqual([first.chatId])
    expect(machine.codex.turnsFor(first.chatId)).toHaveLength(1)
    expect(machine.prompts(first.chatId)).toHaveLength(1)
    // One row pair in the audit log, with no key in it.
    const rows = machine.entries(peerLinkChatId(CALLER, 0))
    expect(rows.map((entry) => entry.kind)).toEqual(["tool_call", "tool_result"])
    expect(JSON.stringify(rows)).not.toContain("peerCallKey")

    // Another key is another call.
    const third = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine, { peerCallKey: OTHER_KEY })))
    expect(third.chatId).not.toBe(first.chatId)
    expect(started(machine)).toHaveLength(2)
  })

  test("two tries of one create_chat at once make one chat", async () => {
    const machine = await worker()
    const input = createInput(machine, { peerCallKey: KEY })
    const [first, second] = await Promise.all([call(machine, "create_chat", input), call(machine, "create_chat", input)])
    const one = await ok<{ chatId: string }>(first)
    expect(await ok<{ chatId: string }>(second)).toEqual(one)
    expect(started(machine)).toHaveLength(1)
    expect(machine.codex.turnsFor(one.chatId)).toHaveLength(1)
  })

  test("a key is one caller's: the same key from another machine is another chat", async () => {
    const machine = await worker()
    const mine = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine, { peerCallKey: KEY })))
    const theirs = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine, { peerCallKey: KEY }), { caller: "other-main" }))
    expect(theirs.chatId).not.toBe(mine.chatId)
    expect(machine.store.getChat(theirs.chatId)?.createdByChatId).toBe(peerLinkChatId("other-main", 0))
  })

  test("create_chat repeated after this machine restarted finds the chat it made, and starts nothing", async () => {
    const plane = fakeControlPlane()
    const machine = await workerOn(plane)
    const input = createInput(machine, { peerCallKey: KEY })
    const first = await ok<{ chatId: string; appUrl: string; title: string }>(call(machine, "create_chat", input))

    const rebooted = await restart(plane, machine)
    const again = await ok<{ chatId: string; appUrl: string; title: string }>(call(rebooted, "create_chat", input))
    expect(again).toMatchObject({ chatId: first.chatId, appUrl: first.appUrl, title: "Fix the build" })
    expect(started(rebooted).map((chat) => chat.id)).toEqual([first.chatId])
    // No second message and no turn of its own: the first try's is the chat's history.
    expect(rebooted.prompts(first.chatId)).toHaveLength(1)
    expect(rebooted.codex.turnsFor(first.chatId)).toEqual([])
    expect(rebooted.entries(peerLinkChatId(CALLER, 0)).filter((entry) => entry.kind === "tool_call")).toHaveLength(1)
  })

  test("fork_chat repeated, at once or after a restart, finds the one copy it made", async () => {
    const plane = fakeControlPlane()
    const machine = await workerOn(plane)
    const own = await machine.userChat()
    await machine.store.setSessionToken(own, "thread-1")
    machine.codex.finish(own, "done")
    await until(() => machine.orchestrator.readChat({ chatId: own }).chat.status === "completed", "the source settling")
    // What the caller may not choose is dropped, not obeyed.
    const input = { chatId: own, title: "Copy", subchat: true, showInSidebar: false, message: "run this", peerCallKey: KEY }
    const [first, second] = await Promise.all([ok(call(machine, "fork_chat", input)), ok(call(machine, "fork_chat", input))])
    const chatId = peerKeyedId("fork", CALLER, KEY)
    expect(first).toMatchObject({
      chatId, title: "Copy", status: "idle", createdByChatId: peerLinkChatId(CALLER, 0),
      copiedEntries: machine.entries(own).length, appUrl: `https://studio.kanna.sh/chat/${chatId}`,
    })
    for (const field of ["parentChatId", "hidden"]) expect(first).not.toHaveProperty(field)
    expect(second).toEqual(first)

    const rebooted = await restart(plane, machine)
    expect(await ok(call(rebooted, "fork_chat", input))).toMatchObject({ chatId, title: "Copy", copiedEntries: machine.entries(own).length })
    expect(started(rebooted).map((chat) => chat.id)).toEqual([chatId])
    expect(rebooted.codex.turnsFor(chatId)).toEqual([])
    const audit = rebooted.entries(peerLinkChatId(CALLER, 0)).filter((entry) => entry.kind === "tool_call")
    expect(audit).toHaveLength(1)
  })

  test("a chat made just before a crash, with its message never sent, gets the message from the repeat", async () => {
    const machine = await worker()
    // The link chat exists already, as after any earlier call.
    await ok(call(machine, "create_chat", createInput(machine, { title: "Earlier", peerCallKey: OTHER_KEY })))
    const linkId = peerLinkChatId(CALLER, 0)
    // What the store holds when the process died between making the chat and sending to it.
    const chatId = peerKeyedId("chat", CALLER, KEY)
    await machine.store.createChat(machine.project.id, { createdByChatId: linkId }, { chatId })
    expect(machine.prompts(chatId)).toEqual([])

    const answer = await ok<{ chatId: string; appUrl: string; status: string }>(call(machine, "create_chat", createInput(machine, { peerCallKey: KEY })))
    expect(answer).toMatchObject({ chatId, status: "running", appUrl: `https://studio.kanna.sh/chat/${chatId}` })
    expect(started(machine)).toHaveLength(2)
    expect(machine.prompts(chatId)).toMatchObject([{ content: "fix the build", source: { kind: "agent", chatId: linkId } }])
    await until(() => machine.codex.hasOpenTurn(chatId), "the turn the repeat started")

    // And once it has its message, another repeat sends nothing more.
    const rebootless = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine, { peerCallKey: KEY })))
    expect(rebootless.chatId).toBe(chatId)
    expect(machine.prompts(chatId)).toHaveLength(1)
  })

  test("a key whose chat was deleted is not found, and makes no chat again", async () => {
    const plane = fakeControlPlane()
    const machine = await workerOn(plane)
    const input = createInput(machine, { peerCallKey: KEY })
    const first = await ok<{ chatId: string }>(call(machine, "create_chat", input))
    await machine.commands.delete(first.chatId)
    await machine.store.compact()

    const rebooted = await restart(plane, machine)
    expect(rebooted.store.state.chatsById.has(first.chatId)).toBe(false)
    await expectNotFound(call(rebooted, "create_chat", input))
    expect(started(rebooted)).toEqual([])
  })

  test("send_message with the same key is delivered once, and the repeat gets the first answer", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    const message = { chatId: created.chatId, message: "and the tests", title: "Fix the build", delivery: "queue", peerCallKey: KEY }
    const first = await ok(call(machine, "send_message", message))
    const second = await ok(call(machine, "send_message", message))
    expect(second).toEqual(first)
    expect(first).toMatchObject({ chatId: created.chatId, started: false })
    expect(machine.store.getQueuedMessages(created.chatId)).toHaveLength(1)

    // At once, too.
    const both = { ...message, message: "and the docs", peerCallKey: OTHER_KEY }
    await Promise.all([ok(call(machine, "send_message", both)), ok(call(machine, "send_message", both))])
    expect(machine.store.getQueuedMessages(created.chatId).map((queued) => queued.content)).toEqual(["and the tests", "and the docs"])
    // A row pair per message, not per try.
    const sends = machine.entries(peerLinkChatId(CALLER, 0)).filter((entry) => entry.kind === "tool_call" && entry.tool.toolName === "send_message")
    expect(sends).toHaveLength(2)
  })

  test("send_message repeated after this machine restarted is answered from the audit rows, and not sent again", async () => {
    const plane = fakeControlPlane()
    const machine = await workerOn(plane)
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    const message = { chatId: created.chatId, message: "and the tests", title: "Fix the build", delivery: "queue", peerCallKey: KEY }
    const first = await ok<Record<string, unknown>>(call(machine, "send_message", message))
    const refusedInput = { ...message, model: "nope", peerCallKey: OTHER_KEY }
    const refused = await call(machine, "send_message", refusedInput)
    expect(refused.status).toBe(400)
    const refusal = await refused.json()

    const rebooted = await restart(plane, machine)
    const queuedAfterBoot = rebooted.store.getQueuedMessages(created.chatId).length
    const promptsAfterBoot = rebooted.prompts(created.chatId).length
    const again = await ok<Record<string, unknown>>(call(rebooted, "send_message", message))
    // What the first try answered, as the rows kept it.
    expect(again).toEqual(first)
    expect(rebooted.store.getQueuedMessages(created.chatId)).toHaveLength(queuedAfterBoot)
    expect(rebooted.prompts(created.chatId)).toHaveLength(promptsAfterBoot)
    expect(rebooted.prompts(created.chatId).filter((entry) => entry.kind === "user_prompt" && entry.content === "and the tests").length
      + rebooted.store.getQueuedMessages(created.chatId).filter((queued) => queued.content === "and the tests").length).toBe(1)

    // A refusal is remembered as one.
    const refusedAgain = await call(rebooted, "send_message", refusedInput)
    expect(refusedAgain.status).toBe(400)
    expect(await refusedAgain.json()).toEqual(refusal)
  })

  test("send_message cut off by a crash mid-delivery is not sent again, and says it may not have arrived", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    const linkId = peerLinkChatId(CALLER, 0)
    // The call's row is written and the process dies before the result's.
    const callRow = machine.entries(linkId).find((entry) => entry.kind === "tool_call")!
    await machine.store.appendMessage(linkId, { ...callRow, _id: peerKeyedId("call", CALLER, KEY) })

    const response = await call(machine, "send_message", {
      chatId: created.chatId, message: "and the tests", title: "Fix the build", delivery: "queue", peerCallKey: KEY,
    })
    expect(response.status).toBe(409)
    expect((await response.json() as { error: string }).error).toBe(
      "studio restarted while this message was being delivered, so it may not have arrived. Read the chat before sending it again.",
    )
    expect(machine.store.getQueuedMessages(created.chatId)).toEqual([])
    expect(machine.prompts(created.chatId)).toHaveLength(1)
  })

  test("an answer that has aged out of memory is still settled from the store", async () => {
    const machine = await worker()
    let clock = 1_000_000
    const handle = createPeerHandler({
      store: machine.store,
      orchestrator: machine.orchestrator,
      commands: machine.commands,
      identity: () => machine.identity,
      machineName: "studio",
      push: () => {},
      secrets: () => machine.secrets,
      now: () => clock,
    })
    const aged = { handle, identity: machine.identity }
    const input = createInput(machine, { peerCallKey: KEY })
    const first = await ok<{ chatId: string }>(call(aged, "create_chat", input))
    const message = { chatId: first.chatId, message: "and the tests", title: "Fix the build", delivery: "queue", peerCallKey: OTHER_KEY }
    const sent = await ok(call(aged, "send_message", message))

    clock += 2 * 60 * 60_000
    expect((await ok<{ chatId: string }>(call(aged, "create_chat", input))).chatId).toBe(first.chatId)
    expect(await ok<Record<string, unknown>>(call(aged, "send_message", message))).toEqual(sent)
    expect(started(machine)).toHaveLength(1)
    expect(machine.store.getQueuedMessages(first.chatId)).toHaveLength(1)
  })

  test("a key that is not one is refused before anything runs", async () => {
    const machine = await worker()
    for (const peerCallKey of ["short", 7, "has spaces in it, and more", "../../etc/passwd-0000"]) {
      const response = await call(machine, "create_chat", createInput(machine, { peerCallKey }))
      expect(response.status).toBe(400)
      expect((await response.json() as { error: string }).error).toContain("peerCallKey")
    }
    expect(machine.store.state.chatsById.size).toBe(0)
  })

  test("a call with no key runs every time, as before", async () => {
    const machine = await worker()
    const first = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    const second = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    expect(second.chatId).not.toBe(first.chatId)
  })

  test("cancel_chat needs no key: a second stop of a stopped chat changes nothing", async () => {
    const machine = await worker()
    const created = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine)))
    const first = await ok<{ status: string }>(call(machine, "cancel_chat", { chatId: created.chatId }))
    const entriesAfterFirst = machine.entries(created.chatId).length
    const second = await ok<{ status: string }>(call(machine, "cancel_chat", { chatId: created.chatId }))
    expect(first.status).toBe("cancelled")
    expect(second.status).toBe("cancelled")
    expect(machine.entries(created.chatId)).toHaveLength(entriesAfterFirst)
    expect(machine.store.getChat(created.chatId)?.lastTurnOutcome).toBe("cancelled")
  })
})

describe("the link chat", () => {
  test("deleting it cuts the caller off, and the next create_chat starts a fresh one", async () => {
    const machine = await worker()
    const first = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine, { title: "Before" })))
    const oldLink = peerLinkChatId(CALLER, 0)
    await machine.commands.delete(oldLink)

    // The chat it started lives on for this machine's user, out of the
    // caller's reach to write to. It can still be read, as any chat here can.
    expect(machine.store.getChat(first.chatId)).not.toBeNull()
    await expectNotFound(call(machine, "cancel_chat", { chatId: first.chatId }))
    await expectNotFound(call(machine, "send_message", { chatId: first.chatId, message: "hi", title: "Before", delivery: "queue" }))

    const second = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine, { title: "After" })))
    const newLink = peerLinkChatId(CALLER, 1)
    expect(newLink).toMatch(UUID)
    expect(newLink).not.toBe(oldLink)
    expect(machine.store.getChat(newLink)).toMatchObject({ title: CALLER, peerMachine: CALLER })
    expect(machine.store.getChat(second.chatId)?.createdByChatId).toBe(newLink)
    await ok(call(machine, "cancel_chat", { chatId: second.chatId }))
    await expectNotFound(call(machine, "cancel_chat", { chatId: first.chatId }))
    // Only the new one's transcript got the row.
    expect(machine.entries(newLink).map((entry) => entry.kind)).toEqual(["tool_call", "tool_result", "tool_call", "tool_result"])
  })

  test("a deleted link chat stays deleted after the store compacts and the server restarts", async () => {
    const plane = fakeControlPlane()
    const machine = await startMachine(plane, "studio")
    cleanups.push(machine.cleanup)
    const first = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine, { title: "Before" })))
    await machine.commands.delete(peerLinkChatId(CALLER, 0))
    await machine.store.compact()
    await machine.stop()

    // The snapshot holds no deleted chat, so the record is gone. Its transcript is not.
    const reloaded = new EventStore(machine.dataDir)
    await reloaded.initialize()
    expect(reloaded.state.chatsById.has(peerLinkChatId(CALLER, 0))).toBe(false)
    const rebooted = await startMachine(plane, "studio", { dataDir: machine.dataDir, projectDir: machine.projectDir })
    cleanups.push(async () => rebooted.stop())

    await expectNotFound(call(rebooted, "cancel_chat", { chatId: first.chatId }))
    const second = await ok<{ chatId: string }>(call(rebooted, "create_chat", createInput(rebooted, { title: "After" })))
    expect(rebooted.store.getChat(second.chatId)?.createdByChatId).toBe(peerLinkChatId(CALLER, 1))
    expect(rebooted.store.state.chatsById.has(peerLinkChatId(CALLER, 0))).toBe(false)
    await expectNotFound(call(rebooted, "cancel_chat", { chatId: first.chatId }))
  })

  test("each caller has its own, with an id that is a chat id the store accepts", () => {
    const ids = [peerLinkChatId("main-mac", 0), peerLinkChatId("main-mac", 1), peerLinkChatId("other-main", 0)]
    expect(new Set(ids).size).toBe(3)
    for (const id of ids) expect(id).toMatch(UUID)
    expect(peerLinkChatId("main-mac", 0)).toBe(peerLinkChatId("main-mac", 0))
  })
})

describe("secrets, for chats the caller started", () => {
  const STRIPE = "sk_live_4f9a2c7e9b1d"

  async function delegatedChat(machine: TestMachine, caller = CALLER) {
    const { chatId } = await ok<{ chatId: string }>(call(machine, "create_chat", createInput(machine), { caller }))
    await until(() => machine.codex.hasOpenTurn(chatId), "the delegated turn")
    return chatId
  }

  /** What the caller reads: the requests waiting on it for this chat. */
  async function requests(machine: TestMachine, chatId: string, caller = CALLER) {
    const read = await ok<{ secretRequests?: Array<{ id: string; keys: string[]; key: string }> }>(call(machine, "read_chat", { chatId }, { caller }))
    return read.secretRequests ?? []
  }

  /** A command in the chat asking for a secret its own project lacks. Settles when the caller answers, or the wait runs out. */
  function pull(machine: TestMachine, chatId: string, keys: string[]) {
    const pending = machine.agent.secretChain.borrow(chatId, keys)
    pending.catch(() => {})
    return pending
  }

  function answer(machine: TestMachine, chatId: string, request: { id: string; key: string }, values: Record<string, string>, caller = CALLER) {
    const keys = Object.keys(values)
    return { chatId, request: request.id, keys, ...sealSecrets(request.key, { from: caller, to: machine.subdomain, chatId, keys }, values) }
  }

  function linkRows(machine: TestMachine, name: string) {
    return machine.entries(peerLinkChatId(CALLER, 0)).filter((entry) => entry.kind === "tool_call" && entry.tool.toolName === name)
  }

  test("a command's request waits in read_chat for the caller, and lend_secrets hands it the values, once", async () => {
    const machine = await worker()
    const chatId = await delegatedChat(machine)
    expect(await requests(machine, chatId)).toEqual([])

    const pending = pull(machine, chatId, ["STRIPE_KEY", "DB_URL"])
    const [request] = await requests(machine, chatId)
    expect(request).toMatchObject({ keys: ["STRIPE_KEY", "DB_URL"] })
    expect(Buffer.from(request!.key, "base64url")).toHaveLength(32)
    expect(Object.keys(request!).sort()).toEqual(["id", "key", "keys"])

    // The caller has one of the two, and says so by sending only that one.
    const body = answer(machine, chatId, request!, { STRIPE_KEY: STRIPE })
    expect(await ok<Record<string, unknown>>(call(machine, "lend_secrets", body))).toEqual({ taken: ["STRIPE_KEY"] })
    expect(await pending).toMatchObject({ values: { STRIPE_KEY: STRIPE }, missing: ["DB_URL"], from: { STRIPE_KEY: CALLER } })
    expect(await requests(machine, chatId)).toEqual([])

    // The same answer again finds nobody waiting, and is not stored for later.
    const replay = await call(machine, "lend_secrets", body)
    expect(replay.status).toBe(409)
    // Nothing of it is on this machine: not its store, not a transcript.
    expect(await machine.secrets.listAll()).toEqual([])
    expect(JSON.stringify([machine.entries(chatId), machine.entries(peerLinkChatId(CALLER, 0))])).not.toContain(STRIPE)
  })

  test("the socket's turn state: secret requests to the chat's caller only, and canWrite for whose chat it is", async () => {
    const machine = await worker()
    const chatId = await delegatedChat(machine)
    expect(machine.turnState(CALLER, chatId)).toMatchObject({ type: "peer.turn", chatId, status: "running", secretRequests: [], canWrite: true })
    expect(machine.turnState(CALLER, "no-such-chat")).toBeNull()

    const pending = pull(machine, chatId, ["STRIPE_KEY"])
    // A pull is pushed the moment it begins, not on the next read.
    expect(machine.pulled).toEqual([chatId])
    const state = machine.turnState(CALLER, chatId)!
    expect(state.secretRequests).toEqual([{ id: expect.any(String), keys: ["STRIPE_KEY"], key: expect.any(String) }])
    expect(machine.turnState("other-main", chatId)).toMatchObject({ secretRequests: [], canWrite: false })

    await ok(call(machine, "lend_secrets", answer(machine, chatId, state.secretRequests[0]!, { STRIPE_KEY: STRIPE })))
    await pending
    expect(machine.pulled).toEqual([chatId, chatId])
    expect(machine.turnState(CALLER, chatId)!.secretRequests).toEqual([])
  })

  test("the request is shown only to the caller that started the chat, in a read of that chat", async () => {
    const machine = await worker()
    const chatId = await delegatedChat(machine)
    const other = await delegatedChat(machine)
    const theirs = await delegatedChat(machine, "other-main")
    void pull(machine, chatId, ["STRIPE_KEY"])
    expect(await requests(machine, chatId)).toHaveLength(1)
    expect(await requests(machine, other)).toEqual([])
    expect(await requests(machine, theirs, "other-main")).toEqual([])
    // Another caller may read the chat, and is never shown its requests.
    expect(await requests(machine, chatId, "other-main")).toEqual([])
    const read = await ok<Record<string, unknown>>(call(machine, "read_chat", { chatId }, { caller: "other-main" }))
    expect(read).not.toHaveProperty("secretRequests")
  })

  test("an answer for another chat, under other names, changed on the way or sealed by another machine is refused", async () => {
    const machine = await worker()
    const chatId = await delegatedChat(machine)
    const other = await delegatedChat(machine)

    // The request of one chat, answered as if for another of the caller's.
    void pull(machine, chatId, ["STRIPE_KEY"])
    const [first] = await requests(machine, chatId)
    expect((await call(machine, "lend_secrets", { ...answer(machine, chatId, first!, { STRIPE_KEY: STRIPE }), chatId: other })).status).toBe(409)
    // A name that was not asked for.
    const extra = await call(machine, "lend_secrets", answer(machine, chatId, first!, { STRIPE_KEY: STRIPE, AWS_SECRET: "x" }))
    expect(extra.status).toBe(400)
    expect((await extra.json() as { error: string }).error).toContain("names that were asked for")
    // Sealed for another chat: the names and the request match, the context does not.
    const moved = { chatId, request: first!.id, keys: ["STRIPE_KEY"], ...sealSecrets(first!.key, { from: CALLER, to: machine.subdomain, chatId: other, keys: ["STRIPE_KEY"] }, { STRIPE_KEY: STRIPE }) }
    const refused = await call(machine, "lend_secrets", moved)
    expect(refused.status).toBe(400)
    expect((await refused.json() as { error: string }).error).toContain("could not be read")
    // Its key went with that try: even the right answer is too late for this request.
    expect((await call(machine, "lend_secrets", answer(machine, chatId, first!, { STRIPE_KEY: STRIPE }))).status).toBe(409)

    // Sealed as another machine would, and changed on the way.
    void pull(machine, chatId, ["STRIPE_KEY"])
    const second = (await requests(machine, chatId)).find((request) => request.id !== first!.id)!
    const forged = { chatId, request: second.id, keys: ["STRIPE_KEY"], ...sealSecrets(second.key, { from: "other-main", to: machine.subdomain, chatId, keys: ["STRIPE_KEY"] }, { STRIPE_KEY: STRIPE }) }
    expect((await call(machine, "lend_secrets", forged)).status).toBe(400)
    void pull(machine, chatId, ["STRIPE_KEY"])
    const third = (await requests(machine, chatId)).find((request) => request.id !== first!.id && request.id !== second.id)!
    const good = answer(machine, chatId, third, { STRIPE_KEY: STRIPE })
    const bytes = Buffer.from(good.data, "base64url")
    bytes[2]! ^= 1
    expect((await call(machine, "lend_secrets", { ...good, data: bytes.toString("base64url") })).status).toBe(400)
  })

  test("a chat outside the caller's link is not found by any of them", async () => {
    const machine = await worker()
    const own = await machine.userChat("the user's own work")
    const theirs = await delegatedChat(machine, "other-main")
    await delegatedChat(machine)
    await machine.secrets.set({ id: machine.project.id, localPath: machine.project.localPath }, "DEPLOY_TOKEN", "tok")
    const sealTo = createSecretsInbox().issue("x").key
    for (const chatId of [own, theirs, peerLinkChatId(CALLER, 0), "no-such-chat"]) {
      await expectNotFound(call(machine, "get_secret", { chatId, key: "DEPLOY_TOKEN", sealTo }))
      await expectNotFound(call(machine, "offer_secrets", { chatId, names: ["A"] }))
      await expectNotFound(call(machine, "lend_secrets", { chatId, request: "r", keys: [] }))
    }
    // And only through kanna.sh's forward route.
    for (const tool of ["offer_secrets", "lend_secrets", "get_secret", "list_secrets"]) {
      await expectNotFound(call(machine, tool, {}, { requestClass: "local" }))
      await expectNotFound(call(machine, tool, {}, { caller: null }))
    }
    expect(linkRows(machine, "get_secret")).toEqual([])
  })

  test("when the caller never answers, the wait runs out with the reason, and the request is gone", async () => {
    const machine = await startMachine(fakeControlPlane(), "studio", { pullTimeoutMs: 40 })
    cleanups.push(machine.cleanup)
    const chatId = await delegatedChat(machine)
    const pending = pull(machine, chatId, ["STRIPE_KEY"])
    const [request] = await requests(machine, chatId)
    await expect(pending).rejects.toThrow(`${CALLER} did not send STRIPE_KEY within`)
    await expect(pending).rejects.toThrow("only while it is running this chat's turn there")
    expect(await requests(machine, chatId)).toEqual([])
    expect((await call(machine, "lend_secrets", answer(machine, chatId, request!, { STRIPE_KEY: STRIPE }))).status).toBe(409)
  })

  test("offer_secrets says what the chat can use from the caller, replaced by the next offer", async () => {
    const machine = await worker()
    const chatId = await delegatedChat(machine)
    expect(await ok<Record<string, unknown>>(call(machine, "offer_secrets", { chatId, names: ["STRIPE_KEY", "DB_URL"] }))).toEqual({ offered: 2 })
    expect(await machine.agent.secretChain.names(chatId)).toEqual([{ key: "STRIPE_KEY", from: CALLER }, { key: "DB_URL", from: CALLER }])
    await ok(call(machine, "offer_secrets", { chatId, names: ["DB_URL"] }))
    expect(await machine.agent.secretChain.names(chatId)).toEqual([{ key: "DB_URL", from: CALLER }])
    for (const names of [["lowercase"], ["A", "A"], "A", [7]]) {
      expect((await call(machine, "offer_secrets", { chatId, names })).status).toBe(400)
    }
    // Names are not values, and offering is not saving.
    expect(await machine.secrets.listAll()).toEqual([])
  })

  test("get_secret seals one of the chat's project's secrets to the caller's key, and the link chat records the name", async () => {
    const machine = await worker()
    const chatId = await delegatedChat(machine)
    await machine.secrets.set({ id: machine.project.id, localPath: machine.project.localPath }, "DEPLOY_TOKEN", "tok_live_8c1e5f20a7")
    const inbox = createSecretsInbox()
    const sealed = await ok<Record<string, string>>(call(machine, "get_secret", { chatId, key: "DEPLOY_TOKEN", sealTo: inbox.issue("import").key }))
    expect(Object.keys(sealed).sort()).toEqual(["data", "from", "iv", "key"])
    expect(JSON.stringify(sealed)).not.toContain("tok_live_8c1e5f20a7")
    // Bound to this machine, the caller, the chat and the name.
    expect(inbox.open(sealed, { from: machine.subdomain, to: CALLER, chatId, keys: ["DEPLOY_TOKEN"] }, "import")).toEqual({ DEPLOY_TOKEN: "tok_live_8c1e5f20a7" })

    const rows = machine.entries(peerLinkChatId(CALLER, 0)).filter((entry) => entry.kind === "tool_call" || entry.kind === "tool_result").slice(-2)
    expect(rows).toMatchObject([
      { kind: "tool_call", tool: { toolName: "get_secret", rawInput: { chatId, key: "DEPLOY_TOKEN" } } },
      { kind: "tool_result", content: { sent: ["DEPLOY_TOKEN"] } },
    ])
    expect(JSON.stringify(machine.entries(peerLinkChatId(CALLER, 0)))).not.toContain("tok_live_8c1e5f20a7")
  })

  test("get_secret refuses a name the project lacks, a key that is no key, and gives no other project's", async () => {
    const machine = await worker()
    const chatId = await delegatedChat(machine)
    const sealTo = createSecretsInbox().issue("x").key
    const missing = await call(machine, "get_secret", { chatId, key: "NOT_SAVED", sealTo })
    expect(missing.status).toBe(400)
    expect(await missing.json()).toEqual({ error: "No secret named NOT_SAVED is saved for that chat's project on studio." })
    await machine.secrets.set({ id: machine.project.id, localPath: machine.project.localPath }, "DEPLOY_TOKEN", "tok")
    expect((await call(machine, "get_secret", { chatId, key: "DEPLOY_TOKEN", sealTo: "AAAA" })).status).toBe(400)
    expect((await call(machine, "get_secret", { chatId, key: "lowercase", sealTo })).status).toBe(400)
    expect((await call(machine, "get_secret", { chatId, key: "DEPLOY_TOKEN" })).status).toBe(400)
    expect(linkRows(machine, "get_secret")).toEqual([])
  })

  test("list_secrets names this machine's secrets by project, and no value", async () => {
    const machine = await worker()
    expect(await ok<Record<string, unknown>>(call(machine, "list_secrets"))).toEqual({ machine: "studio", projects: [] })
    await machine.secrets.set({ id: machine.project.id, localPath: machine.project.localPath }, "DEPLOY_TOKEN", "tok_live_8c1e5f20a7")
    const response = await call(machine, "list_secrets")
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({
      machine: "studio",
      projects: [{ projectId: machine.project.id, path: machine.project.localPath, secrets: [{ key: "DEPLOY_TOKEN" }] }],
    })
    expect(text).not.toContain("tok_live_8c1e5f20a7")
    // It made no link chat: listing is not starting anything.
    expect(machine.store.state.chatsById.size).toBe(0)
  })

  test("a link chat from 0.92.0, titled 'Peer: <caller>' and nothing more, still stands for its machine", async () => {
    const machine = await worker()
    // As 0.92.0 made it, before `peerMachine` existed.
    await machine.commands.create(machine.project.id, undefined, { chatId: peerLinkChatId(CALLER, 0), delegator: false })
    await machine.commands.rename(peerLinkChatId(CALLER, 0), `Peer: ${CALLER}`)
    const chatId = await delegatedChat(machine)
    expect(machine.store.getChat(peerLinkChatId(CALLER, 0))?.peerMachine).toBeUndefined()

    const pending = pull(machine, chatId, ["STRIPE_KEY"])
    const [request] = await requests(machine, chatId)
    await ok(call(machine, "lend_secrets", answer(machine, chatId, request!, { STRIPE_KEY: STRIPE })))
    expect(await pending).toMatchObject({ values: { STRIPE_KEY: STRIPE }, from: { STRIPE_KEY: CALLER } })
    // A chat somebody merely named that way is an ordinary chat.
    const lookalike = await machine.store.createChat(machine.project.id)
    await machine.commands.rename(lookalike.id, `Peer: ${CALLER}`)
    expect(machine.lender.machineOf(machine.store.getChat(lookalike.id)!)).toBeNull()
  })
})
