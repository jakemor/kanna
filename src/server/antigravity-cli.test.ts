import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { PassThrough } from "node:stream"
import type { TranscriptEntry } from "../shared/types"
import {
  AntigravityCliManager,
  AntigravityUpdateTranslator,
  antigravityConversationPath,
  groupAntigravityModels,
  isAntigravityAuthError,
  parseAntigravityModelList,
  parseAntigravityUsage,
  parseAntigravityVersion,
  resolveAntigravityWireModel,
  translateAntigravityTool,
  type AntigravityChildProcess,
  type StartAntigravityTurnArgs,
} from "./antigravity-cli"
import type { HarnessEvent, HarnessToolRequest } from "./harness-types"

// What `agy acp` 1.5.23 wrote to stdout for real prompts, captured from the
// installed CLI: every `session/update`, each permission request, and the
// answer to `session/prompt`. Paths and ids are the only things changed.
const FIXTURES = path.join(import.meta.dir, "__fixtures__", "antigravity")

function fixtureLines(name: string): string[] {
  return readFileSync(path.join(FIXTURES, name), "utf8").split("\n").filter(Boolean)
}

function transcriptEntries(events: HarnessEvent[]): TranscriptEntry[] {
  return events.flatMap((event) => (event.type === "transcript" && event.entry ? [event.entry] : []))
}

/** Run a captured turn's updates through the translator, as the manager does. */
function translate(name: string, options = { skipPlanApproval: false }) {
  const translator = new AntigravityUpdateTranslator(options)
  const events: HarnessEvent[] = []
  for (const line of fixtureLines(name)) {
    const message = JSON.parse(line)
    if (message.method === "session/update") events.push(...translator.push(message.params.update))
  }
  events.push(...translator.flush())
  return { translator, entries: transcriptEntries(events) }
}

function toolCalls(entries: TranscriptEntry[]) {
  return entries.flatMap((entry) => entry.kind === "tool_call" ? [entry.tool] : [])
}

function resultFor(entries: TranscriptEntry[], toolId: string) {
  return entries.find((entry) => entry.kind === "tool_result" && entry.toolId === toolId)
}

