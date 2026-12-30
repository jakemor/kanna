import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fakeControlPlane, startMachine, until, type FakeControlPlane, type TestMachine } from "./__fixtures__/peer-machines"
import { KannaToolRuntime } from "./kanna-tools"
import { FLEET_UNAVAILABLE_ERROR, NOT_MAIN_ERROR } from "./peer-client"
import { peerLinkChatId } from "./peer-handler"
import { parsePeerSessionToken } from "./peer-turn"
import { resumeInterruptedTurns } from "./resume-turns"

/**
 * Delegation end to end in one process: a main machine and a worker, each
 * with its real store, coordinator, orchestrator, peer client and peer
 * handler, joined by a stand-in for kanna.sh's forward route
 * (`__fixtures__/peer-machines.ts`). Only the providers are fakes.
 */

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function account(options?: { mainIs?: string | null }) {
  const plane = fakeControlPlane()
  const main = await startMachine(plane, "main-mac")
  const worker = await startMachine(plane, "studio")
  cleanups.push(main.cleanup, worker.cleanup)
  plane.main = options?.mainIs === undefined ? "main-mac" : options.mainIs
  return { plane, main, worker }
}

/** A remote chat started from a user's chat on main, with the worker's turn open. */
async function delegated(setup: { main: TestMachine; worker: TestMachine }, input: Record<string, unknown> = {}) {
  const { main, worker } = setup
  const root = await main.userChat()
  const chat = await main.orchestrator.createChat(root, {
    message: "fix the build",
    title: "Fix the build",
    delegator: false,
    machine: "studio",
    projectId: worker.project.id,
    provider: "codex",
    ...input,
  })
  await until(() => parsePeerSessionToken(main.store.getChat(chat.chatId)?.sessionToken) !== null, "the worker's chat id")
  const workerChatId = parsePeerSessionToken(main.store.getChat(chat.chatId)!.sessionToken)!.chatId
  await until(() => worker.codex.hasOpenTurn(workerChatId), "the worker's turn")
  return { root, chatId: chat.chatId, workerChatId, summary: chat }
}

function forwardedTools(plane: FakeControlPlane) {
  return plane.forwards.map((entry) => entry.tool).filter((tool) => tool !== "read_chat")
}

describe("who may delegate", () => {
  test("get_context offers machines on the main machine only", async () => {
    const { plane, main, worker } = await account()
    const old = await startMachine(plane, "old-laptop", { peerApi: null })
    const box = await startMachine(plane, "box", { kind: "e2b" })
    cleanups.push(old.cleanup, box.cleanup)
    plane.machines.get("box")!.online = false

    const root = await main.userChat()
    const context = await main.orchestrator.getContext(root)
    // Not itself, and not a machine on a version without the peer tools.
    expect(context.machines).toEqual([
      { name: "studio", title: "studio (name)", online: true, kind: "local" },
      { name: "box", title: "box (name)", online: false, kind: "e2b" },
    ])

    const workerRoot = await worker.userChat()
    expect(await worker.orchestrator.getContext(workerRoot)).not.toHaveProperty("machines")
  })

  test("an account with no main machine offers none anywhere", async () => {
    const { main, worker } = await account({ mainIs: null })
    expect(await main.orchestrator.getContext(await main.userChat())).not.toHaveProperty("machines")
    expect(await worker.orchestrator.getContext(await worker.userChat())).not.toHaveProperty("machines")
  })

  test("the get_context tool answers with a machine's own projects and models when asked for one", async () => {
    const { main, worker } = await account()
    const root = await main.userChat()
    const runtime = new KannaToolRuntime({
      chatId: root,
      cwd: main.project.localPath,
      emit: async () => {},
      requestInput: async () => ({}),
      orchestration: main.orchestrator,
    })
    const local = JSON.parse((await runtime.execute("get_context", {})).content[0]!.text) as Record<string, unknown>
    expect(local.cli).toBeString()
    expect(local.machines).toMatchObject([{ name: "studio" }])
    expect(local.chat).toMatchObject({ chatId: root })

    const remote = JSON.parse((await runtime.execute("get_context", { machine: "studio" })).content[0]!.text) as Record<string, unknown>
    expect(remote).toMatchObject({
      machine: "studio",
      machineName: "studio (name)",
      appOrigin: "https://studio.kanna.sh",
      projects: [{ projectId: worker.project.id }],
    })
    expect(remote).not.toHaveProperty("chat")
    expect(remote).not.toHaveProperty("cli")
  })

  test("create_chat with machine is refused on a machine that is not main, and nothing is made or sent", async () => {
    const { plane, main, worker } = await account()
    // The worker tries to delegate back to main.
    const root = await worker.userChat()
    const before = worker.store.state.chatsById.size
    await expect(worker.orchestrator.createChat(root, {
      message: "do it over there", title: "Over there", delegator: false, machine: "main-mac", projectId: main.project.id,
    })).rejects.toThrow(NOT_MAIN_ERROR)
    await expect(worker.orchestrator.getMachineContext("main-mac")).rejects.toThrow(NOT_MAIN_ERROR)
    expect(NOT_MAIN_ERROR).toBe("Only this account's main machine can delegate. Change it at kanna.sh/fleet.")
    expect(worker.store.state.chatsById.size).toBe(before)
    expect(plane.forwards).toEqual([])

    // And through the tool, as an agent meets it.
    const runtime = new KannaToolRuntime({
      chatId: root,
      cwd: worker.project.localPath,
      emit: async () => {},
      requestInput: async () => ({}),
      orchestration: worker.orchestrator,
    })
    const refused = await runtime.execute("create_chat", {
      message: "do it over there", title: "Over there", delegator: false, machine: "main-mac", projectId: main.project.id,
    })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]!.text).toBe(NOT_MAIN_ERROR)
  })

  test("main is refused a machine that is not a target, a missing project, and a chat that is not a sub-chat", async () => {
    const { plane, main, worker } = await account()
    const old = await startMachine(plane, "old-laptop", { peerApi: null })
    cleanups.push(old.cleanup)
    const root = await main.userChat()
    const base = { message: "go", title: "Go", delegator: false }
    await expect(main.orchestrator.createChat(root, { ...base, machine: "nowhere", projectId: "p" })).rejects.toThrow('"nowhere" is not a machine this one can delegate to')
    await expect(main.orchestrator.createChat(root, { ...base, machine: "old-laptop", projectId: "p" })).rejects.toThrow("is not a machine this one can delegate to")
    await expect(main.orchestrator.createChat(root, { ...base, machine: "main-mac", projectId: main.project.id })).rejects.toThrow("is not a machine this one can delegate to")
    await expect(main.orchestrator.createChat(root, { ...base, machine: "studio" })).rejects.toThrow("needs projectId: a project on studio")
    await expect(main.orchestrator.createChat(root, { ...base, machine: "studio", projectId: worker.project.id, subchat: false })).rejects.toThrow("always a sub-chat")
    expect(plane.forwards).toEqual([])
    expect(main.store.state.chatsById.size).toBe(1)
  })
})

