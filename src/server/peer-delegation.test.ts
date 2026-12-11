import { afterEach, describe, expect, test } from "bun:test"
import { fakeControlPlane, startMachine, until, type FakeControlPlane, type TestMachine } from "./__fixtures__/peer-machines"
import { KannaToolRuntime } from "./kanna-tools"
import { NOT_MAIN_ERROR } from "./peer-client"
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

  test("it cannot be forked", async () => {
    const setup = await account()
    const { main } = setup
    const { root, chatId } = await delegated(setup)
    await expect(main.orchestrator.forkChat(root, { chatId, title: "A copy" })).rejects.toThrow("runs on another machine cannot be forked")
    await expect(main.agent.forkChat(chatId)).rejects.toThrow("runs on another machine cannot be forked")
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
    expect(String((main.entries(chatId).at(-1) as { result: string }).result)).toContain("the chat there is gone")
  })
})