describe("AntigravityUpdateTranslator on captured turns", () => {
  test("a read, a command and a write become one call and one result each", () => {
    const { entries } = translate("tools.jsonl")
    const calls = toolCalls(entries)
    expect(calls.map((tool) => tool.toolKind)).toEqual(["read_file", "bash", "write_file"])
    expect(calls[0]).toMatchObject({ toolName: "Read", input: { filePath: "/work/app/a.txt" } })
    // `toolSummary` is the CLI's own line about the call: it is the description.
    expect(calls[1]).toMatchObject({ input: { command: "echo hi > c.txt", description: "Write hi to c.txt" } })
    expect(calls[2]).toMatchObject({ input: { filePath: "/work/app/d.txt", content: "done\n" } })

    // Each call is sent three or four times (in_progress, pending, completed): one result.
    expect(entries.filter((entry) => entry.kind === "tool_result")).toHaveLength(3)
    expect(resultFor(entries, calls[0]!.toolId)).toMatchObject({
      content: "Showing lines 1-1 of 1\n1: hello file",
      isError: false,
    })
    expect(resultFor(entries, calls[1]!.toolId)).toMatchObject({
      content: "Command exited with code 0.\n\nNo output from the command.",
    })
  })

  test("text chunks join into one entry, after the tools that came before it", () => {
    const { entries } = translate("tools.jsonl")
    const texts = entries.filter((entry) => entry.kind === "assistant_text")
    expect(texts).toHaveLength(1)
    expect(texts[0]).toMatchObject({
      text: "1. Read [a.txt](file:///work/app/a.txt), which contains `hello file`.\n"
        + "2. Ran `echo hi > c.txt`, creating [c.txt](file:///work/app/c.txt) (exit code 0).\n"
        + "3. Created [d.txt](file:///work/app/d.txt) containing `done`.",
    })
    const kinds = entries.map((entry) => entry.kind).filter((kind) => kind !== "context_window_updated")
    expect(kinds[kinds.length - 1]).toBe("assistant_text")
  })

  test("usage updates are the context window, and an empty one is skipped", () => {
    const { entries } = translate("tools.jsonl")
    const usage = entries.flatMap((entry) => entry.kind === "context_window_updated" ? [entry.usage] : [])
    expect(usage[0]).toEqual({ usedTokens: 18287, maxTokens: 1048576, compactsAutomatically: true })
    expect(usage.every((snapshot) => snapshot.usedTokens > 0)).toBe(true)
  })

  test("the session's commands are kept for the slash menu", () => {
    const { translator } = translate("tools.jsonl")
    expect(translator.commands.map((command) => command.name)).toEqual(["goal", "compact", "plan", "learn"])
    expect(translator.commands[0]).toMatchObject({ source: "skill", description: expect.stringContaining("goal") })
  })

  test("edits, a failing command, a search, steps, a subagent and an MCP call", () => {
    const { entries } = translate("more-tools.jsonl")
    const calls = toolCalls(entries)

    const edits = calls.filter((tool) => tool.toolKind === "edit_file")
    // One `edit_file` with a single replacement, then one with two under `Edits`.
    expect(edits.map((tool) => tool.input)).toEqual([
      { filePath: "/work/app/notes.md", oldString: "beta", newString: "BETA" },
      { filePath: "/work/app/notes.md", oldString: "alpha", newString: "ALPHA" },
      { filePath: "/work/app/notes.md", oldString: "gamma", newString: "GAMMA" },
    ])
    expect(edits[1]!.toolId).toEndWith("#1")
    expect(edits[2]!.toolId).toEndWith("#2")
    expect(resultFor(entries, edits[1]!.toolId)).toBeDefined()
    expect(resultFor(entries, edits[2]!.toolId)).toBeDefined()

    // The command's status is "completed"; its exit code says it failed.
    const failing = calls.find((tool) => tool.toolKind === "bash" && tool.input.command === "cat missing-file.txt")!
    expect(resultFor(entries, failing.toolId)).toMatchObject({
      isError: true,
      // Off a pty, so CRLF on the wire.
      content: "Command exited with code 1.\n\nCommand output:\ncat: missing-file.txt: No such file or directory\n",
    })

    expect(calls.find((tool) => tool.toolKind === "web_search")).toMatchObject({ input: { query: "agent client protocol" } })

    const steps = calls.filter((tool) => tool.toolKind === "todo_write")
    expect(steps[steps.length - 1]!.input.todos).toEqual([
      { content: "Read a.txt", status: "completed", activeForm: "Read a.txt" },
      { content: "Read b.txt", status: "completed", activeForm: "Read b.txt" },
      { content: "Summarize", status: "completed", activeForm: "Summarize" },
    ])

    expect(calls.find((tool) => tool.toolKind === "subagent_task")).toMatchObject({
      input: { subagentType: "research", description: "File Reader" },
    })

    // Named the way the transcript filter knows Kanna's own tools (KannaToolEventFilter).
    expect(calls.find((tool) => tool.toolKind === "mcp_generic")).toMatchObject({
      toolName: "mcp__kanna__get_context",
      input: { server: "kanna", tool: "get_context", payload: {} },
    })
  })

  test("thoughts are dropped", () => {
    const { entries } = translate("more-tools.jsonl")
    expect(entries.some((entry) => entry.kind === "assistant_text" && entry.text.includes("rigid sequence"))).toBe(false)
  })

  test("a plan that asks for feedback is a plan approval with no result", () => {
    const { entries, translator } = translate("plan.jsonl")
    const plan = toolCalls(entries).find((tool) => tool.toolKind === "exit_plan_mode")!
    expect(plan.input.plan).toStartWith("# Implementation Plan: Add `e.txt`")
    expect(plan.input.summary).toContain("Implementation plan to add e.txt")
    expect(translator.planText).toBe(plan.input.plan!)
    // The write finished on the wire. Its result would show the card as answered.
    expect(resultFor(entries, plan.toolId)).toBeUndefined()
    // "I've created the implementation plan at …, reply to approve": the card says it.
    const last = entries.filter((entry) => entry.kind !== "context_window_updated").pop()
    expect(last).toMatchObject({ kind: "tool_call", tool: { toolKind: "exit_plan_mode" } })
  })

  test("with nobody to approve, the plan is a file write like any other", () => {
    const { entries, translator } = translate("plan.jsonl", { skipPlanApproval: true })
    const calls = toolCalls(entries)
    expect(calls.some((tool) => tool.toolKind === "exit_plan_mode")).toBe(false)
    const write = calls.find((tool) => tool.toolKind === "write_file")!
    expect(write.input.filePath).toEndWith("/implementation_plan.md")
    expect(resultFor(entries, write.toolId)).toBeDefined()
    expect(translator.planText).toStartWith("# Implementation Plan")
    expect(entries.some((entry) => entry.kind === "assistant_text" && entry.text.includes("implementation plan"))).toBe(true)
  })

  test("ask_question is a question card, and the CLI's prose copy of it is dropped", () => {
    const { entries } = translate("ask.jsonl")
    expect(toolCalls(entries)).toHaveLength(1)
    expect(toolCalls(entries)[0]).toMatchObject({
      toolKind: "ask_user_question",
      input: {
        questions: [{
          question: "Do you prefer tabs or spaces?",
          options: [{ label: "Tabs" }, { label: "Spaces" }],
          multiSelect: false,
        }],
      },
    })
    expect(entries.some((entry) => entry.kind === "tool_result")).toBe(false)
    expect(entries.some((entry) => entry.kind === "assistant_text")).toBe(false)
  })

  test("a cancelled command reports its result as failed", () => {
    const { entries } = translate("cancel.jsonl")
    const call = toolCalls(entries)[0]!
    expect(resultFor(entries, call.toolId)).toMatchObject({ isError: true })
  })
})

