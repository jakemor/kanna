import { describe, expect, test } from "bun:test"
import type { ChatRemote } from "./events"
import type { HarnessEvent, HarnessTurn } from "./harness-types"
import { PeerCallError } from "./peer-client"
import type { PeerTurnEvent } from "../shared/protocol"
import { createSecretsInbox } from "./peer-secrets"
import type { PeerSocketPool } from "./peer-socket-pool"
import { formatPeerSessionToken, parsePeerSessionToken, startPeerTurn, type PeerTurnArgs } from "./peer-turn"

/**
 * The peer turn against a worker that is a script: each `read_chat` answers
 * with the next page, and the last page repeats. Sleeps are a millisecond, so
 * what is under test is the order of calls, not the clock.
 */

const REMOTE: ChatRemote = { machine: "studio", projectId: "p-worker", delegator: false }

interface Call {
  machine: string
  tool: string
  input: Record<string, unknown>
}

type Page = Record<string, unknown>

function page(status: string, entries: Array<Record<string, unknown>> = [], next?: Record<string, unknown>): Page {
  return { chat: { status }, entries, ...(next ? { next } : {}) }
}

function reply(index: number, text: string) {
  return { index, kind: "assistant_text", text }
}

function worker(pages: Page[], overrides: Partial<Record<string, (input: Record<string, unknown>) => unknown>> = {}) {
  const calls: Call[] = []
  const sleeps: number[] = []
  let read = 0
  const callPeer: PeerTurnArgs["callPeer"] = async (machine, tool, input) => {
    const body = input as Record<string, unknown>
    calls.push({ machine, tool, input: body })
    const override = overrides[tool]
    if (override) return override(body)
    if (tool === "create_chat") return { chatId: "w1", appUrl: "https://studio.kanna.sh/chat/w1" }
    if (tool === "read_chat") {
      const answer = pages[Math.min(read, pages.length - 1)]
      read += 1
      return answer
    }
    return {}
  }
  const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    sleeps.push(ms)
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(resolve, 1)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  })
  const of = (tool: string) => calls.filter((call) => call.tool === tool)
  return { calls, sleeps, callPeer, sleep, of }
}

function start(fake: ReturnType<typeof worker>, args: Partial<PeerTurnArgs> = {}) {
  return startPeerTurn({
    provider: "claude",
    remote: REMOTE,
    title: "Fix the build",
    content: "Fix the build on studio",
    sessionToken: null,
    callPeer: fake.callPeer,
    sleep: fake.sleep,
    pollMs: 10,
    newCallKey: () => "key-1",
    ...args,
  })
}

async function collect(turn: HarnessTurn) {
  const events: HarnessEvent[] = []
  for await (const event of turn.stream) events.push(event)
  return events
}

function texts(events: HarnessEvent[]) {
  return events.flatMap((event) => event.entry?.kind === "assistant_text" ? [event.entry.text] : [])
}

function tokens(events: HarnessEvent[]) {
  return events.flatMap((event) => event.type === "session_token" ? [event.sessionToken] : [])
}

function result(events: HarnessEvent[]) {
  const last = events[events.length - 1]?.entry
  return last?.kind === "result" ? last : null
}

describe("peer session token", () => {
  test("round-trips a chat id, a cursor (-1 included) and whether a reply is still owed", () => {
    for (const position of [
      { chatId: "w1", cursor: -1, silent: true },
      { chatId: "0f3a-b2", cursor: 41, silent: false },
    ]) {
      expect(parsePeerSessionToken(formatPeerSessionToken(position))).toEqual(position)
    }
    expect(formatPeerSessionToken({ chatId: "w1", cursor: -1, silent: true })).toBe("w1:-1:silent")
    expect(formatPeerSessionToken({ chatId: "w1", cursor: 7, silent: false })).toBe("w1:7")
    expect(parsePeerSessionToken(null)).toBeNull()
    expect(parsePeerSessionToken("a-claude-session-id")).toBeNull()
    expect(parsePeerSessionToken("w1:7:loud")).toBeNull()
    expect(parsePeerSessionToken("w1:")).toBeNull()
  })
})