describe("reading another machine's chats", () => {
  function tools(machine: TestMachine, chatId: string) {
    const runtime = new KannaToolRuntime({
      chatId,
      cwd: machine.project.localPath,
      emit: async () => {},
      requestInput: async () => ({}),
      orchestration: machine.orchestrator,
    })
    return async (name: string, input: Record<string, unknown>) => {
      const result = await runtime.execute(name, input)
      if (result.isError) throw new Error(result.content[0]!.text)
      return JSON.parse(result.content[0]!.text) as Record<string, unknown>
    }
  }

  test("list_chats and read_chat with machine reach every chat there, the user's own included, and make no link chat", async () => {
    const { plane, main, worker } = await account()
    const own = await worker.userChat()
    const call = tools(main, await main.userChat())

    const listed = await call("list_chats", { machine: "studio" })
    expect(listed.machine).toBe("studio")
    expect((listed.chats as Array<{ chatId: string }>).map((chat) => chat.chatId)).toEqual([own])
    // The link opens it here, read-only: the worker's id means nothing on this machine.
    expect(listed.chats).toMatchObject([{ link: `/chat/peer.studio.${own}` }])

    const read = await call("read_chat", { machine: "studio", chatId: own, after: -1 })
    expect(read).toMatchObject({ machine: "studio", chat: { chatId: own }, link: `/chat/peer.studio.${own}` })
    expect((read.entries as Array<{ kind: string }>).map((entry) => entry.kind)).toContain("user_prompt")

    expect(worker.store.state.chatsById.has(peerLinkChatId("main-mac", 0))).toBe(false)
    expect(plane.forwards.map((entry) => entry.tool)).toEqual(["list_chats", "read_chat"])
    await expect(call("read_chat", { machine: "studio", chatId: "no-such-chat" })).rejects.toThrow("studio has no chat no-such-chat")
  })

  test("a machine on a Kanna from before is told to update, and asked nothing", async () => {
    const { plane, main } = await account()
    const old = await startMachine(plane, "old-laptop", { peerApi: 1 })
    cleanups.push(old.cleanup)
    const call = tools(main, await main.userChat())
    await expect(call("list_chats", { machine: "old-laptop" })).rejects.toThrow("Update Kanna on old-laptop")
    await expect(call("read_chat", { machine: "old-laptop", chatId: "x" })).rejects.toThrow("Update Kanna on old-laptop")
    expect(plane.forwards).toEqual([])
  })

  test("read_chat of a chat running on another machine reads it there, and what this machine kept when it cannot", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { root, chatId, workerChatId } = await delegated(setup)
    const call = tools(main, root)

    const read = await call("read_chat", { chatId, after: -1 })
    expect(read).toMatchObject({ machine: "studio", remoteChatId: workerChatId, chat: { chatId: workerChatId } })
    expect((read.entries as Array<{ kind: string; text: string }>)[0]).toMatchObject({ kind: "user_prompt", text: "fix the build" })
    expect(plane.forwardsOf("read_chat").some((entry) => (entry.body as { chatId?: string }).chatId === workerChatId)).toBe(true)

    worker.codex.finish(workerChatId, "Done.")
    plane.forwardStatus = 503
    const kept = await call("read_chat", { chatId, after: -1 })
    expect(kept.remoteUnavailable).toContain("studio could not be read")
    expect(kept.chat).toMatchObject({ chatId })
  })

  test("a kanna.sh that cannot be reached is said so, not that this machine is not main", async () => {
    const { plane, main } = await account()
    plane.fleetStatus = 503
    await expect(main.orchestrator.getMachineContext("studio")).rejects.toThrow(FLEET_UNAVAILABLE_ERROR)
    plane.fleetStatus = null
    expect(await main.orchestrator.getMachineContext("studio")).toMatchObject({ machine: "studio" })
  })
})