describe("translateAntigravityTool", () => {
  test("an artifact that asks for no feedback is a plain write", () => {
    const [tool] = translateAntigravityTool("write_file", {
      Path: "/home/.gemini/antigravity-cli/brain/s/walkthrough.md",
      Content: "# Walkthrough",
      ArtifactMetadata: { RequestFeedback: false, Summary: "Walkthrough", UserFacing: true },
    }, { planArtifactsAreApprovals: true })
    expect(tool).toMatchObject({ toolName: "Write", input: { content: "# Walkthrough" } })
  })

  test("another MCP server's tool splits at the first underscore", () => {
    const [tool] = translateAntigravityTool("mcp_linear_list_issues", { toolSummary: "List issues", team: "ENG" }, {
      planArtifactsAreApprovals: true,
    })
    expect(tool).toEqual({ suffix: "", toolName: "mcp__linear__list_issues", input: { team: "ENG" } })
  })

  test("an unknown tool keeps its name and arguments", () => {
    const [tool] = translateAntigravityTool("manage_task", { Action: "list" }, { planArtifactsAreApprovals: true })
    expect(tool).toEqual({ suffix: "", toolName: "manage_task", input: { Action: "list" } })
  })
})

describe("models", () => {
  // `agy models`, as printed.
  const MODELS_OUTPUT = [
    "Fetching available models...",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    "gemini-4-carbon-high\tGemini 4 Carbon (High)",
    "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
    "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
    "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    "",
  ].join("\n")

  test("rows fold into one model per family, with its thinking levels", () => {
    expect(parseAntigravityModelList(MODELS_OUTPUT)).toEqual([
      { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", isDefault: true },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: false },
      // "(Neon)" is part of the name, not a level.
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [], isDefault: false },
      { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", efforts: [], isDefault: false },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "low", isDefault: false },
    ])
  })

  test("the signed-out message lists nothing", () => {
    expect(parseAntigravityModelList(
      "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n",
    )).toEqual([])
  })

  test("the session's own model list groups the same way", () => {
    const session = JSON.parse(readFileSync(path.join(FIXTURES, "session-new.json"), "utf8"))
    const models = groupAntigravityModels(session.models.availableModels.map(
      (model: { modelId: string; name: string }) => ({ id: model.modelId, label: model.name }),
    ))
    expect(models.map((model) => model.id)).toEqual(session.configOptions[0].options.map((option: { value: string }) => option.value))
  })

  test("a turn's model id is picked from what the session offers", () => {
    const available = [
      "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
      "gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-carbon-low",
      "gemini-pro-orchestrator",
    ]
    expect(resolveAntigravityWireModel(available, "gemini-4-neon", "xhigh")).toBe("gemini-4-neon-xhigh")
    // Carbon stops at high.
    expect(resolveAntigravityWireModel(available, "gemini-4-carbon", "xhigh")).toBe("gemini-4-carbon-high")
    expect(resolveAntigravityWireModel(available, "gemini-4-carbon", undefined)).toBe("gemini-4-carbon-high")
    // No levels at all: the id alone.
    expect(resolveAntigravityWireModel(available, "gemini-pro-orchestrator", "high")).toBe("gemini-pro-orchestrator")
    expect(resolveAntigravityWireModel(available, "gemini-9", "high")).toBeNull()
  })
})

describe("usage, version, auth, paths", () => {
  test("parseAntigravityUsage reads the groups of `agy usage --json`", () => {
    const output = JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.75, reset_time: "2026-01-08T00:00:00Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "2026-01-01T05:00:00Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              // Never used: the reset time is the epoch.
              buckets: [{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }],
            },
          ],
        },
      },
    })
    expect(parseAntigravityUsage(output)).toEqual([
      {
        name: "Gemini Models",
        buckets: [
          { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.75, resetTime: "2026-01-08T00:00:00Z" },
          { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 1, resetTime: "2026-01-01T05:00:00Z" },
        ],
      },
      {
        name: "Claude and GPT models",
        buckets: [{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 1, resetTime: null }],
      },
    ])
    expect(parseAntigravityUsage("Error: Please sign in to view account usage.")).toBeNull()
  })

  test("version, auth errors and the conversation path", () => {
    expect(parseAntigravityVersion("1.5.23\n")).toBe("1.5.23")
    expect(isAntigravityAuthError("Error: Please sign in to view available models.")).toBe(true)
    expect(isAntigravityAuthError("Authentication required")).toBe(true)
    expect(isAntigravityAuthError("Unknown model ID: x")).toBe(false)
    expect(antigravityConversationPath("/home/me", "abc")).toBe("/home/me/.gemini/antigravity-cli/conversations/abc.db")
  })
})