describe("startPeerTurn", () => {
  test("first turn: creates the chat, names the machine, mirrors replies from the first entry", async () => {
    const fake = worker([
      page("running", [reply(2, "Looking at the build.")]),
      page("completed", [reply(5, "Fixed.")]),
      page("completed"),
    ])
    const events = await collect(start(fake, {
      remote: { ...REMOTE, delegator: true, provider: "codex", model: "gpt-worker-only", effort: "high", planMode: true },
    }))

    expect(fake.of("create_chat")).toEqual([{
      machine: "studio",
      tool: "create_chat",
      input: {
        message: "Fix the build on studio",
        title: "Fix the build",
        projectId: "p-worker",
        delegator: true,
        provider: "codex",
        model: "gpt-worker-only",
        effort: "high",
        planMode: true,
        peerCallKey: "key-1",
      },
    }])
    expect(fake.of("send_message")).toEqual([])
    // The cursor starts at -1: `after` is exclusive, and the first entry is 0.
    expect(fake.of("read_chat")[0]!.input).toEqual({ chatId: "w1", after: -1, kinds: ["assistant_text", "result", "interrupted"] })
    expect(fake.of("read_chat")[1]!.input).toMatchObject({ after: 2 })
    expect(fake.of("read_chat")[2]!.input).toMatchObject({ after: 5 })

    // Silent until the worker's first reply.
    expect(tokens(events)).toEqual(["w1:-1:silent", "w1:2", "w1:5"])
    expect(texts(events)).toEqual([
      "Running on studio: https://studio.kanna.sh/chat/w1",
      "Looking at the build.",
      "Fixed.",
    ])
    expect(result(events)).toMatchObject({ subtype: "success", isError: false })
  })

  test("a run option nobody set is left for the worker to choose", async () => {
    const fake = worker([page("completed")])
    await collect(start(fake))
    expect(Object.keys(fake.of("create_chat")[0]!.input).sort()).toEqual(["delegator", "message", "peerCallKey", "projectId", "title"])
  })

  test("one settled poll does not end the turn: a queued turn can start behind it", async () => {
    const fake = worker([
      page("running", [reply(1, "one")]),
      page("completed"),
      page("running", [reply(4, "two")]),
      page("completed"),
      page("completed"),
    ])
    const events = await collect(start(fake))
    expect(fake.of("read_chat")).toHaveLength(5)
    expect(texts(events).slice(1)).toEqual(["one", "two"])
    expect(result(events)).toMatchObject({ subtype: "success" })
  })

  test("needs_input and the two waiting states keep the turn open", async () => {
    const fake = worker([
      page("needs_input", [reply(1, "A question.")]),
      page("waiting_on_subagent"),
      page("waiting_on_subchats"),
      page("idle"),
      page("idle"),
    ])
    const events = await collect(start(fake))
    expect(fake.of("read_chat")).toHaveLength(5)
    expect(result(events)).toMatchObject({ subtype: "success" })
  })

  test("a writing call carries one key, the same on every retry and a new one each turn", async () => {
    let failures = 2
    const fake = worker([page("completed", [reply(1, "Done.")]), page("completed")])
    const callPeer: PeerTurnArgs["callPeer"] = async (machine, tool, input, options) => {
      const answer = await fake.callPeer(machine, tool, input, options)
      // The worker got it; the answer was lost on the way back.
      if (tool === "create_chat" && failures > 0) {
        failures -= 1
        throw new PeerCallError("studio did not answer within 60s", { final: false })
      }
      return answer
    }
    await collect(start(fake, { callPeer, newCallKey: undefined }))
    const creates = fake.of("create_chat")
    expect(creates).toHaveLength(3)
    const key = creates[0]!.input.peerCallKey
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(creates.map((call) => call.input.peerCallKey)).toEqual([key, key, key])
    // Whole inputs, not only the key: a retry is the same call.
    expect(creates[1]!.input).toEqual(creates[0]!.input)

    // The next turn is another call.
    const next = worker([page("completed", [reply(3, "Again.")]), page("completed")])
    await collect(start(next, { sessionToken: "w1:1", newCallKey: undefined }))
    expect(next.of("send_message")[0]!.input.peerCallKey).toBeString()
    expect(next.of("send_message")[0]!.input.peerCallKey).not.toBe(key)
  })

  test("reads and the stop carry no key: neither can double anything", async () => {
    const fake = worker([page("running")])
    const turn = start(fake, { sessionToken: "w1:2" })
    const done = collect(turn)
    await Bun.sleep(5)
    await turn.interrupt()
    await done
    expect(fake.of("read_chat").length).toBeGreaterThan(0)
    for (const call of [...fake.of("read_chat"), ...fake.of("cancel_chat")]) {
      expect(call.input).not.toHaveProperty("peerCallKey")
    }
    // One stop, never tried again.
    expect(fake.of("cancel_chat")).toHaveLength(1)
  })

  test("a first turn the worker ends without a reply is an error, so the machine line is never the report", async () => {
    const fake = worker([page("completed"), page("completed")])
    const events = await collect(start(fake))
    expect(texts(events)).toEqual(["Running on studio: https://studio.kanna.sh/chat/w1"])
    expect(result(events)).toMatchObject({ subtype: "error", isError: true, result: "The chat on studio finished without a reply." })
  })

  test("a chat that never ran there is the same error", async () => {
    const fake = worker([page("idle"), page("idle")])
    expect(result(await collect(start(fake)))).toMatchObject({ isError: true, result: "The chat on studio finished without a reply." })
  })

  test("a follow-up the worker ends without a reply is that error too", async () => {
    const fake = worker([page("completed"), page("completed")])
    const events = await collect(start(fake, { sessionToken: "w1:7" }))
    expect(result(events)).toMatchObject({ isError: true, result: "The chat on studio finished without a reply." })
  })

  test("a resumed turn remembers whether the reply had come before the restart", async () => {
    // It had: nothing new to read, and the turn ends well.
    const replied = worker([page("completed"), page("completed")])
    expect(result(await collect(start(replied, { sessionToken: "w1:10", resumed: true })))).toMatchObject({ subtype: "success" })

    // It had not, and still has not.
    const silent = worker([page("completed"), page("completed")])
    expect(result(await collect(start(silent, { sessionToken: "w1:10:silent", resumed: true })))).toMatchObject({
      isError: true,
      result: "The chat on studio finished without a reply.",
    })

    // It had not, and comes now.
    const late = worker([page("completed", [reply(12, "Here it is.")]), page("completed")])
    const events = await collect(start(late, { sessionToken: "w1:10:silent", resumed: true }))
    expect(tokens(events)).toEqual(["w1:12"])
    expect(result(events)).toMatchObject({ subtype: "success" })
  })

  test("a failed or stopped turn keeps its own reason, reply or not", async () => {
    const failed = worker([page("failed"), page("failed")])
    expect(result(await collect(start(failed)))).toMatchObject({ isError: true, result: "The chat on studio failed." })
    const stopped = worker([page("cancelled"), page("cancelled")])
    expect(result(await collect(start(stopped)))).toMatchObject({ isError: true, result: "The chat was stopped on studio." })
  })

  test("follow-up: messages the same chat with its title, queued, and reads on from the cursor", async () => {
    const fake = worker([page("running", [reply(9, "More.")]), page("completed"), page("completed")])
    const events = await collect(start(fake, { sessionToken: "w1:7", content: "And the tests?", remote: { ...REMOTE, model: "gpt-worker-only" } }))
    expect(fake.of("create_chat")).toEqual([])
    expect(fake.of("send_message").map((call) => call.input)).toEqual([
      { chatId: "w1", message: "And the tests?", title: "Fix the build", delivery: "queue", model: "gpt-worker-only", peerCallKey: "key-1" },
    ])
    expect(fake.of("read_chat")[0]!.input).toMatchObject({ chatId: "w1", after: 7 })
    // No line naming the machine again: that is the first turn's.
    expect(texts(events)).toEqual(["More."])
    // The message went, and no reply to it yet: written down before the first poll.
    expect(tokens(events)).toEqual(["w1:7:silent", "w1:9"])
  })

  test("steer: the message is delivered as a steer", async () => {
    const fake = worker([page("completed")])
    await collect(start(fake, { sessionToken: "w1:7", steered: true }))
    expect(fake.of("send_message")[0]!.input).toMatchObject({ delivery: "steer" })
  })

  test("resumed after a restart: polls from the cursor and sends nothing", async () => {
    const fake = worker([page("running", [reply(12, "Still going.")]), page("completed"), page("completed")])
    const events = await collect(start(fake, { sessionToken: "w1:10", resumed: true }))
    expect(fake.calls.map((call) => call.tool)).toEqual(["read_chat", "read_chat", "read_chat"])
    expect(fake.of("read_chat")[0]!.input).toMatchObject({ after: 10 })
    expect(texts(events)).toEqual(["Still going."])
    expect(result(events)).toMatchObject({ subtype: "success" })
  })

  test("a failed worker turn ends this one with the worker's error, not a blank one", async () => {
    const fake = worker([
      page("failed", [{ index: 3, kind: "result", text: "codex: model not available", error: true }]),
      page("failed"),
    ])
    const events = await collect(start(fake))
    expect(result(events)).toMatchObject({ subtype: "error", isError: true, result: "codex: model not available" })
    // The error entry was read, so the cursor is past it.
    expect(tokens(events)).toContain("w1:3:silent")
  })

  test("a chat stopped on the worker ends this turn as an error that says so", async () => {
    const fake = worker([
      page("cancelled", [{ index: 3, kind: "interrupted", text: "Turn stopped." }]),
      page("cancelled"),
    ])
    const events = await collect(start(fake))
    expect(result(events)).toMatchObject({ isError: true, result: "The chat was stopped on studio." })
  })

  test("an entry cut across pages is mirrored once, whole, and the cursor waits for all of it", async () => {
    const kinds = ["assistant_text", "result", "interrupted"]
    const fake = worker([
      page("running", [{ index: 4, kind: "assistant_text", text: "aaa", truncated: true, textOffset: 0, totalChars: 8 }], { after: 3, textOffset: 3, kinds }),
      page("running", [{ index: 4, kind: "assistant_text", text: "bbb", truncated: true, textOffset: 3, totalChars: 8 }], { after: 3, textOffset: 6, kinds }),
      page("completed", [
        { index: 4, kind: "assistant_text", text: "cc", truncated: true, textOffset: 6, totalChars: 8 },
        reply(6, "after"),
      ]),
      page("completed"),
    ])
    const events = await collect(start(fake, { sessionToken: "w1:3", resumed: true }))
    expect(texts(events)).toEqual(["aaabbbcc", "after"])
    // Never a token for index 4 before its last piece.
    expect(tokens(events)).toEqual(["w1:4", "w1:6"])
    const firstToken = events.findIndex((event) => event.type === "session_token")
    const whole = events.findIndex((event) => event.entry?.kind === "assistant_text")
    expect(whole).toBeLessThan(firstToken)
    // The pieces were asked for with the arguments `next` gave.
    expect(fake.of("read_chat").slice(0, 3).map((call) => call.input)).toEqual([
      { chatId: "w1", after: 3, kinds },
      { chatId: "w1", after: 3, textOffset: 3, kinds },
      { chatId: "w1", after: 3, textOffset: 6, kinds },
    ])
  })

  test("a failure that can pass is retried with a growing wait, and the turn goes on", async () => {
    let failures = 3
    const fake = worker([page("completed", [reply(1, "Done.")]), page("completed")])
    const callPeer: PeerTurnArgs["callPeer"] = async (machine, tool, input, options) => {
      if (tool === "read_chat" && failures > 0) {
        failures -= 1
        throw new PeerCallError("studio answered 503", { final: false, status: 503 })
      }
      return fake.callPeer(machine, tool, input, options)
    }
    const events = await collect(start(fake, { callPeer }))
    expect(fake.sleeps.slice(0, 3)).toEqual([10, 20, 40])
    expect(texts(events)).toContain("Done.")
    expect(result(events)).toMatchObject({ subtype: "success" })
  })

  test("the wait between retries stops growing at a minute", async () => {
    let failures = 6
    const fake = worker([page("completed"), page("completed")])
    const callPeer: PeerTurnArgs["callPeer"] = async (machine, tool, input, options) => {
      if (tool === "create_chat" && failures > 0) {
        failures -= 1
        throw new PeerCallError("offline", { final: false })
      }
      return fake.callPeer(machine, tool, input, options)
    }
    await collect(start(fake, { callPeer, pollMs: 20_000 }))
    expect(fake.sleeps.slice(0, 6)).toEqual([20_000, 40_000, 60_000, 60_000, 60_000, 60_000])
  })

  test("a final failure ends the turn with its reason", async () => {
    const fake = worker([], {
      create_chat: () => {
        throw new PeerCallError("Only this account's main machine can delegate. Change it at kanna.sh/fleet.", { final: true, status: 403 })
      },
    })
    const events = await collect(start(fake))
    expect(fake.calls).toHaveLength(1)
    expect(fake.sleeps).toEqual([])
    expect(result(events)).toMatchObject({
      subtype: "error",
      isError: true,
      result: "Only this account's main machine can delegate. Change it at kanna.sh/fleet.",
    })
  })

  test("the worker's chat going away mid-poll is final", async () => {
    let reads = 0
    const fake = worker([], {
      read_chat: () => {
        reads += 1
        if (reads === 1) return page("running", [reply(0, "Started.")])
        throw new PeerCallError("studio is not a machine this one can delegate to, or the chat there is gone.", { final: true, status: 404 })
      },
    })
    const events = await collect(start(fake))
    expect(texts(events)).toContain("Started.")
    expect(result(events)).toMatchObject({ isError: true })
    expect(result(events)!.result).toContain("the chat there is gone")
  })

  test("interrupt (a stop) cancels the worker's chat", async () => {
    const fake = worker([page("running")])
    const turn = start(fake, { sessionToken: "w1:2", resumed: true })
    const done = collect(turn)
    await turn.interrupt()
    const events = await done
    expect(fake.of("cancel_chat").map((call) => call.input)).toEqual([{ chatId: "w1" }])
    // The coordinator has already written how the turn ended.
    expect(result(events)).toBeNull()
  })

  test("interrupt while the chat is still being made waits for its id, then cancels it", async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const fake = worker([page("running")], {
      create_chat: async () => {
        await held
        return { chatId: "w9" }
      },
    })
    const turn = start(fake)
    const done = collect(turn)
    const interrupted = turn.interrupt()
    await Bun.sleep(5)
    expect(fake.of("cancel_chat")).toEqual([])
    release()
    await interrupted
    await done
    expect(fake.of("cancel_chat").map((call) => call.input)).toEqual([{ chatId: "w9" }])
  })

  test("close (a steer, a shutdown) only stops reading: the worker's chat is left running", async () => {
    const fake = worker([page("running")])
    const turn = start(fake, { sessionToken: "w1:2", resumed: true })
    const done = collect(turn)
    await Bun.sleep(5)
    turn.close()
    const events = await done
    const readsAtClose = fake.of("read_chat").length
    await Bun.sleep(20)
    expect(fake.of("cancel_chat")).toEqual([])
    expect(fake.of("read_chat")).toHaveLength(readsAtClose)
    expect(result(events)).toBeNull()
  })
})