describe("a chat on another machine", () => {
  test("is a hidden sub-chat here and a listed chat there, and its replies come back as its report", async () => {
    const setup = await account()
    const { main, worker } = setup
    const { root, chatId, workerChatId, summary } = await delegated(setup)

    expect(summary).toMatchObject({ title: "Fix the build", status: "running", parentChatId: root, createdByChatId: root, hidden: true, machine: "studio" })
    expect(main.store.getChat(chatId)).toMatchObject({
      projectId: main.project.id,
      parentChatId: root,
      hidden: true,
      reportOwed: true,
      remote: { machine: "studio", projectId: worker.project.id, delegator: false, provider: "codex" },
    })
    expect(main.store.getChat(chatId)?.delegator).toBeUndefined()
    // No agent ran here for it.
    expect(main.codex.turnsFor(chatId)).toEqual([])
    expect(main.prompts(chatId)).toMatchObject([{ content: "fix the build", source: { kind: "agent", chatId: root } }])
    expect(main.orchestrator.getChildActivities(root)).toMatchObject([{ type: "chat", status: "running", chatId }])

    // The worker's side: an ordinary listed chat, started by the link chat.
    const linkId = peerLinkChatId("main-mac", 0)
    expect(worker.store.getChat(linkId)).toMatchObject({ title: "main-mac", peerMachine: "main-mac" })
    expect(worker.store.getChat(workerChatId)).toMatchObject({ title: "Fix the build", createdByChatId: linkId, projectId: worker.project.id })
    expect(worker.store.getChat(workerChatId)?.hidden).toBeUndefined()
    expect(worker.codex.turn(workerChatId).content).toContain("fix the build")

    // A line naming the machine, with where to open the chat.
    await until(() => main.texts(chatId).length === 1, "the machine line")
    expect(main.texts(chatId)[0]).toBe(`Running on studio: https://studio.kanna.sh/chat/${workerChatId}`)

    worker.codex.say(workerChatId, "Looking at it.")
    await until(() => main.texts(chatId).includes("Looking at it."), "the first reply mirrored")
    expect(main.orchestrator.readChat({ chatId }).chat.status).toBe("running")

    worker.codex.finish(workerChatId, "Build fixed.")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the remote chat settling")
    expect(main.texts(chatId).slice(1)).toEqual(["Looking at it.", "Build fixed."])
    expect(main.store.getChat(chatId)?.lastTurnOutcome).toBe("success")

    // The parent hears as it does from any sub-chat.
    main.codex.finish(root, "Handed off.")
    await until(() => main.codex.turnsFor(root).length === 2, "the report's turn")
    expect(main.codex.turn(root).content).toContain("Build fixed.")
    expect(main.prompts(root)[1]).toMatchObject({ source: { kind: "report", chatIds: [chatId] } })
  })

  test("a failed turn on the worker fails it here with the worker's reason", async () => {
    const setup = await account()
    const { main, worker } = setup
    const { root, chatId, workerChatId } = await delegated(setup)
    worker.codex.fail(workerChatId, "codex exited: out of credit")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "failed", "the remote chat failing")
    const last = main.entries(chatId).at(-1)
    expect(last).toMatchObject({ kind: "result", isError: true, result: "codex exited: out of credit" })

    main.codex.finish(root, "Handed off.")
    await until(() => main.codex.turnsFor(root).length === 2, "the report's turn")
    expect(main.codex.turn(root).content).toContain("codex exited: out of credit")
  })

  test("a model only the worker could have is the worker's to refuse, not this machine's", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const root = await main.userChat()
    // Not in this machine's catalog. Locally that is refused before a chat exists.
    await expect(main.orchestrator.createChat(root, { message: "x", title: "Local", delegator: false, provider: "codex", model: "gpt-worker-only" }))
      .rejects.toThrow('has no model "gpt-worker-only"')

    const chat = await main.orchestrator.createChat(root, {
      message: "fix the build", title: "Fix the build", delegator: false, machine: "studio", projectId: worker.project.id,
      provider: "codex", model: "gpt-worker-only", effort: "an-effort-only-it-has",
    })
    expect(main.store.getChat(chat.chatId)?.remote).toMatchObject({ model: "gpt-worker-only", effort: "an-effort-only-it-has" })
    await until(() => plane.forwardsOf("create_chat").length === 1, "the forwarded create_chat")
    expect(plane.forwardsOf("create_chat")[0]).toMatchObject({
      caller: "main-mac",
      target: "studio",
      body: { model: "gpt-worker-only", effort: "an-effort-only-it-has", provider: "codex", projectId: worker.project.id },
    })
    // This worker does not have it either. Its 400 is final: one try, then the reason.
    await until(() => main.orchestrator.readChat({ chatId: chat.chatId }).chat.status === "failed", "the turn failing")
    expect(plane.forwardsOf("create_chat")).toMatchObject([{ status: 400 }])
    expect(main.entries(chat.chatId).at(-1)).toMatchObject({ kind: "result", isError: true })
    expect(String((main.entries(chat.chatId).at(-1) as { result: string }).result)).toContain('has no model "gpt-worker-only"')
  })

  test("a follow-up naming a model or effort skips this machine's catalog, and reaches the worker with them", async () => {
    const setup = await account()
    const { plane, main } = setup
    const { root, chatId, workerChatId } = await delegated(setup)

    const sent = await main.orchestrator.sendMessage(root, {
      chatId, message: "and the tests", title: "Fix the build", delivery: "queue", model: "gpt-worker-only", effort: "an-effort-only-it-has",
    })
    expect(sent).toMatchObject({ started: false, machine: "studio" })
    expect(main.store.getChat(chatId)?.remote).toMatchObject({ provider: "codex", model: "gpt-worker-only", effort: "an-effort-only-it-has" })

    // update_chat stages them the same way, with nothing left in `nextRun`.
    await main.orchestrator.updateChat(root, { chatId, model: "another-worker-model" })
    expect(main.store.getChat(chatId)?.remote).toMatchObject({ model: "another-worker-model" })
    // The effort was for the model it came with.
    expect(main.store.getChat(chatId)?.remote).not.toHaveProperty("effort")
    expect(main.store.getChat(chatId)?.nextRun).toBeUndefined()

    // The queued message goes when the turn in flight ends.
    setup.worker.codex.finish(workerChatId, "Build fixed.")
    await until(() => plane.forwardsOf("send_message").length === 1, "the forwarded follow-up")
    expect(plane.forwardsOf("send_message")[0]!.body).toMatchObject({
      chatId: workerChatId, message: "and the tests", title: "Fix the build", delivery: "queue", provider: "codex", model: "another-worker-model",
    })
  })

  test("a refused follow-up leaves the chat's run settings as they were", async () => {
    const setup = await account()
    const { main } = setup
    const { root, chatId } = await delegated(setup, { model: undefined })
    const before = { ...main.store.getChat(chatId)!.remote! }
    await expect(main.orchestrator.sendMessage(root, {
      chatId, message: "hello", title: "Fix the build", delivery: "queue", model: "x", showInSidebar: true, adopt: false,
    })).resolves.toBeDefined()
    // A send that is refused outright stages nothing.
    await expect(main.orchestrator.sendMessage(chatId, { chatId, message: "self", model: "y" })).rejects.toThrow("cannot message itself")
    expect(main.store.getChat(chatId)?.remote).toEqual({ ...before, model: "x" })
  })

  test("a chat in plan mode starts and messages only read-only chats on the worker", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const root = await main.userChat("plan it", { planMode: true })
    const base = { message: "look around", title: "Look around", delegator: false, machine: "studio", projectId: worker.project.id, provider: "codex" as const }
    await expect(main.orchestrator.createChat(root, { ...base, planMode: false })).rejects.toThrow("must be in plan mode too")
    expect(plane.forwards).toEqual([])

    const chat = await main.orchestrator.createChat(root, base)
    expect(main.store.getChat(chat.chatId)?.remote).toMatchObject({ planMode: true })
    await until(() => plane.forwardsOf("create_chat").length === 1, "the forwarded create_chat")
    expect(plane.forwardsOf("create_chat")[0]!.body).toMatchObject({ planMode: true })
    const workerChatId = (await (async () => {
      await until(() => parsePeerSessionToken(main.store.getChat(chat.chatId)?.sessionToken) !== null, "the worker's chat id")
      return parsePeerSessionToken(main.store.getChat(chat.chatId)!.sessionToken)!.chatId
    })())
    await until(() => worker.codex.hasOpenTurn(workerChatId), "the worker's turn")
    expect(worker.codex.turn(workerChatId).planMode).toBe(true)

    await expect(main.orchestrator.sendMessage(root, { chatId: chat.chatId, message: "now edit", title: "Look around", delivery: "queue", planMode: false }))
      .rejects.toThrow("must be in plan mode too")
    expect(main.store.getChat(chat.chatId)?.remote).toMatchObject({ planMode: true })
  })

  test("the user typing in it here sends a follow-up to the worker's chat", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { chatId, workerChatId } = await delegated(setup)
    worker.codex.finish(workerChatId, "Build fixed.")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the first turn settling")

    await main.agent.send({ type: "chat.send", chatId, provider: "codex", content: "now run the tests" })
    await until(() => worker.codex.turnsFor(workerChatId).length === 2, "the worker's second turn")
    await until(() => plane.forwardsOf("send_message").length === 1, "the forwarded follow-up")
    expect(plane.forwardsOf("create_chat")).toHaveLength(1)
    expect(plane.forwardsOf("send_message")).toMatchObject([{ body: { chatId: workerChatId, message: "now run the tests", title: "Fix the build", delivery: "queue" } }])
    expect(main.prompts(chatId).map((entry) => entry.kind === "user_prompt" ? entry.content : null)).toEqual(["fix the build", "now run the tests"])

    worker.codex.finish(workerChatId, "All green.")
    await until(() => main.texts(chatId).includes("All green."), "the second reply mirrored")
    // Mirrored once each, with no machine line for the second turn.
    expect(main.texts(chatId).slice(1)).toEqual(["Build fixed.", "All green."])
  })
})