// ---------------------------------------------------------------------------
// The manager, against a stand-in for `agy acp`
// ---------------------------------------------------------------------------

interface FakeAcp {
  child: AntigravityChildProcess
  /** Every message the adapter wrote, parsed. */
  sent: Array<Record<string, any>>
  killed: () => boolean
}

/**
 * Speaks the server's side of the protocol: answers the handshake, and for
 * `session/prompt` writes `promptLines` (a captured turn) and, when
 * `holdPrompt` is set, leaves the prompt unanswered until `session/cancel`.
 */
function fakeAcp(options: {
  promptLines?: string[]
  sessionError?: { code: number; message: string }
  holdPrompt?: boolean
  onMessage?: (message: Record<string, any>) => void
}): FakeAcp {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const sent: Array<Record<string, any>> = []
  const listeners: Record<string, Array<(value: never) => void>> = { close: [], error: [] }
  let killed = false
  let promptId: number | null = null
  const session = JSON.parse(readFileSync(path.join(FIXTURES, "session-new.json"), "utf8"))
  const reply = (id: unknown, result: unknown) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`)

  let buffered = ""
  stdin.on("data", (chunk) => {
    buffered += chunk.toString()
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line) as Record<string, any>
      sent.push(message)
      options.onMessage?.(message)
      switch (message.method) {
        case "initialize":
          reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } })
          break
        case "session/new":
        case "session/resume":
        case "session/fork":
          if (options.sessionError) {
            stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: options.sessionError })}\n`)
          } else {
            reply(message.id, {
              ...session,
              sessionId: message.method === "session/resume" ? message.params.sessionId : message.method === "session/fork" ? "sess-forked" : "sess-new",
            })
          }
          break
        case "session/set_mode":
        case "session/set_model":
          reply(message.id, {})
          break
        case "session/prompt": {
          promptId = message.id
          for (const promptLine of options.promptLines ?? []) {
            const parsed = JSON.parse(promptLine)
            // The capture's last line answers its own prompt id; answer this one.
            if (parsed.result?.stopReason) {
              if (!options.holdPrompt) reply(promptId, parsed.result)
            } else {
              stdout.write(`${promptLine}\n`)
            }
          }
          break
        }
        case "session/cancel":
          if (promptId !== null) reply(promptId, { stopReason: "cancelled" })
          break
      }
    }
  })

  return {
    sent,
    killed: () => killed,
    child: {
      stdin,
      stdout,
      stderr,
      kill: () => {
        killed = true
        return true
      },
      once: (event: "close" | "error", listener: (value: never) => void) => {
        listeners[event]!.push(listener)
        return undefined
      },
    } as unknown as AntigravityChildProcess,
  }
}