describe("secrets of this chat's sender, for the worker's chat", () => {
  const STRIPE = "sk_live_4f9a2c7e9b1d"

  function rows(events: HarnessEvent[]) {
    return events.flatMap((event) => event.entry?.kind === "tool_call" || event.entry?.kind === "tool_result" ? [event.entry] : [])
  }

  /** A worker with a command waiting on secrets: the request rides on the pages given, with a real one-time key. */
  function waitingWorker(keys: string[], listedOn: number[]) {
    const inbox = createSecretsInbox()
    const request = { id: "request-1", keys, key: inbox.issue("request-1").key }
    const pages = [0, 1, 2, 3].map((index) => ({
      ...page(index < 2 ? "running" : "completed", index === 1 ? [reply(1, "Done.")] : []),
      ...(listedOn.includes(index) ? { secretRequests: [request] } : {}),
    }))
    return { inbox, request, fake: worker(pages) }
  }

  test("the names are offered when the turn starts, and a worker with no such tool is no trouble", async () => {
    const fake = worker([page("completed", [reply(1, "Done.")]), page("completed")])
    await collect(start(fake, { self: "main-mac", offered: ["STRIPE_KEY", "DB_URL"] }))
    expect(fake.calls.map((call) => call.tool).slice(0, 3)).toEqual(["create_chat", "offer_secrets", "read_chat"])
    expect(fake.of("offer_secrets")[0]!.input).toEqual({ chatId: "w1", names: ["STRIPE_KEY", "DB_URL"] })
    // Not in the chat's own calls: an older worker's tools would refuse a field they do not know.
    expect(fake.of("create_chat")[0]!.input).not.toHaveProperty("names")

    const old = worker([page("completed", [reply(1, "Done.")]), page("completed")], {
      offer_secrets: () => { throw new PeerCallError("studio is not a machine this one can delegate to, or the chat there is gone.", { final: true, status: 404 }) },
    })
    expect(result(await collect(start(old, { self: "main-mac", offered: ["STRIPE_KEY"] })))).toMatchObject({ subtype: "success" })

    // Nothing to offer, nothing sent; a follow-up and a resumed turn offer again.
    const none = worker([page("completed", [reply(1, "Done.")]), page("completed")])
    await collect(start(none, { self: "main-mac", offered: [] }))
    expect(none.of("offer_secrets")).toEqual([])
    const resumed = worker([page("completed", [reply(9, "Done.")]), page("completed")])
    await collect(start(resumed, { sessionToken: "w1:7", resumed: true, self: "main-mac", offered: ["STRIPE_KEY"] }))
    expect(resumed.calls.map((call) => call.tool)[0]).toBe("offer_secrets")
  })

  test("a request read from the chat is answered once, sealed to its key, and recorded by name", async () => {
    const { inbox, request, fake } = waitingWorker(["STRIPE_KEY", "DB_URL"], [0, 1])
    const asked: string[][] = []
    const events = await collect(start(fake, {
      self: "main-mac",
      lend: async (keys) => {
        asked.push(keys)
        return { STRIPE_KEY: STRIPE }
      },
    }))

    // Listed on two reads, answered on the first.
    expect(asked).toEqual([["STRIPE_KEY", "DB_URL"]])
    const sent = fake.of("lend_secrets")
    expect(sent).toHaveLength(1)
    expect(sent[0]!.input).toMatchObject({ chatId: "w1", request: request.id, keys: ["STRIPE_KEY"] })
    expect(JSON.stringify(fake.calls)).not.toContain(STRIPE)
    // Only the worker's key opens it, for this chat and these names.
    expect(inbox.open(sent[0]!.input, { from: "main-mac", to: "studio", chatId: "w1", keys: ["STRIPE_KEY"] }, "request-1")).toEqual({ STRIPE_KEY: STRIPE })

    // The record in this chat's transcript: what was asked, what went, what did not.
    expect(rows(events)).toMatchObject([
      { kind: "tool_call", tool: { toolName: "lend_secrets", rawInput: { machine: "studio", keys: ["STRIPE_KEY", "DB_URL"] } } },
      { kind: "tool_result", content: { lent: ["STRIPE_KEY"], missing: ["DB_URL"] } },
    ])
    expect(JSON.stringify(events)).not.toContain(STRIPE)
    expect(result(events)).toMatchObject({ subtype: "success" })
  })

  test("an answer that fails is the worker's to report: this turn records it and goes on", async () => {
    const { fake } = waitingWorker(["STRIPE_KEY"], [0])
    const callPeer: PeerTurnArgs["callPeer"] = async (machine, tool, input, options) => {
      if (tool === "lend_secrets") throw new PeerCallError("Nothing here is waiting for those secrets any more.", { final: true, status: 409 })
      return fake.callPeer(machine, tool, input, options)
    }
    const events = await collect(start(fake, { callPeer, self: "main-mac", lend: async () => ({ STRIPE_KEY: STRIPE }) }))
    expect(rows(events).at(-1)).toMatchObject({ kind: "tool_result", isError: true, content: "Nothing here is waiting for those secrets any more." })
    expect(texts(events)).toContain("Done.")
    expect(result(events)).toMatchObject({ subtype: "success" })
    expect(JSON.stringify(events)).not.toContain(STRIPE)

    // The same when this side cannot look the names up.
    const broken = waitingWorker(["STRIPE_KEY"], [0])
    const failed = await collect(start(broken.fake, { self: "main-mac", lend: async () => { throw new Error("Could not read from the keychain") } }))
    expect(rows(failed).at(-1)).toMatchObject({ isError: true, content: "Could not read from the keychain" })
    expect(broken.fake.of("lend_secrets")).toEqual([])
    expect(result(failed)).toMatchObject({ subtype: "success" })
  })

  test("a turn that lends nothing ignores requests, and so does any turn a request that is not one", async () => {
    const { fake } = waitingWorker(["STRIPE_KEY"], [0])
    const events = await collect(start(fake))
    expect(fake.of("lend_secrets")).toEqual([])
    expect(rows(events)).toEqual([])

    const junk = worker([
      { ...page("running"), secretRequests: [{ id: 7, keys: ["A"], key: "k" }, { id: "x", keys: ["lowercase"], key: "k" }, { id: "y", keys: [], key: "k" }, { id: "z", keys: ["A"] }, "nonsense"] },
      { ...page("completed", [reply(1, "Done.")]), secretRequests: "not a list" },
      page("completed"),
    ])
    let asked = 0
    const quiet = await collect(start(junk, { self: "main-mac", lend: async () => { asked += 1; return {} } }))
    expect(asked).toBe(0)
    expect(junk.of("lend_secrets")).toEqual([])
    expect(result(quiet)).toMatchObject({ subtype: "success" })
  })
})