describe("forking a chat that runs on the worker", () => {
  /** A delegated chat that has replied once and holds a session there, as a real provider's would. */
  async function replied(setup: { main: TestMachine; worker: TestMachine }, input: Record<string, unknown> = {}) {
    const chat = await delegated(setup, input)
    await setup.worker.store.setSessionToken(chat.workerChatId, "thread-1")
    setup.worker.codex.finish(chat.workerChatId, "Build fixed.")
    await until(() => setup.main.orchestrator.readChat({ chatId: chat.chatId }).chat.status === "completed", "the source settling")
    return chat
  }
  const remoteOf = (main: TestMachine, chatId: string) => parsePeerSessionToken(main.store.getChat(chatId)!.sessionToken)!
  const forksOn = (worker: TestMachine) => [...worker.store.state.chatsById.values()].filter((chat) => chat.forkedFromChatId)

  test("with a message, the copy runs there and reports only its own reply", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { root, chatId, workerChatId } = await replied(setup, { model: "gpt-5.6-sol", effort: "high" })
    const before = worker.entries(workerChatId)

    const fork = await main.orchestrator.forkChat(root, { chatId, title: "Tests", message: "now the tests" })
    expect(fork).toMatchObject({ title: "Tests", machine: "studio", parentChatId: root, createdByChatId: root, hidden: true })
    const copy = remoteOf(main, fork.chatId).chatId
    expect(main.store.getChat(fork.chatId)?.remote).toEqual(main.store.getChat(chatId)!.remote)
    expect(worker.store.getChat(copy)).toMatchObject({
      title: "Tests", forkedFromChatId: workerChatId, createdByChatId: peerLinkChatId("main-mac", 0), pendingForkSessionToken: "thread-1",
    })
    expect(worker.store.getChat(copy)).not.toHaveProperty("parentChatId")
    await until(() => worker.codex.hasOpenTurn(copy), "the copy's turn")
    await until(() => plane.forwardsOf("send_message").length === 1, "the forwarded message")
    expect(plane.forwardsOf("send_message")[0]!.body).toMatchObject({ chatId: copy, message: "now the tests", model: "gpt-5.6-sol", effort: "high" })

    worker.codex.finish(copy, "Tests green.")
    await until(() => main.orchestrator.readChat({ chatId: fork.chatId }).chat.status === "completed", "the fork settling")
    expect(main.texts(fork.chatId)).toEqual([`Running on studio: https://studio.kanna.sh/chat/${copy}`, "Tests green."])
    main.codex.finish(root, "ok")
    const reports = () => main.prompts(root).flatMap((entry) => entry.kind === "user_prompt" && entry.source?.kind === "report" ? [entry.content] : [])
    await until(() => reports().some((text) => text.includes("Tests green.")), "the fork's report")
    expect(reports().find((text) => text.includes("Tests green."))!.split("Tests green.")[0]).not.toContain(`Running on`)
    expect(worker.entries(workerChatId)).toEqual(before)
  })

  test("without a message it sits idle and takes a later one", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { root, chatId } = await replied(setup)
    const fork = await main.orchestrator.forkChat(root, { chatId, title: "Later" })
    expect(fork.status).toBe("idle")
    expect(main.store.getChat(fork.chatId)).toMatchObject({ hasMessages: true, lastMessageAt: expect.any(Number) })
    expect(plane.forwardsOf("send_message")).toEqual([])
    const copy = remoteOf(main, fork.chatId)
    expect(copy.cursor).toBe(worker.entries(copy.chatId).length - 1)

    await main.orchestrator.sendMessage(root, { chatId: fork.chatId, title: "Later", message: "go", delivery: "queue" })
    await until(() => worker.codex.hasOpenTurn(copy.chatId), "the copy's turn")
    worker.codex.finish(copy.chatId, "Gone.")
    await until(() => main.orchestrator.readChat({ chatId: fork.chatId }).chat.status === "completed", "the fork settling")
    expect(main.texts(fork.chatId).slice(1)).toEqual(["Gone."])
  })

  test("a running source is copied up to its last finished turn, and runs on", async () => {
    const setup = await account()
    const { main, worker } = setup
    const { root, chatId, workerChatId } = await replied(setup)
    await main.orchestrator.sendMessage(root, { chatId, title: "Fix the build", message: "more", delivery: "queue" })
    await until(() => worker.codex.hasOpenTurn(workerChatId), "the source's second turn")
    worker.codex.say(workerChatId, "half done")
    await until(() => worker.texts(workerChatId).includes("half done"), "the source mid-turn")

    const fork = await main.orchestrator.forkChat(root, { chatId, title: "Branch", message: "other way" })
    const copy = remoteOf(main, fork.chatId).chatId
    expect(worker.texts(copy)).toEqual(["Build fixed."])
    expect(worker.codex.hasOpenTurn(workerChatId)).toBe(true)
    await until(() => worker.codex.hasOpenTurn(copy), "the copy's turn")
    worker.codex.finish(copy, "Other way done.")
    await until(() => main.orchestrator.readChat({ chatId: fork.chatId }).chat.status === "completed", "the fork settling")
    expect(main.texts(fork.chatId).slice(1)).toEqual(["Other way done."])
  })

  test("the user's fork is a listed chat of their own, and they can type in it", async () => {
    const setup = await account()
    const { main, worker } = setup
    const { chatId } = await replied(setup)
    const { chatId: forkId } = (await main.commands.fork(chatId)).result
    const fork = main.store.getChat(forkId)!
    expect(fork).toMatchObject({ title: "Fork: Fix the build", provider: "codex", remote: { machine: "studio" }, projectId: main.project.id })
    for (const field of ["parentChatId", "createdByChatId", "hidden"]) expect(fork).not.toHaveProperty(field)
    await main.agent.send({ type: "chat.send", chatId: forkId, provider: "codex", content: "hello" })
    const copy = remoteOf(main, forkId).chatId
    await until(() => worker.codex.hasOpenTurn(copy), "the copy's turn")
  })

  test("with machine, a chat main did not start is copied and left alone", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const own = await worker.userChat("the worker user's own")
    await worker.store.setSessionToken(own, "thread-own")
    worker.codex.finish(own, "Secret of the ages.")
    await until(() => worker.orchestrator.readChat({ chatId: own }).chat.status === "completed", "the worker's chat settling")
    const before = { entries: worker.entries(own), record: structuredClone(worker.store.getChat(own)) }
    const root = await main.userChat()

    const fork = await main.orchestrator.forkChat(root, { machine: "studio", chatId: own, title: "Carry on", message: "carry on" })
    const copy = remoteOf(main, fork.chatId).chatId
    expect(main.store.getChat(fork.chatId)).toMatchObject({ projectId: main.project.id, provider: "codex", remote: { machine: "studio", projectId: worker.project.id, delegator: false } })
    await until(() => worker.codex.hasOpenTurn(copy), "the copy's turn")
    // It named no model, so the copy keeps the one its source ran with.
    expect(worker.codex.turn(copy).model).toBe(worker.codex.turnsFor(own)[0]!.model)
    worker.codex.finish(copy, "Carried on.")
    await until(() => main.orchestrator.readChat({ chatId: fork.chatId }).chat.status === "completed", "the fork settling")
    expect(main.texts(fork.chatId).slice(1)).toEqual(["Carried on."])
    expect({ entries: worker.entries(own), record: worker.store.getChat(own)! }).toEqual({ entries: before.entries, record: before.record! })
    // Its own chat still takes no message from main.
    expect(await main.peer.callPeer("studio", "send_message", { chatId: own, message: "x", title: "x", delivery: "queue" }).catch((error) => error)).toMatchObject({ status: 404 })
    expect(plane.forwardsOf("create_chat")).toEqual([])
    await expect(main.orchestrator.forkChat(root, { machine: "studio", title: "x" })).rejects.toThrow("needs chatId")
  })

  test("a fork whose answers are lost makes one copy", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { root, chatId } = await replied(setup)
    plane.lostAnswers.set("fork_chat", 2)
    const fork = await main.orchestrator.forkChat(root, { chatId, title: "Once" })
    expect(plane.forwardsOf("fork_chat").map((entry) => entry.status)).toEqual([504, 504, 200])
    expect(forksOn(worker).map((chat) => chat.id)).toEqual([remoteOf(main, fork.chatId).chatId])
  })

  test("an older worker, and a worker's own refusal, both say why and leave nothing here", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { root, chatId, workerChatId } = await replied(setup)
    const count = main.store.state.chatsById.size
    const fork = () => main.orchestrator.forkChat(root, { chatId, title: "A copy" })

    const machine = plane.machines.get("studio")!
    const handle = machine.handle
    machine.handle = async (req, url, requestClass) => url.pathname.endsWith("/fork_chat") ? new Response("Not found", { status: 404 }) : handle(req, url, requestClass)
    await expect(fork()).rejects.toThrow("Update Kanna on studio to fork chats there.")
    machine.handle = handle

    await expect(main.orchestrator.forkChat(root, { machine: "studio", chatId: "no-such-chat", title: "x" })).rejects.toThrow("studio has no chat no-such-chat.")
    await expect(main.orchestrator.forkChat(root, { machine: "studio", chatId: peerLinkChatId("main-mac", 0), title: "x" })).rejects.toThrow("not a conversation to fork")
    await worker.store.setChatProvider(workerChatId, "cursor")
    await expect(fork()).rejects.toThrow("A Cursor chat cannot be forked")
    await worker.store.setChatProvider(workerChatId, "codex")
    await expect(main.orchestrator.forkChat(root, { chatId, title: "x", subchat: false })).rejects.toThrow("always a sub-chat")

    // Main failing after the worker copied: no stand-in is left behind.
    const setToken = main.store.setSessionToken
    main.store.setSessionToken = async () => { throw new Error("disk full") }
    await expect(fork()).rejects.toThrow("disk full")
    main.store.setSessionToken = setToken
    expect([...main.store.state.chatsById.values()].filter((chat) => !chat.deletedAt)).toHaveLength(count)
  })

  test("a chat still in its first turn there has nothing to fork yet", async () => {
    const setup = await account()
    const { root, chatId, workerChatId } = await delegated(setup)
    await setup.worker.store.setSessionToken(workerChatId, "thread-1")
    await expect(setup.main.orchestrator.forkChat(root, { chatId, title: "x" })).rejects.toThrow("no completed turn to fork from yet")
  })

  test("a chat in plan mode forks only read-only copies", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { chatId } = await replied(setup)
    const planner = await main.store.createChat(main.project.id)
    await main.agent.send({ type: "chat.send", chatId: planner.id, provider: "codex", content: "plan it", planMode: true })
    await expect(main.orchestrator.forkChat(planner.id, { chatId, title: "x", message: "edit", planMode: false })).rejects.toThrow("must be in plan mode too")
    expect(plane.forwardsOf("fork_chat")).toEqual([])

    const fork = await main.orchestrator.forkChat(planner.id, { chatId, title: "Look", message: "look" })
    expect(main.store.getChat(fork.chatId)?.remote).toMatchObject({ planMode: true })
    const copy = remoteOf(main, fork.chatId).chatId
    await until(() => worker.codex.hasOpenTurn(copy), "the copy's turn")
    expect(worker.codex.turn(copy).planMode).toBe(true)
  })
})