function turnArgs(overrides: Partial<StartAntigravityTurnArgs> = {}): StartAntigravityTurnArgs {
  return {
    cwd: "/work/app",
    content: "hello",
    model: "gemini-4-hydrogen",
    effort: "medium",
    planMode: false,
    sessionToken: null,
    forkSession: false,
    ...overrides,
  }
}

async function collect(stream: AsyncIterable<HarnessEvent>) {
  const events: HarnessEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

function requestsOf(fake: FakeAcp, method: string) {
  return fake.sent.filter((message) => message.method === method)
}

describe("AntigravityCliManager.startTurn", () => {
  test("runs `agy acp`, makes a session with Kanna's instructions, and replays the turn", async () => {
    const fake = fakeAcp({ promptLines: fixtureLines("tools.jsonl") })
    const spawns: Array<{ cwd: string; argv: string[]; env?: Record<string, string> }> = []
    const manager = new AntigravityCliManager({
      spawnProcess: (args) => {
        spawns.push(args)
        return fake.child
      },
    })

    const turn = await manager.startTurn(turnArgs({
      env: { KANNA_TOOLS_AUTH: "abc" },
      instructions: "Kanna rules",
      agentId: "antigravity/gemini-4-hydrogen",
      agentCorrection: "<system-message>corrected</system-message>",
    }))
    const events = await collect(turn.stream)
    const entries = transcriptEntries(events)

    expect(spawns).toEqual([{ cwd: "/work/app", argv: ["acp"], env: { KANNA_TOOLS_AUTH: "abc" } }])
    expect(requestsOf(fake, "initialize")[0]!.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })
    expect(requestsOf(fake, "session/new")[0]!.params).toEqual({
      cwd: "/work/app",
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: "Kanna rules" } } },
    })
    expect(requestsOf(fake, "session/set_mode")[0]!.params).toEqual({ sessionId: "sess-new", modeId: "default" })
    // The picker's model and effort, joined into the id the session lists.
    expect(requestsOf(fake, "session/set_model")[0]!.params).toEqual({ sessionId: "sess-new", modelId: "gemini-4-hydrogen-medium" })
    expect(requestsOf(fake, "session/prompt")[0]!.params).toEqual({
      sessionId: "sess-new",
      prompt: [{ type: "text", text: "hello" }],
    })

    expect(events[0]).toEqual({ type: "session_token", sessionToken: "sess-new" })
    expect(entries[0]).toMatchObject({ kind: "system_init", provider: "antigravity", model: "gemini-4-hydrogen" })
    expect(toolCalls(entries).map((tool) => tool.toolKind)).toEqual(["read_file", "bash", "write_file"])
    expect(entries[entries.length - 1]).toMatchObject({ kind: "result", subtype: "success", isError: false })
    expect(fake.killed()).toBe(true)
    expect(manager.liveSkills("/work/app").map((skill) => skill.name)).toEqual(["goal", "compact", "plan", "learn"])
  })

  test("every permission request is allowed", async () => {
    const fake = fakeAcp({ promptLines: fixtureLines("tools.jsonl") })
    const manager = new AntigravityCliManager({ spawnProcess: () => fake.child })
    await collect((await manager.startTurn(turnArgs())).stream)
    // The CLI numbers its requests with strings; the answers carry them back unchanged.
    const answers = fake.sent.filter((message) => message.result?.outcome)
    expect(answers).toEqual([
      { jsonrpc: "2.0", id: "1", result: { outcome: { outcome: "selected", optionId: "allow" } } },
      { jsonrpc: "2.0", id: "2", result: { outcome: { outcome: "selected", optionId: "allow" } } },
    ])
  })

  test("Kanna's tools go in as an MCP server of the session", async () => {
    const fake = fakeAcp({ promptLines: fixtureLines("ask.jsonl").slice(-1) })
    const manager = new AntigravityCliManager({ spawnProcess: () => fake.child })
    const turn = await manager.startTurn(turnArgs({
      customTools: { execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
    }))
    const entries = transcriptEntries(await collect(turn.stream))
    const [server] = requestsOf(fake, "session/new")[0]!.params.mcpServers
    expect(server).toMatchObject({ type: "http", name: "kanna", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/) })
    expect(server.headers).toEqual([{ name: "Authorization", value: expect.stringMatching(/^Bearer /) }])
    expect(entries[0]).toMatchObject({ kind: "system_init", mcpServers: [{ name: "kanna", status: "connected" }] })
  })

  test("a resumed session gets no second copy of the instructions, and a new agent id is said once", async () => {
    const fakes: FakeAcp[] = []
    const manager = new AntigravityCliManager({
      spawnProcess: () => {
        const fake = fakeAcp({ promptLines: fixtureLines("ask.jsonl").slice(-1) })
        fakes.push(fake)
        return fake.child
      },
    })
    const correction = "<system-message>corrected</system-message>"
    const start = (overrides: Partial<StartAntigravityTurnArgs>) => manager.startTurn(turnArgs({
      instructions: "Kanna rules",
      agentCorrection: correction,
      ...overrides,
    })).then((turn) => collect(turn.stream))
    const promptText = (fake: FakeAcp) => requestsOf(fake, "session/prompt")[0]!.params.prompt[0].text

    await start({ agentId: "antigravity/gemini-4-hydrogen" })
    await start({ agentId: "antigravity/gemini-4-hydrogen", sessionToken: "sess-new" })
    await start({ agentId: "antigravity/gemini-4-carbon", model: "gemini-4-carbon", sessionToken: "sess-new" })
    await start({ agentId: "antigravity/gemini-4-carbon", model: "gemini-4-carbon", sessionToken: "sess-new" })

    expect(requestsOf(fakes[1]!, "session/new")).toHaveLength(0)
    expect(requestsOf(fakes[1]!, "session/resume")[0]!.params).toEqual({ cwd: "/work/app", mcpServers: [], sessionId: "sess-new" })
    expect(promptText(fakes[0]!)).toBe("hello")
    expect(promptText(fakes[1]!)).toBe("hello")
    expect(promptText(fakes[2]!)).toBe(`hello\n\n${correction}`)
    expect(promptText(fakes[3]!)).toBe("hello")
  })

  test("a fork asks for one, and reports the new session", async () => {
    const fake = fakeAcp({ promptLines: fixtureLines("ask.jsonl").slice(-1) })
    const manager = new AntigravityCliManager({ spawnProcess: () => fake.child })
    const turn = await manager.startTurn(turnArgs({ sessionToken: "sess-source", forkSession: true }))
    const events = await collect(turn.stream)
    expect(requestsOf(fake, "session/fork")[0]!.params.sessionId).toBe("sess-source")
    expect(events[0]).toEqual({ type: "session_token", sessionToken: "sess-forked" })
  })

  test("plan mode sets the CLI's plan mode and parks the turn on the plan", async () => {
    const fake = fakeAcp({ promptLines: fixtureLines("plan.jsonl") })
    const manager = new AntigravityCliManager({ spawnProcess: () => fake.child })
    const requests: HarnessToolRequest[] = []
    let answer: (value: unknown) => void = () => undefined
    const turn = await manager.startTurn(turnArgs({
      planMode: true,
      onToolRequest: (request) => {
        requests.push(request)
        return new Promise((resolve) => { answer = resolve })
      },
    }))

    const events: HarnessEvent[] = []
    const done = (async () => {
      for await (const event of turn.stream) events.push(event)
    })()
    while (requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))

    expect(requestsOf(fake, "session/set_mode")[0]!.params.modeId).toBe("plan")
    expect(requests[0]!.tool.toolKind).toBe("exit_plan_mode")
    // Parked: the stream is open and no result has ended the turn, though the process is gone.
    expect(transcriptEntries(events).some((entry) => entry.kind === "result")).toBe(false)
    expect(fake.killed()).toBe(true)

    answer({ confirmed: true })
    await done
    // The follow-up turn carries the answer, so this one ends without a result of its own.
    expect(transcriptEntries(events).some((entry) => entry.kind === "result")).toBe(false)
  })

  test("with nobody to approve, the plan is the reply and the turn ends", async () => {
    const fake = fakeAcp({ promptLines: fixtureLines("plan.jsonl") })
    const manager = new AntigravityCliManager({ spawnProcess: () => fake.child })
    let asked = false
    const turn = await manager.startTurn(turnArgs({
      planMode: true,
      skipPlanApproval: true,
      onToolRequest: async () => {
        asked = true
        return {}
      },
    }))
    const entries = transcriptEntries(await collect(turn.stream))
    expect(asked).toBe(false)
    const texts = entries.filter((entry) => entry.kind === "assistant_text")
    expect(texts[texts.length - 1]).toMatchObject({ text: expect.stringMatching(/^# Implementation Plan: Add `e\.txt`/) })
    expect(entries[entries.length - 1]).toMatchObject({ kind: "result", subtype: "success" })
  })

  test("a question parks the turn in any mode", async () => {
    const fake = fakeAcp({ promptLines: fixtureLines("ask.jsonl") })
    const manager = new AntigravityCliManager({ spawnProcess: () => fake.child })
    const requests: HarnessToolRequest[] = []
    const turn = await manager.startTurn(turnArgs({
      onToolRequest: async (request) => {
        requests.push(request)
        return { answers: {} }
      },
    }))
    const entries = transcriptEntries(await collect(turn.stream))
    expect(requests.map((request) => request.tool.toolKind)).toEqual(["ask_user_question"])
    expect(entries.some((entry) => entry.kind === "result")).toBe(false)
  })

  test("interrupt sends session/cancel and the turn ends cancelled", async () => {
    const lines = fixtureLines("cancel.jsonl")
    // Up to the permission request: the command is then running.
    const running = lines.slice(0, lines.findIndex((line) => line.includes("session/request_permission")) + 1)
    const fake = fakeAcp({ promptLines: running, holdPrompt: true })
    const manager = new AntigravityCliManager({ spawnProcess: () => fake.child })
    const turn = await manager.startTurn(turnArgs())

    const events: HarnessEvent[] = []
    const done = (async () => {
      for await (const event of turn.stream) {
        events.push(event)
        if (event.entry?.kind === "tool_call") void turn.interrupt()
      }
    })()
    await done

    expect(requestsOf(fake, "session/cancel")).toEqual([
      { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-new" } },
    ])
    const entries = transcriptEntries(events)
    expect(entries[entries.length - 1]).toMatchObject({ kind: "result", subtype: "cancelled", isError: false })
    expect(fake.killed()).toBe(true)
  })

  test("a signed-out CLI ends the turn with where to sign in", async () => {
    const fake = fakeAcp({ sessionError: { code: -32000, message: "Authentication required" } })
    const manager = new AntigravityCliManager({ spawnProcess: () => fake.child })
    const entries = transcriptEntries(await collect((await manager.startTurn(turnArgs())).stream))
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      kind: "result",
      isError: true,
      result: "Antigravity is signed out. Run `agy` in a terminal and sign in with Google.",
    })
  })

  test("a model the session does not list fails the turn before any prompt is sent", async () => {
    const fake = fakeAcp({})
    const manager = new AntigravityCliManager({ spawnProcess: () => fake.child })
    const entries = transcriptEntries(await collect((await manager.startTurn(turnArgs({ model: "gemini-9" }))).stream))
    expect(entries[entries.length - 1]).toMatchObject({
      kind: "result",
      isError: true,
      result: expect.stringContaining('does not offer the model "gemini-9"'),
    })
    expect(requestsOf(fake, "session/prompt")).toHaveLength(0)
  })
})