describe("over the worker's socket", () => {
  /**
   * A socket that is a script: the test pushes `peer.turn` events at the turn's
   * subscription, or says the worker serves none.
   */
  function socket(options: { unavailable?: Error } = {}) {
    const listeners: Array<{ machine: string; chatId: string; listener: Parameters<PeerSocketPool["subscribe"]>[2]; closed: boolean }> = []
    const sockets: Pick<PeerSocketPool, "subscribe"> = {
      subscribe(machine, topic, listener) {
        const held = { machine, chatId: topic.type === "chat" ? topic.chatId : "", listener, closed: false }
        listeners.push(held)
        // As the pool does for a worker already known to serve no socket: told before subscribe returns.
        if (options.unavailable) listener.unavailable?.(options.unavailable)
        return () => { held.closed = true }
      },
    }
    const live = () => listeners.find((held) => !held.closed)
    async function opened() {
      for (let i = 0; i < 100 && !live(); i++) await Bun.sleep(1)
      return live()!
    }
    async function push(status: PeerTurnEvent["status"], extra: Partial<PeerTurnEvent> = {}) {
      const held = await opened()
      held.listener.turn?.({ type: "peer.turn", chatId: held.chatId, status, secretRequests: [], canWrite: true, ...extra })
    }
    return { sockets, listeners, opened, push }
  }

  test("the turn ends on the worker's settled status after the debounce, with one catch-up read", async () => {
    const fake = worker([page("completed", [reply(1, "Done.")])])
    const wire = socket()
    const turn = start(fake, { sockets: wire.sockets, settleMs: 20 })
    const events = collect(turn)
    await wire.push("running")
    await wire.push("idle")
    // A turn queued behind the first starts inside the debounce: not settled yet.
    await wire.push("running")
    await Bun.sleep(40)
    expect(fake.of("read_chat")).toEqual([])
    await wire.push("completed")
    const done = await events
    expect(fake.of("read_chat")).toHaveLength(1)
    expect(texts(done).at(-1)).toBe("Done.")
    expect(result(done)).toMatchObject({ subtype: "success" })
    expect(wire.listeners[0]).toMatchObject({ machine: "studio", chatId: "w1", closed: true })
    expect(fake.sleeps).toEqual([])
  })

  test("a secret request pushed over the socket is lent at once", async () => {
    const inbox = createSecretsInbox()
    const request = { id: "request-1", keys: ["STRIPE_KEY"], key: inbox.issue("request-1").key }
    const fake = worker([page("completed", [reply(1, "Done.")])])
    const wire = socket()
    const events = collect(start(fake, { sockets: wire.sockets, settleMs: 5, self: "main-mac", lend: async () => ({ STRIPE_KEY: "sk_test_1" }) }))
    await wire.push("needs_input", { secretRequests: [request] })
    for (let i = 0; i < 100 && fake.of("lend_secrets").length === 0; i++) await Bun.sleep(1)
    expect(fake.of("lend_secrets")[0]!.input).toMatchObject({ chatId: "w1", request: "request-1", keys: ["STRIPE_KEY"] })
    await wire.push("completed")
    expect(result(await events)).toMatchObject({ subtype: "success" })
    expect(fake.of("lend_secrets")).toHaveLength(1)
  })

  test("a worker that serves no socket is read on a timer, as before", async () => {
    const fake = worker([page("completed", [reply(1, "Done.")]), page("completed")])
    const wire = socket()
    const events = collect(start(fake, { sockets: wire.sockets }))
    ;(await wire.opened()).listener.unavailable?.(new Error("too old"))
    const done = await events
    expect(fake.of("read_chat").length).toBeGreaterThanOrEqual(2)
    expect(result(done)).toMatchObject({ subtype: "success" })
  })

  test("a worker already known to serve no socket, told inside subscribe, is read on a timer and unsubscribed", async () => {
    const fake = worker([page("completed", [reply(1, "Done.")]), page("completed")])
    const wire = socket({ unavailable: new Error("Not found.") })
    const done = await collect(start(fake, { sockets: wire.sockets }))
    expect(result(done)).toMatchObject({ subtype: "success" })
    expect(texts(done).at(-1)).toBe("Done.")
    expect(wire.listeners).toHaveLength(1)
    expect(wire.listeners[0]!.closed).toBe(true)
  })

  test("the link to this machine cut on the worker ends the turn with an error", async () => {
    const fake = worker([page("running")])
    const wire = socket()
    const events = collect(start(fake, { sockets: wire.sockets }))
    await wire.push("running", { canWrite: false })
    const done = await events
    expect(result(done)).toMatchObject({ subtype: "error", isError: true })
    expect(String(result(done)!.result)).toContain("studio")
  })

  test("a stop while waiting on the socket unsubscribes", async () => {
    const fake = worker([page("running")])
    const wire = socket()
    const turn = start(fake, { sockets: wire.sockets })
    const events = collect(turn)
    await wire.opened()
    turn.close()
    await events
    expect(wire.listeners.every((held) => held.closed)).toBe(true)
  })
})