describe("a call whose answer is lost", () => {
  /** The chats main has started on the worker. */
  function startedOn(worker: TestMachine) {
    return [...worker.store.state.chatsById.values()].filter((chat) => chat.createdByChatId === peerLinkChatId("main-mac", 0))
  }

  test("create_chat that landed but was never answered is retried, and makes one chat", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    plane.lostAnswers.set("create_chat", 2)
    const { chatId, workerChatId } = await delegated(setup)

    // Three tries reached the worker, all one call by their key.
    const tries = plane.forwardsOf("create_chat")
    expect(tries.map((entry) => entry.status)).toEqual([504, 504, 200])
    const keys = tries.map((entry) => (entry.body as { peerCallKey: string }).peerCallKey)
    expect(new Set(keys).size).toBe(1)
    expect(keys[0]).toBeString()

    expect(startedOn(worker).map((chat) => chat.id)).toEqual([workerChatId])
    expect(worker.codex.turnsFor(workerChatId)).toHaveLength(1)
    expect(worker.prompts(workerChatId)).toHaveLength(1)

    worker.codex.finish(workerChatId, "Build fixed.")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the remote chat settling")
    expect(main.texts(chatId).at(-1)).toBe("Build fixed.")
  })

  test("a follow-up that landed but was never answered is retried, and arrives once", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { chatId, workerChatId } = await delegated(setup)
    worker.codex.finish(workerChatId, "Build fixed.")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the first turn settling")

    plane.lostAnswers.set("send_message", 2)
    await main.agent.send({ type: "chat.send", chatId, provider: "codex", content: "now run the tests" })
    await until(() => plane.forwardsOf("send_message").length === 3, "the three tries")
    expect(plane.forwardsOf("send_message").map((entry) => entry.status)).toEqual([504, 504, 200])
    expect(new Set(plane.forwardsOf("send_message").map((entry) => (entry.body as { peerCallKey: string }).peerCallKey)).size).toBe(1)
    // Not the first turn's key: each turn is a call of its own.
    expect((plane.forwardsOf("send_message")[0]!.body as { peerCallKey: string }).peerCallKey)
      .not.toBe((plane.forwardsOf("create_chat")[0]!.body as { peerCallKey: string }).peerCallKey)

    expect(worker.prompts(workerChatId).map((entry) => entry.kind === "user_prompt" ? entry.content : null)).toEqual(["fix the build", "now run the tests"])
    expect(worker.store.getQueuedMessages(workerChatId)).toEqual([])
    expect(worker.codex.turnsFor(workerChatId)).toHaveLength(2)

    worker.codex.finish(workerChatId, "All green.")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the second turn settling")
    expect(main.texts(chatId).slice(1)).toEqual(["Build fixed.", "All green."])
  })
})

describe("a chat on the worker that says nothing", () => {
  test("ends here as an error, and the parent's report is that error and not the line naming the machine", async () => {
    const setup = await account()
    const { main, worker } = setup
    const { root, chatId, workerChatId } = await delegated(setup)
    await until(() => main.texts(chatId).length === 1, "the machine line")
    worker.codex.finishSilently(workerChatId)

    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "failed", "the remote chat ending")
    expect(main.texts(chatId)).toEqual([`Running on studio: https://studio.kanna.sh/chat/${workerChatId}`])
    expect(main.entries(chatId).at(-1)).toMatchObject({ kind: "result", isError: true, result: "The chat on studio finished without a reply." })

    main.codex.finish(root, "Handed off.")
    await until(() => main.codex.turnsFor(root).length === 2, "the report's turn")
    const report = main.codex.turn(root).content
    expect(report).toContain("The chat on studio finished without a reply.")
    expect(report).not.toContain("Running on studio")
  })
})

describe("stopping, steering and restarting", () => {
  test("a stop here stops the worker's chat", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { chatId, workerChatId } = await delegated(setup)
    await main.agent.cancel(chatId)
    await until(() => !worker.codex.hasOpenTurn(workerChatId), "the worker's turn stopping")
    expect(plane.forwardsOf("cancel_chat")).toMatchObject([{ body: { chatId: workerChatId }, status: 200 }])
    expect(worker.store.getChat(workerChatId)?.lastTurnOutcome).toBe("cancelled")
    expect(main.store.getChat(chatId)?.lastTurnOutcome).toBe("cancelled")
  })

  test("stopping the parent stops it, and so the worker's chat", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { root, chatId, workerChatId } = await delegated(setup)
    await main.agent.cancel(root)
    await until(() => !worker.codex.hasOpenTurn(workerChatId), "the worker's turn stopping")
    await until(() => plane.forwardsOf("cancel_chat").length === 1, "the forwarded stop")
    expect(plane.forwardsOf("cancel_chat")).toMatchObject([{ body: { chatId: workerChatId } }])
    expect(main.store.getChat(chatId)?.lastTurnOutcome).toBe("cancelled")
  })

  test("a steer does not cancel: it reaches the worker's chat as a steer, and the turn there is replaced", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { chatId, workerChatId } = await delegated(setup)
    await main.agent.enqueue({ type: "message.enqueue", chatId, content: "stop, do the tests first", steer: true })
    await until(() => worker.codex.turnsFor(workerChatId).length === 2, "the worker's replacement turn")
    // The forward is on record once its answer is back, a moment after the turn it started.
    await until(() => plane.forwardsOf("send_message").length === 1, "the forwarded steer")
    expect(plane.forwardsOf("cancel_chat")).toEqual([])
    expect(plane.forwardsOf("send_message")).toMatchObject([{ body: { chatId: workerChatId, message: "stop, do the tests first", delivery: "steer" } }])
    expect(worker.codex.turn(workerChatId).content).toContain("stop, do the tests first")

    worker.codex.finish(workerChatId, "Tests first, then the build. Done.")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the steered turn settling")
    expect(main.texts(chatId).at(-1)).toBe("Tests first, then the build. Done.")
  })

  test("a shutdown does not cancel, and the next boot polls on without sending anything again", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { root, chatId, workerChatId } = await delegated(setup)
    worker.codex.say(workerChatId, "Halfway.")
    await until(() => main.texts(chatId).includes("Halfway."), "the first reply mirrored")

    await main.agent.interruptForShutdown()
    await main.stop()
    expect(plane.forwardsOf("cancel_chat")).toEqual([])
    expect(worker.codex.hasOpenTurn(workerChatId)).toBe(true)
    expect(main.store.getChat(chatId)).toMatchObject({ resumePending: true })
    const tokenAtShutdown = main.store.getChat(chatId)!.sessionToken
    const sendsBefore = forwardedTools(plane)

    // The worker finishes while main is down.
    worker.codex.finish(workerChatId, "Build fixed.")
    await Bun.sleep(20)

    const rebooted = await startMachine(plane, "main-mac", { dataDir: main.dataDir, projectDir: main.projectDir })
    cleanups.push(async () => rebooted.stop())
    // What the store kept is enough to find the worker's chat again.
    expect(rebooted.store.getChat(chatId)).toMatchObject({ remote: { machine: "studio" }, sessionToken: tokenAtShutdown, resumePending: true })
    // The boot pass, as `server.ts` runs it.
    expect(await resumeInterruptedTurns({ store: rebooted.store, agent: rebooted.agent })).toEqual([chatId])
    await until(() => rebooted.orchestrator.readChat({ chatId }).chat.status === "completed", "the resumed turn settling")

    expect(forwardedTools(plane)).toEqual(sendsBefore)
    expect(rebooted.texts(chatId).filter((text) => text === "Halfway.")).toHaveLength(1)
    expect(rebooted.texts(chatId).at(-1)).toBe("Build fixed.")
    // No prompt nobody typed.
    expect(rebooted.prompts(chatId)).toHaveLength(1)
    expect(rebooted.store.getChat(root)).not.toBeNull()
  })
})

describe("when the worker or the account changes under it", () => {
  test("a worker that goes offline keeps the turn waiting, and it picks up when the worker is back", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { chatId, workerChatId } = await delegated(setup)
    plane.forwardStatus = 503
    const before = plane.forwards.length
    await until(() => plane.forwards.length > before + 1, "polls while offline")
    expect(main.orchestrator.readChat({ chatId }).chat.status).toBe("running")

    worker.codex.finish(workerChatId, "Build fixed.")
    plane.forwardStatus = null
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the turn settling once back")
    expect(main.texts(chatId).at(-1)).toBe("Build fixed.")
  })

  test("when this machine stops being main, the turn ends saying so and machines are offered no more", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { root, chatId, workerChatId } = await delegated(setup)
    expect(await main.orchestrator.getContext(root)).toHaveProperty("machines")

    plane.main = "studio"
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "failed", "the turn ending")
    expect(main.entries(chatId).at(-1)).toMatchObject({ kind: "result", isError: true, result: NOT_MAIN_ERROR })
    // The fleet list was a few seconds old and still said main. It is asked for again.
    expect(await main.orchestrator.getContext(root)).not.toHaveProperty("machines")
    // The worker's chat is not stopped by any of this.
    expect(worker.codex.hasOpenTurn(workerChatId)).toBe(true)
  })

  test("the link chat deleted on the worker ends the turn here", async () => {
    const setup = await account()
    const { main, worker } = setup
    const { chatId } = await delegated(setup)
    await worker.commands.delete(peerLinkChatId("main-mac", 0))
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "failed", "the turn ending")
    expect(String((main.entries(chatId).at(-1) as { result: string }).result)).toContain("cut this machine off")
  })
})

describe("secrets across machines", () => {
  const STRIPE = "sk_live_4f9a2c7e9b1d"
  const TOKEN = "tok_live_8c1e5f20a7"

  type Project = TestMachine["project"]

  function save(machine: TestMachine, project: Project, key: string, value: string) {
    return machine.secrets.set({ id: project.id, localPath: project.localPath }, key, value)
  }

  async function secondProject(machine: TestMachine) {
    const dir = await mkdtemp(path.join(tmpdir(), "kanna-peer-second-project-"))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    return machine.store.openProject(dir)
  }

  async function tool(machine: TestMachine, chatId: string, name: string, input: Record<string, unknown> = {}) {
    await until(() => machine.codex.tools.has(chatId), "the chat's tools")
    const result = await machine.codex.tools.get(chatId)!.execute(name, input)
    const text = result.content[0]!.text
    return { isError: Boolean(result.isError), text, value: result.isError ? null : JSON.parse(text) as Record<string, unknown> }
  }

  function toolRows(machine: TestMachine, chatId: string, name: string) {
    const rows = machine.entries(chatId)
    const calls = rows.filter((entry) => entry.kind === "tool_call" && entry.tool.toolName === name)
    const ids = new Set(calls.map((entry) => entry.kind === "tool_call" ? entry.tool.toolId : ""))
    return rows.filter((entry) => calls.includes(entry) || (entry.kind === "tool_result" && ids.has(entry.toolId)))
  }

  /** Everything kanna.sh forwarded, both ways, and every transcript on both machines, as text. */
  function everythingWritten(setup: { plane: FakeControlPlane; main: TestMachine; worker: TestMachine }) {
    const transcripts = (machine: TestMachine) => [...machine.store.state.chatsById.keys()].map((chatId) => machine.entries(chatId))
    return JSON.stringify([setup.plane.forwards, transcripts(setup.main), transcripts(setup.worker)])
  }

  async function accountWith(workerOptions: Parameters<typeof startMachine>[2]) {
    const plane = fakeControlPlane()
    const main = await startMachine(plane, "main-mac")
    const worker = await startMachine(plane, "studio", workerOptions)
    cleanups.push(main.cleanup, worker.cleanup)
    plane.main = "main-mac"
    return { plane, main, worker }
  }

  test("a chat on the worker runs a command with a secret that lives on main, and it is saved nowhere on the worker", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    await save(main, main.project, "STRIPE_KEY", STRIPE)
    const { chatId, workerChatId } = await delegated(setup)

    const ran = await worker.secretCli(workerChatId, ["exec", "STRIPE_KEY", "--", "true"])
    expect(ran.code).toBe(0)
    expect(ran.env).toEqual({ STRIPE_KEY: STRIPE })
    expect(ran.stdout + ran.stderr).not.toContain(STRIPE)

    // One answer from main, sealed: the names in the clear, the value not.
    const lent = plane.forwardsOf("lend_secrets")
    expect(lent).toHaveLength(1)
    expect(lent[0]).toMatchObject({ caller: "main-mac", target: "studio", status: 200, body: { chatId: workerChatId, keys: ["STRIPE_KEY"] } })
    expect(Object.keys(lent[0]!.body as object).sort()).toEqual(["chatId", "data", "from", "iv", "key", "keys", "request"])
    // The request came to main in an answer to its own read of the chat.
    const asked = plane.forwardsOf("read_chat").filter((entry) => entry.answer.includes("secretRequests"))
    expect(asked.length).toBeGreaterThan(0)
    expect(JSON.parse(asked[0]!.answer).secretRequests).toMatchObject([{ keys: ["STRIPE_KEY"] }])

    // Never written on the worker: not its store, not its disk, not a transcript.
    expect(await worker.secrets.listAll()).toEqual([])
    expect(existsSync(path.join(worker.dataDir, "secrets"))).toBe(false)
    expect(existsSync(path.join(worker.dataDir, "secrets.json"))).toBe(false)
    expect(everythingWritten(setup)).not.toContain(STRIPE)
    expect(everythingWritten(setup)).toContain("STRIPE_KEY")

    // Main's record of the pull, in the chat that stands for the worker's there: the name and the time.
    await until(() => toolRows(main, chatId, "lend_secrets").length === 2, "main's record of the pull")
    const record = toolRows(main, chatId, "lend_secrets")
    expect(record).toMatchObject([
      { kind: "tool_call", tool: { toolName: "lend_secrets", rawInput: { machine: "studio", keys: ["STRIPE_KEY"] } } },
      { kind: "tool_result", content: { lent: ["STRIPE_KEY"], missing: [] } },
    ])
    expect(record[0]!.createdAt).toBeGreaterThan(Date.now() - 60_000)
    // And the worker's, in the chat that used it.
    expect(toolRows(worker, workerChatId, "borrow_secrets")).toMatchObject([
      { kind: "tool_call", tool: { rawInput: { keys: ["STRIPE_KEY"] } } },
      { kind: "tool_result", content: { borrowed: { STRIPE_KEY: "main-mac" } } },
    ])
  })

  test("list_secrets there names main's secrets as main's, from what main said when the turn started", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    await save(main, main.project, "STRIPE_KEY", STRIPE)
    await save(main, main.project, "DB_URL", "postgres://main")
    await save(worker, worker.project, "DB_URL", "postgres://worker")
    const { workerChatId } = await delegated(setup)
    await until(() => plane.forwardsOf("offer_secrets").length === 1, "the names offered")
    expect(plane.forwardsOf("offer_secrets")[0]!.body).toEqual({ chatId: workerChatId, names: ["DB_URL", "STRIPE_KEY"] })

    const listed = (await tool(worker, workerChatId, "list_secrets")).value!
    expect((listed.secrets as Array<{ key: string }>).map((secret) => secret.key)).toEqual(["DB_URL"])
    expect(listed.fromSender).toEqual([{ key: "STRIPE_KEY", from: "main-mac" }])
    expect((await worker.secretCli(workerChatId, ["list"])).stdout).toContain("STRIPE_KEY\tfrom main-mac\n")
    // Listing asked main for nothing.
    expect(plane.forwardsOf("lend_secrets")).toEqual([])
    // Its own DB_URL is the one a command gets.
    expect((await worker.secretCli(workerChatId, ["exec", "DB_URL", "--", "true"])).env).toEqual({ DB_URL: "postgres://worker" })
    expect(plane.forwardsOf("lend_secrets")).toEqual([])
  })

  test("the value is held for the turn: a second command does not ask again, and the next turn does", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    await save(main, main.project, "STRIPE_KEY", STRIPE)
    const { root, chatId, workerChatId } = await delegated(setup)

    expect((await worker.secretCli(workerChatId, ["exec", "STRIPE_KEY", "--", "true"])).env).toEqual({ STRIPE_KEY: STRIPE })
    expect((await worker.secretCli(workerChatId, ["exec", "STRIPE_KEY", "--", "true"])).env).toEqual({ STRIPE_KEY: STRIPE })
    expect(plane.forwardsOf("lend_secrets")).toHaveLength(1)

    // The turn ends, and what it held goes with it.
    worker.codex.finish(workerChatId, "Build fixed.")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the first turn settling")
    await main.orchestrator.sendMessage(root, { chatId, message: "now deploy", title: "Fix the build", delivery: "queue" })
    await until(() => worker.codex.turnsFor(workerChatId).length === 2, "the worker's second turn")
    expect((await worker.secretCli(workerChatId, ["exec", "STRIPE_KEY", "--", "true"])).env).toEqual({ STRIPE_KEY: STRIPE })
    expect(plane.forwardsOf("lend_secrets")).toHaveLength(2)
    expect(await worker.secrets.listAll()).toEqual([])
  })

  test("only the sender's project on main: a secret in another project there is not sent", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    await save(main, main.project, "STRIPE_KEY", STRIPE)
    await save(main, await secondProject(main), "OTHER_PROJECT_KEY", "not-for-the-worker")
    const { chatId, workerChatId } = await delegated(setup)

    const ran = await worker.secretCli(workerChatId, ["exec", "OTHER_PROJECT_KEY", "--", "true"])
    expect(ran.code).toBe(1)
    expect(ran.env).toBeNull()
    expect(ran.stderr).toBe("kanna secret: No secret named OTHER_PROJECT_KEY in this project, or in the secrets of main-mac. Name it in your reply: the chat that sent this work can ask the user for it.\n")
    // Main answered at once that it has none, so nothing waited out a timeout.
    expect(plane.forwardsOf("lend_secrets")).toMatchObject([{ status: 200, body: { keys: [] } }])
    // The row's result is written once the worker has taken the answer, a moment after the command there returns.
    await until(() => toolRows(main, chatId, "lend_secrets").length === 2, "main's record of the pull")
    expect(toolRows(main, chatId, "lend_secrets").at(-1)).toMatchObject({ content: { lent: [], missing: ["OTHER_PROJECT_KEY"] } })
    expect(everythingWritten(setup)).not.toContain("not-for-the-worker")
    expect((await tool(worker, workerChatId, "list_secrets")).value!.fromSender).toEqual([{ key: "STRIPE_KEY", from: "main-mac" }])
  })

  test("when main is not running the chat's turn, the command fails with the reason and does not hang", async () => {
    const setup = await accountWith({ pullTimeoutMs: 150 })
    const { plane, main, worker } = setup
    await save(main, main.project, "STRIPE_KEY", STRIPE)
    const { chatId, workerChatId } = await delegated(setup)
    // Main stops reading the chat, as when it restarts or its turn there is over. The worker's chat runs on.
    await main.agent.cancel(chatId, { hideInterrupted: true })
    expect(worker.codex.hasOpenTurn(workerChatId)).toBe(true)

    const started = Date.now()
    const ran = await worker.secretCli(workerChatId, ["exec", "STRIPE_KEY", "--", "true"])
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(ran.code).toBe(1)
    expect(ran.env).toBeNull()
    expect(ran.stderr).toContain("main-mac did not send STRIPE_KEY within")
    expect(ran.stderr).toContain("It lends a secret only while it is running this chat's turn there, and only when it can reach this machine.")
    expect(plane.forwardsOf("lend_secrets")).toEqual([])
    // The request is not left for a later turn to answer.
    await main.orchestrator.sendMessage(await main.userChat("another chat"), { chatId, message: "carry on", title: "Fix the build", delivery: "queue" })
    await until(() => worker.codex.turnsFor(workerChatId).length === 2 || worker.store.getQueuedMessages(workerChatId).length === 1, "the follow-up arriving")
    await Bun.sleep(30)
    expect(plane.forwardsOf("lend_secrets")).toEqual([])
  })

  test("a turn the user starts by typing in the chat on main lends that chat's own project", async () => {
    const setup = await account()
    const { main, worker } = setup
    await save(main, main.project, "STRIPE_KEY", STRIPE)
    const { chatId, workerChatId } = await delegated(setup)
    worker.codex.finish(workerChatId, "Build fixed.")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the first turn settling")

    await main.agent.send({ type: "chat.send", chatId, provider: "codex", content: "now run the tests" })
    await until(() => worker.codex.turnsFor(workerChatId).length === 2, "the worker's second turn")
    expect((await worker.secretCli(workerChatId, ["exec", "STRIPE_KEY", "--", "true"])).env).toEqual({ STRIPE_KEY: STRIPE })
  })

  test("a sub-chat the delegated chat starts on the worker asks up the same chain: its sender there, then main", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    await save(main, main.project, "STRIPE_KEY", STRIPE)
    await save(worker, worker.project, "WORKER_KEY", "saved-on-the-worker")
    const { chatId, workerChatId } = await delegated(setup)
    const second = await secondProject(worker)
    const helper = await worker.orchestrator.createChat(workerChatId, { message: "a part of it", title: "Helper", delegator: false, projectId: second.id })
    await until(() => worker.codex.hasOpenTurn(helper.chatId), "the helper's turn")
    // The delegated chat has handed off and waits; main still runs its turn for it.
    worker.codex.finish(workerChatId, "Handed off.")
    await until(() => !worker.agent.activeTurns.has(workerChatId), "the delegated chat's turn ending")

    const ran = await worker.secretCli(helper.chatId, ["exec", "WORKER_KEY", "STRIPE_KEY", "--", "true"], second.localPath)
    expect(ran.code).toBe(0)
    expect(ran.env).toEqual({ WORKER_KEY: "saved-on-the-worker", STRIPE_KEY: STRIPE })
    // Main was asked only for what the worker's own chain did not have, for the chat it started.
    expect(plane.forwardsOf("lend_secrets")).toMatchObject([{ body: { chatId: workerChatId, keys: ["STRIPE_KEY"] } }])
    expect(toolRows(main, chatId, "lend_secrets")[0]).toMatchObject({ tool: { rawInput: { keys: ["STRIPE_KEY"] } } })
    expect((await tool(worker, helper.chatId, "list_secrets")).value!.fromSender).toEqual([
      { key: "WORKER_KEY", from: 'chat "Fix the build"' },
      { key: "STRIPE_KEY", from: "main-mac" },
    ])
    expect(everythingWritten(setup)).not.toContain(STRIPE)
  })

  test("a chat the worker's own user drives borrows nothing from main", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    await save(main, main.project, "STRIPE_KEY", STRIPE)
    await delegated(setup)
    const own = await worker.userChat("the worker user's own work")
    const ran = await worker.secretCli(own, ["exec", "STRIPE_KEY", "--", "true"])
    expect(ran.code).toBe(1)
    expect(plane.forwardsOf("lend_secrets")).toEqual([])
    expect(plane.forwardsOf("read_chat").some((entry) => entry.answer.includes("secretRequests"))).toBe(false)
  })

  test("a worker from before this still runs the chat, with nothing offered or lent, and says so when asked", async () => {
    const setup = await accountWith({ withoutSecretTools: true })
    const { plane, main, worker } = setup
    await save(main, main.project, "STRIPE_KEY", STRIPE)
    await save(worker, worker.project, "DEPLOY_TOKEN", TOKEN)
    const { root, chatId, workerChatId } = await delegated(setup)
    // The offer got the 404 of a path that is not served, and the turn went on.
    await until(() => plane.forwardsOf("offer_secrets").length === 1, "the offer")
    expect(plane.forwardsOf("offer_secrets")).toMatchObject([{ status: 404 }])
    worker.codex.say(workerChatId, "Working.")
    await until(() => main.texts(chatId).includes("Working."), "the reply mirrored")

    const listed = await tool(main, root, "list_secrets", { machine: "studio" })
    expect(listed.isError).toBe(true)
    expect(listed.text).toBe("studio runs a Kanna from before its secrets could be listed from another machine. Update Kanna on studio.")
    const imported = await tool(main, root, "import_secret", { chatId, key: "DEPLOY_TOKEN" })
    expect(imported.isError).toBe(true)
    expect(imported.text).toBe("studio has no such chat any more, or runs a Kanna from before a secret could be imported from it.")
    expect(await main.secrets.list(main.project.id)).toMatchObject([{ key: "STRIPE_KEY" }])
  })

  test("main lists another machine's secrets by name and project, and only main can", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    await save(worker, worker.project, "DEPLOY_TOKEN", TOKEN)
    const { root, workerChatId } = await delegated(setup)

    const listed = await tool(main, root, "list_secrets", { machine: "studio" })
    expect(listed.value).toMatchObject({
      machine: "studio",
      projects: [{ projectId: worker.project.id, path: worker.project.localPath, secrets: [{ key: "DEPLOY_TOKEN" }] }],
    })
    expect(listed.text).not.toContain(TOKEN)
    expect(plane.forwardsOf("list_secrets")[0]!.answer).not.toContain(TOKEN)

    const notMain = await tool(worker, workerChatId, "list_secrets", { machine: "main-mac" })
    expect(notMain.isError).toBe(true)
    expect(notMain.text).toBe(NOT_MAIN_ERROR)
    expect((await tool(main, root, "list_secrets", { machine: "nowhere" })).text).toContain("is not a machine this one can delegate to")
  })

  test("main imports a secret the worker's chat captured, sealed to a key main made, with no turn running there", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    const { root, chatId, workerChatId } = await delegated(setup)
    expect((await worker.secretCli(workerChatId, ["capture", "DEPLOY_TOKEN", "--", "printf", TOKEN])).code).toBe(0)
    worker.codex.finish(workerChatId, "Saved DEPLOY_TOKEN.")
    await until(() => main.orchestrator.readChat({ chatId }).chat.status === "completed", "the turn settling")
    expect(main.agent.activeTurns.has(chatId)).toBe(false)

    const imported = await tool(main, root, "import_secret", { chatId, key: "DEPLOY_TOKEN", as: "STUDIO_DEPLOY_TOKEN" })
    expect(imported.isError).toBe(false)
    expect(imported.value).toMatchObject({ imported: "STUDIO_DEPLOY_TOKEN", key: "DEPLOY_TOKEN", fromChatId: chatId, machine: "studio" })
    expect(await main.secrets.read(main.project.id, ["STUDIO_DEPLOY_TOKEN"])).toEqual({ STUDIO_DEPLOY_TOKEN: TOKEN })
    expect((await main.secretCli(root, ["exec", "STUDIO_DEPLOY_TOKEN", "--", "true"])).env).toEqual({ STUDIO_DEPLOY_TOKEN: TOKEN })

    // What kanna.sh saw: the name going out, and bytes it cannot read coming back.
    const sent = plane.forwardsOf("get_secret")
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ caller: "main-mac", target: "studio", status: 200, body: { chatId: workerChatId, key: "DEPLOY_TOKEN" } })
    expect(Object.keys(sent[0]!.body as object).sort()).toEqual(["chatId", "key", "sealTo"])
    expect(Object.keys(JSON.parse(sent[0]!.answer) as object).sort()).toEqual(["data", "from", "iv", "key"])
    expect(everythingWritten(setup)).not.toContain(TOKEN)
    // The worker's record, in the link chat: which chat, which name.
    expect(toolRows(worker, peerLinkChatId("main-mac", 0), "get_secret")).toMatchObject([
      { kind: "tool_call", tool: { rawInput: { chatId: workerChatId, key: "DEPLOY_TOKEN" } } },
      { kind: "tool_result", content: { sent: ["DEPLOY_TOKEN"] } },
    ])
  })

  test("a chat above the one that started it imports too, and a chat outside the tree does not", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    await save(worker, worker.project, "DEPLOY_TOKEN", TOKEN)
    const root = await main.userChat()
    const middle = await main.orchestrator.createChat(root, { message: "coordinate the deploy", title: "Deploy", delegator: false })
    const remote = await main.orchestrator.createChat(middle.chatId, {
      message: "deploy it", title: "Deploy on studio", delegator: false, machine: "studio", projectId: worker.project.id, provider: "codex",
    })
    await until(() => parsePeerSessionToken(main.store.getChat(remote.chatId)?.sessionToken) !== null, "the worker's chat id")

    const stranger = await main.userChat("something else")
    const refused = await tool(main, stranger, "import_secret", { chatId: remote.chatId, key: "DEPLOY_TOKEN" })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("is not under this chat")
    expect(plane.forwardsOf("get_secret")).toEqual([])

    expect((await tool(main, root, "import_secret", { chatId: remote.chatId, key: "DEPLOY_TOKEN" })).isError).toBe(false)
    expect(await main.secrets.read(main.project.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: TOKEN })
  })

  test("an import never replaces what main has, and says when the worker has no such secret", async () => {
    const setup = await account()
    const { plane, main, worker } = setup
    await save(main, main.project, "DEPLOY_TOKEN", "the-one-main-relies-on")
    await save(worker, worker.project, "DEPLOY_TOKEN", "what-the-worker-wants-used")
    const { root, chatId } = await delegated(setup)

    const refused = await tool(main, root, "import_secret", { chatId, key: "DEPLOY_TOKEN" })
    expect(refused.isError).toBe(true)
    expect(refused.text).toBe("DEPLOY_TOKEN is already saved for this project, and import_secret replaces nothing. Pass as with another name.")
    // Refused here, before the worker was asked for anything.
    expect(plane.forwardsOf("get_secret")).toEqual([])
    expect(await main.secrets.read(main.project.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: "the-one-main-relies-on" })

    const missing = await tool(main, root, "import_secret", { chatId, key: "NOT_SAVED" })
    expect(missing.isError).toBe(true)
    expect(missing.text).toBe("No secret named NOT_SAVED is saved for that chat's project on studio.")
    expect((await main.secrets.list(main.project.id)).map((secret) => secret.key)).toEqual(["DEPLOY_TOKEN"])
  })
})
