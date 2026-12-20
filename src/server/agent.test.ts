import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { CodexAppServerManager } from "./codex-app-server"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  AgentCoordinator,
  buildAttachmentHintText,
  buildConcurrentAgentsNotice,
  buildPromptText,
  buildSteeredMessageContent,
  claudeCanUseTool,
  claudeLaunchOptions,
  claudeSystemPrompt,
  claudeToolset,
  formatQuestionAnswersFollowUp,
  maxClaudeContextWindowFromModelUsage,
  normalizeClaudeContextUsage,
  normalizeClaudeStreamMessage,
  normalizeClaudeUsageSnapshot,
  RESUME_AFTER_RESTART_MESSAGE,
} from "./agent"
import type { HarnessTurn } from "./harness-types"
import type { SubagentActivityUpdate } from "./background-tasks"
import type { ChatAttachment, TranscriptEntry } from "../shared/types"
import type { SessionArtifactStatus } from "./session-artifacts"
import { timestamped } from "./transcript"
import { outOfMemoryResumeMessage, OutOfMemoryWatch, type OomKill } from "./out-of-memory"
import { createKannaToolGateway } from "./kanna-tool-gateway"
import { runKannaToolCli } from "./kanna-tool-cli"

async function waitFor(condition: () => boolean, timeoutMs = 2000) {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition")
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private closed = false

  push(value: T) {
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter({ done: false, value })
      return
    }
    this.values.push(value)
  }

  close() {
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ done: true, value: undefined as never })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        if (this.values.length > 0) {
          return { done: false, value: this.values.shift() as T }
        }
        if (this.closed) {
          return { done: true, value: undefined as never }
        }
        return await new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve)
        })
      },
    }
  }
}

describe("formatQuestionAnswersFollowUp", () => {
  test("quotes each question with its answer, keyed by id or by text", () => {
    const text = formatQuestionAnswersFollowUp(
      [
        { id: "db", question: "Which database?" },
        { question: "Add tests?" },
        { question: "Anything else?" },
      ],
      { answers: { db: ["Postgres"], "Add tests?": ["Yes", "Unit only"] } },
    )
    expect(text).toBe([
      "Here are my answers to your questions:",
      "",
      "- Which database?\n  Postgres",
      "- Add tests?\n  Yes, Unit only",
      "- Anything else?\n  (no answer)",
    ].join("\n"))
  })
})

describe("normalizeClaudeStreamMessage", () => {
  test("normalizes assistant tool calls", () => {
    const entries = normalizeClaudeStreamMessage({
      type: "assistant",
      uuid: "msg-1",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tool-1",
            name: "Bash",
            input: {
              command: "pwd",
              timeout: 1000,
            },
          },
        ],
      },
    })

    expect(entries).toHaveLength(1)
    expect(entries[0]?.kind).toBe("tool_call")
    if (entries[0]?.kind !== "tool_call") throw new Error("unexpected entry")
    expect(entries[0].tool.toolKind).toBe("bash")
  })

  test("stamps a subagent's entries with the Agent call that spawned them", () => {
    const sidechain = normalizeClaudeStreamMessage({
      type: "assistant",
      uuid: "msg-2",
      parent_tool_use_id: "agent-1",
      message: {
        content: [
          { type: "text", text: "Exploring." },
          { type: "tool_use", id: "tool-2", name: "Grep", input: { pattern: "runTurn" } },
        ],
      },
    })
    expect(sidechain).toHaveLength(2)
    expect(sidechain.every((entry) => entry.parentToolUseId === "agent-1")).toBe(true)

    const sidechainResult = normalizeClaudeStreamMessage({
      type: "user",
      uuid: "msg-3",
      parent_tool_use_id: "agent-1",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-2", content: "found" }] },
    })
    expect(sidechainResult[0]?.parentToolUseId).toBe("agent-1")

    // The main thread carries null there and gets no stamp at all.
    const main = normalizeClaudeStreamMessage({
      type: "assistant",
      uuid: "msg-4",
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text: "Done." }] },
    })
    expect("parentToolUseId" in main[0]!).toBe(false)
  })

  test("normalizes result messages", () => {
    const entries = normalizeClaudeStreamMessage({
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 3210,
      result: "done",
    })

    expect(entries).toHaveLength(1)
    expect(entries[0]?.kind).toBe("result")
    if (entries[0]?.kind !== "result") throw new Error("unexpected entry")
    expect(entries[0].durationMs).toBe(3210)
  })

  test("normalizes Claude usage snapshots from SDK usage payloads", () => {
    const snapshot = normalizeClaudeUsageSnapshot({
      input_tokens: 4,
      cache_creation_input_tokens: 2715,
      cache_read_input_tokens: 21144,
      output_tokens: 679,
      tool_uses: 2,
      duration_ms: 654,
    }, 200_000)

    expect(snapshot).toEqual({
      usedTokens: 24_542,
      inputTokens: 23_863,
      cachedInputTokens: 21_144,
      outputTokens: 679,
      lastUsedTokens: 24_542,
      lastInputTokens: 23_863,
      lastCachedInputTokens: 21_144,
      lastOutputTokens: 679,
      toolUses: 2,
      durationMs: 654,
      maxTokens: 200_000,
      compactsAutomatically: false,
    })
  })

  test("normalizes Claude getContextUsage responses", () => {
    expect(normalizeClaudeContextUsage({
      totalTokens: 87_312,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      percentage: 43.7,
      categories: [],
    })).toEqual({
      usedTokens: 87_312,
      maxTokens: 200_000,
    })

    expect(normalizeClaudeContextUsage({ totalTokens: 12_345 })).toEqual({ usedTokens: 12_345 })
    expect(normalizeClaudeContextUsage({ totalTokens: 0, maxTokens: 200_000 })).toBeNull()
    expect(normalizeClaudeContextUsage(null)).toBeNull()
    expect(normalizeClaudeContextUsage("nope")).toBeNull()
  })

  test("reads the max Claude context window from modelUsage", () => {
    expect(maxClaudeContextWindowFromModelUsage({
      "claude-opus-4-6": {
        contextWindow: 200_000,
      },
      "claude-opus-4-6[1m]": {
        contextWindow: 1_000_000,
      },
    })).toBe(1_000_000)
  })

  // debugRaw contract: raw SDK JSON is stamped ONLY on system_init, the one
  // entry with a raw JSON view. Tool results get `structuredResult` instead,
  // and only for the kinds that render it. Stamping more doubled transcript
  // size on disk (a screenshot read held its base64 twice). This test pins
  // the exact set.
  test("stamps debugRaw on system_init only and structuredResult on structured tool results", () => {
    const systemInit = {
      type: "system",
      subtype: "init",
      uuid: "sys-1",
      model: "claude-opus-4-8",
      tools: ["Bash"],
      agents: [],
      slash_commands: [],
      mcp_servers: [],
    }
    const assistant = {
      type: "assistant",
      uuid: "msg-1",
      message: {
        content: [
          { type: "text", text: "Running it now." },
          { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "pwd" } },
        ],
      },
    }
    const toolResult = {
      type: "user",
      uuid: "msg-2",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tool-1", content: "/tmp", is_error: false },
        ],
      },
      tool_use_result: { stdout: "/tmp" },
    }
    const result = { type: "result", subtype: "success", is_error: false, duration_ms: 10, result: "done" }
    const status = { type: "system", subtype: "status", status: "compacting" }
    const compactBoundary = { type: "system", subtype: "compact_boundary" }

    const stamped = normalizeClaudeStreamMessage(systemInit)
    const unstamped = [
      ...normalizeClaudeStreamMessage(assistant),
      ...normalizeClaudeStreamMessage(toolResult),
      ...normalizeClaudeStreamMessage(result),
      ...normalizeClaudeStreamMessage(status),
      ...normalizeClaudeStreamMessage(compactBoundary),
    ]

    expect(stamped.map((entry) => entry.kind)).toEqual(["system_init"])
    expect(JSON.parse((stamped[0] as { debugRaw: string }).debugRaw)).toEqual(systemInit)

    expect(unstamped.map((entry) => entry.kind)).toEqual(["assistant_text", "tool_call", "tool_result", "result", "status", "compact_boundary"])
    for (const entry of unstamped) {
      expect(entry).not.toHaveProperty("debugRaw")
    }
    // A Bash result is not a structured kind: its tool_use_result duplicates
    // content and is dropped.
    expect(unstamped[2]).not.toHaveProperty("structuredResult")

    // A result whose call was recorded as structured keeps just that field.
    const [structured] = normalizeClaudeStreamMessage(
      { ...toolResult, tool_use_result: { approved: true } },
      { structuredToolIds: new Set(["tool-1"]) }
    )
    expect(structured).toMatchObject({ kind: "tool_result", structuredResult: { approved: true } })
    expect(structured).not.toHaveProperty("debugRaw")
  })
})

describe("attachment prompt helpers", () => {
  test("appends a structured attachment hint block for all attachment kinds", () => {
    const attachments: ChatAttachment[] = [
      {
        id: "image-1",
        kind: "image",
        displayName: "shot.png",
        absolutePath: "/tmp/project/.kanna/uploads/shot.png",
        relativePath: "./.kanna/uploads/shot.png",
        contentUrl: "/api/projects/project-1/uploads/shot.png/content",
        mimeType: "image/png",
        size: 512,
      },
      {
        id: "file-1",
        kind: "file",
        displayName: "spec.pdf",
        absolutePath: "/tmp/project/.kanna/uploads/spec.pdf",
        relativePath: "./.kanna/uploads/spec.pdf",
        contentUrl: "/api/projects/project-1/uploads/spec.pdf/content",
        mimeType: "application/pdf",
        size: 1234,
      },
    ]

    const prompt = buildPromptText("Review these", attachments)
    expect(prompt).toContain("<kanna-attachments>")
    expect(prompt).toContain('path="/tmp/project/.kanna/uploads/shot.png"')
    expect(prompt).toContain('project_path="./.kanna/uploads/spec.pdf"')
  })

  test("supports attachment-only prompts", () => {
    const attachments: ChatAttachment[] = [{
      id: "file-1",
      kind: "file",
      displayName: "todo.txt",
      absolutePath: "/tmp/project/.kanna/uploads/todo.txt",
      relativePath: "./.kanna/uploads/todo.txt",
      contentUrl: "/api/projects/project-1/uploads/todo.txt/content",
      mimeType: "text/plain",
      size: 32,
    }]

    expect(buildPromptText("", attachments)).toContain("Please inspect the attached files.")
  })

  test("escapes xml attribute values for attachment hint markup", () => {
    const hint = buildAttachmentHintText([{
      id: "file-1",
      kind: "file",
      displayName: "\"report\" <draft>.txt",
      absolutePath: "/tmp/project/.kanna/uploads/report.txt",
      relativePath: "./.kanna/uploads/report.txt",
      contentUrl: "/api/projects/project-1/uploads/report.txt/content",
      mimeType: "text/plain",
      size: 64,
    }])

    expect(hint).toContain("&quot;report&quot; &lt;draft&gt;.txt")
  })
})

describe("buildSteeredMessageContent", () => {
  test("prepends the steer block for plain messages", () => {
    const content = buildSteeredMessageContent("please also fix the tests")
    expect(content.startsWith("<system-message>")).toBe(true)
    expect(content.endsWith("please also fix the tests")).toBe(true)
  })

  test("appends the steer block for slash invocations so harness expansion still fires", () => {
    // claude gates slash dispatch on trim().startsWith("/") and pi on
    // startsWith("/") — a leading steer block would turn the command into
    // literal text.
    const content = buildSteeredMessageContent("/code-review src/server")
    expect(content.startsWith("/code-review src/server")).toBe(true)
    expect(content.endsWith("</system-message>")).toBe(true)
  })

  test("returns just the steer block for empty content", () => {
    expect(buildSteeredMessageContent("  ").startsWith("<system-message>")).toBe(true)
  })
})

describe("AgentCoordinator codex integration", () => {
  test("generates a chat title in the background on the first user message", async () => {
    let releaseTitle!: () => void
    const titleGate = new Promise<void>((resolve) => {
      releaseTitle = resolve
    })
    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
      generateTitle: async () => {
        await titleGate
        return {
          title: "Generated title",
          usedFallback: false,
          failureMessage: null,
        }
      },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first message",
      model: "gpt-5.4",
    })

    expect(store.chat.title).toBe("first message")
    releaseTitle()
    await waitFor(() => store.chat.title === "Generated title")
    expect(store.messages[0]?.kind).toBe("user_prompt")
  })

  test("does not overwrite a manual rename when background title generation finishes later", async () => {
    let releaseTitle!: () => void
    const titleGate = new Promise<void>((resolve) => {
      releaseTitle = resolve
    })
    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
      generateTitle: async () => {
        await titleGate
        return {
          title: "Generated title",
          usedFallback: false,
          failureMessage: null,
        }
      },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first message",
      model: "gpt-5.4",
    })

    await store.renameChat("chat-1", "Manual title")
    releaseTitle()
    await waitFor(() => store.turnFinishedCount === 1)

    expect(store.chat.title).toBe("Manual title")
  })

  test("reports provider failure without a second rename after the optimistic title", async () => {
    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const backgroundErrors: string[] = []
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
      generateTitle: async () => ({
        title: "first message",
        usedFallback: true,
        failureMessage: "claude failed conversation title generation: Not authenticated",
      }),
    })
    coordinator.setBackgroundErrorReporter((message) => {
      backgroundErrors.push(message)
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first message",
      model: "gpt-5.4",
    })

    expect(store.chat.title).toBe("first message")
    await waitFor(() => store.turnFinishedCount === 1)
    expect(store.chat.title).toBe("first message")
    expect(backgroundErrors).toEqual([
      "[title-generation] chat chat-1 failed provider title generation: claude failed conversation title generation: Not authenticated",
    ])
  })

  test("binds codex provider and reuses the session token on later turns", async () => {
    const sessionCalls: Array<{ chatId: string; sessionToken: string | null }> = []
    // Model the real manager's warm-session early return: once a chat has a
    // live session, later startSession calls (including the coordinator's
    // health-check preflight) no-op instead of re-resuming.
    const openSessions = new Set<string>()
    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession(args: { chatId: string; sessionToken: string | null; pendingForkSessionToken?: string | null }) {
        if (openSessions.has(args.chatId) && !args.pendingForkSessionToken) return
        openSessions.add(args.chatId)
        sessionCalls.push({ chatId: args.chatId, sessionToken: args.sessionToken })
        return { sessionToken: "thread-1", resumeFellBack: false }
      },
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield { type: "session_token" as const, sessionToken: "thread-1" }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "first",
    })

    await waitFor(() => store.turnFinishedCount === 1)
    expect(store.chat.provider).toBe("codex")
    expect(store.chat.sessionToken).toBe("thread-1")
    expect(sessionCalls).toEqual([{ chatId: "chat-1", sessionToken: null }])

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      content: "second",
    })

    await waitFor(() => store.turnFinishedCount === 2)
    // The warm app-server session is reused across turns — no fresh resume on
    // the second turn — and the resumed token is retained.
    expect(sessionCalls).toEqual([{ chatId: "chat-1", sessionToken: null }])
    expect(store.chat.sessionToken).toBe("thread-1")
  })

  test("maps codex model options into session and turn settings", async () => {
    const sessionCalls: Array<{ chatId: string; sessionToken: string | null; serviceTier?: string }> = []
    const turnCalls: Array<{ effort?: string; serviceTier?: string }> = []

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession(args: { chatId: string; sessionToken: string | null; serviceTier?: string }) {
        sessionCalls.push({
          chatId: args.chatId,
          sessionToken: args.sessionToken,
          serviceTier: args.serviceTier,
        })
      },
      async startTurn(args: { effort?: string; serviceTier?: string }): Promise<HarnessTurn> {
        turnCalls.push({
          effort: args.effort,
          serviceTier: args.serviceTier,
        })

        async function* stream() {
          yield { type: "session_token" as const, sessionToken: "thread-1" }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "opt in",
      modelOptions: {
        codex: {
          reasoningEffort: "xhigh",
          fastMode: true,
        },
      },
    })

    await waitFor(() => store.turnFinishedCount === 1)

    expect(sessionCalls).toEqual([{ chatId: "chat-1", sessionToken: null, serviceTier: "fast" }])
    expect(turnCalls).toEqual([{ effort: "xhigh", serviceTier: "fast" }])
  })

  test("approving synthetic codex ExitPlanMode starts a hidden follow-up turn and can clear context", async () => {
    const sessionCalls: Array<{ chatId: string; sessionToken: string | null }> = []
    const startTurnCalls: Array<{ content: string; planMode: boolean }> = []
    let turnCount = 0

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession(args: { chatId: string; sessionToken: string | null }) {
        sessionCalls.push({ chatId: args.chatId, sessionToken: args.sessionToken })
      },
      async startTurn(args: {
        content: string
        planMode: boolean
        onToolRequest: (request: any) => Promise<unknown>
      }): Promise<HarnessTurn> {
        startTurnCalls.push({ content: args.content, planMode: args.planMode })
        turnCount += 1

        async function* firstStream() {
          yield { type: "session_token" as const, sessionToken: "thread-1" }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "tool_call",
              tool: {
                kind: "tool",
                toolKind: "exit_plan_mode",
                toolName: "ExitPlanMode",
                toolId: "exit-1",
                input: {
                  plan: "## Plan\n\n- [ ] Ship it",
                  summary: "Plan summary",
                },
              },
            }),
          }
          await args.onToolRequest({
            tool: {
              kind: "tool",
              toolKind: "exit_plan_mode",
              toolName: "ExitPlanMode",
              toolId: "exit-1",
              input: {
                plan: "## Plan\n\n- [ ] Ship it",
                summary: "Plan summary",
              },
            },
          })
        }

        async function* secondStream() {
          yield { type: "session_token" as const, sessionToken: "thread-2" }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "",
            }),
          }
        }

        return {
          provider: "codex",
          stream: turnCount === 1 ? firstStream() : secondStream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "plan this",
      planMode: true,
    })

    await waitFor(() => coordinator.getPendingTool("chat-1")?.toolKind === "exit_plan_mode")

    await coordinator.respondTool({
      type: "chat.respondTool",
      chatId: "chat-1",
      toolUseId: "exit-1",
      result: {
        confirmed: true,
        clearContext: true,
        message: "Use the fast path",
      },
    })

    await waitFor(() => store.turnFinishedCount === 1)

    expect(startTurnCalls).toEqual([
      { content: "plan this", planMode: true },
      { content: "Proceed with the approved plan. Additional guidance: Use the fast path", planMode: false },
    ])
    expect(sessionCalls).toEqual([
      { chatId: "chat-1", sessionToken: null },
      { chatId: "chat-1", sessionToken: null },
    ])
    expect(store.messages.filter((entry) => entry.kind === "user_prompt")).toHaveLength(1)
    expect(store.messages.some((entry) => entry.kind === "context_cleared")).toBe(true)
    expect(store.chat.sessionToken).toBe("thread-2")
  })

  test("cancelling a waiting ask-user-question records a discarded tool result", async () => {
    let releaseInterrupt!: () => void
    const interrupted = new Promise<void>((resolve) => {
      releaseInterrupt = resolve
    })

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(args: {
        onToolRequest: (request: any) => Promise<unknown>
      }): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          void args.onToolRequest({
            tool: {
              kind: "tool",
              toolKind: "ask_user_question",
              toolName: "AskUserQuestion",
              toolId: "question-1",
              input: {
                questions: [{ question: "Provider?" }],
              },
            },
          })
          await interrupted
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            releaseInterrupt()
          },
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "ask me something",
    })

    await waitFor(() => coordinator.getPendingTool("chat-1")?.toolKind === "ask_user_question")
    expect(coordinator.getPendingTool("chat-1")?.preview).toBe("Provider?")
    await coordinator.cancel("chat-1")

    const discardedResult = store.messages.find((entry) => entry.kind === "tool_result" && entry.toolId === "question-1")
    expect(discardedResult).toBeDefined()
    if (!discardedResult || discardedResult.kind !== "tool_result") {
      throw new Error("missing discarded ask-user-question result")
    }
    expect(discardedResult.content).toEqual({ discarded: true, answers: {} })
    expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(true)
  })

  test("UI unblocks immediately when result arrives even if stream stays open", async () => {
    let resolveStream!: () => void

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          // Produce the result event
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 120_000,
              result: "done",
            }),
          }
          // Stream stays open (simulates background tasks still running)
          await new Promise<void>((resolve) => {
            resolveStream = resolve
          })
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {
            resolveStream?.()
          },
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "run something with a background task",
    })

    // Wait for the result message to be persisted
    await waitFor(() => store.messages.some((entry) => entry.kind === "result"))

    // The active turn should be removed even though the stream is still open.
    // This is the key assertion: the UI should show idle (not "Running...")
    // so the user can send new messages without hitting stop.
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
    expect(store.turnFinishedCount).toBe(1)

    // The stream is still open, so it should be draining
    expect(coordinator.getDrainingChatIds().has("chat-1")).toBe(true)

    // Clean up the hanging stream
    resolveStream()

    // After the stream closes, draining should stop
    await waitFor(() => !coordinator.getDrainingChatIds().has("chat-1"))
  })

  test("stopDraining closes the stream and removes from draining set", async () => {
    let resolveStream!: () => void
    let streamClosed = false

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "done",
            }),
          }
          await new Promise<void>((resolve) => {
            resolveStream = resolve
          })
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {
            streamClosed = true
            resolveStream?.()
          },
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "work",
    })

    await waitFor(() => coordinator.getDrainingChatIds().has("chat-1"))

    await coordinator.stopDraining("chat-1")

    expect(coordinator.getDrainingChatIds().has("chat-1")).toBe(false)
    expect(streamClosed).toBe(true)
  })

  test("cancel immediately removes active turn so UI shows idle", async () => {
    let resolveInterrupt!: () => void
    const interruptCalled = new Promise<void>((resolve) => {
      resolveInterrupt = resolve
    })
    // interrupt() that hangs until we resolve it — simulating a slow SDK
    let interruptDone = false

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          // Stream that never ends (simulates the SDK hanging)
          await new Promise(() => {})
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            resolveInterrupt()
            // Hang to simulate a slow interrupt
            await new Promise<void>((resolve) => {
              setTimeout(() => {
                interruptDone = true
                resolve()
              }, 100)
            })
          },
          close: () => {},
        }
      },
    }

    const stateChanges: number[] = []
    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {
        stateChanges.push(Date.now())
      },
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "do something",
    })

    // Wait for the turn to be running
    await waitFor(() => coordinator.getActiveStatuses().get("chat-1") === "running")

    // Cancel — this should immediately remove from active turns
    const cancelPromise = coordinator.cancel("chat-1")

    // The turn should be removed from activeTurns immediately,
    // BEFORE interrupt() resolves
    await interruptCalled
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
    expect(interruptDone).toBe(false) // interrupt is still in progress

    await cancelPromise

    // Verify only one "interrupted" message was appended
    const interruptedMessages = store.messages.filter((entry) => entry.kind === "interrupted")
    expect(interruptedMessages).toHaveLength(1)
  })

  test("concurrent cancel calls only produce a single interrupted message", async () => {
    let resolveStream!: () => void

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          await new Promise<void>((resolve) => {
            resolveStream = resolve
          })
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            resolveStream()
          },
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "work",
    })

    await waitFor(() => coordinator.getActiveStatuses().get("chat-1") === "running")

    // Fire multiple cancel calls concurrently (simulating repeated stop button clicks)
    await Promise.all([
      coordinator.cancel("chat-1"),
      coordinator.cancel("chat-1"),
      coordinator.cancel("chat-1"),
    ])

    // Only one "interrupted" message should exist
    const interruptedMessages = store.messages.filter((entry) => entry.kind === "interrupted")
    expect(interruptedMessages).toHaveLength(1)
  })

  test("runTurn stops processing events after cancel", async () => {
    let resolveStream!: () => void

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          // Wait for cancel, then yield another event that should be ignored
          await new Promise<void>((resolve) => {
            resolveStream = resolve
          })
          // This event arrives after cancel — should not be processed
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "assistant_text",
              text: "this should be ignored after cancel",
            }),
          }
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            resolveStream()
          },
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "work",
    })

    await waitFor(() => coordinator.getActiveStatuses().get("chat-1") === "running")

    const messageCountBefore = store.messages.filter((entry) => entry.kind === "assistant_text").length
    await coordinator.cancel("chat-1")

    // Give the stream time to yield the extra event
    await new Promise((resolve) => setTimeout(resolve, 50))

    const postCancelTextMessages = store.messages.filter((entry) => entry.kind === "assistant_text")
    expect(postCancelTextMessages.length).toBe(messageCountBefore)
  })

  test("cancelling a waiting codex exit-plan prompt discards it without starting a follow-up turn", async () => {
    let releaseInterrupt!: () => void
    const interrupted = new Promise<void>((resolve) => {
      releaseInterrupt = resolve
    })
    const startTurnCalls: string[] = []

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(args: {
        content: string
        onToolRequest: (request: any) => Promise<unknown>
      }): Promise<HarnessTurn> {
        startTurnCalls.push(args.content)

        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "tool_call",
              tool: {
                kind: "tool",
                toolKind: "exit_plan_mode",
                toolName: "ExitPlanMode",
                toolId: "exit-1",
                input: {
                  plan: "## Plan",
                },
              },
            }),
          }
          await args.onToolRequest({
            tool: {
              kind: "tool",
              toolKind: "exit_plan_mode",
              toolName: "ExitPlanMode",
              toolId: "exit-1",
              input: {
                plan: "## Plan",
              },
            },
          })
          await interrupted
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            releaseInterrupt()
          },
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "plan this",
      planMode: true,
    })

    await waitFor(() => coordinator.getPendingTool("chat-1")?.toolKind === "exit_plan_mode")
    await coordinator.cancel("chat-1")

    const discardedResult = store.messages.find((entry) => entry.kind === "tool_result" && entry.toolId === "exit-1")
    expect(discardedResult).toBeDefined()
    if (!discardedResult || discardedResult.kind !== "tool_result") {
      throw new Error("missing discarded exit-plan result")
    }
    expect(discardedResult.content).toEqual({ discarded: true })
    expect(startTurnCalls).toEqual(["plan this"])
  })
})

describe("AgentCoordinator claude integration", () => {
  test("tracks analytics for sent and queued messages, and forks", async () => {
    const events = new AsyncEventQueue<any>()
    const analyticsEvents: string[] = []
    const store = createFakeStore()
    store.chat.provider = "claude"
    store.chat.sessionToken = "session-1"

    const coordinator = new AgentCoordinator({
      store: store as never,
      analytics: {
        track: (eventName: string) => {
          analyticsEvents.push(eventName)
        },
        trackLaunch: () => {},
      },
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async () => {
          events.push({
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "done",
            }),
          })
        },
      }),
    })

    // A new chat's own count is `ChatCommands.create`'s, which makes it.
    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first message",
    })
    await waitFor(() => store.turnFinishedCount === 1)

    await coordinator.enqueue({
      type: "message.enqueue",
      chatId: "chat-1",
      content: "queued message",
    })

    await coordinator.forkChat("chat-1")

    expect(analyticsEvents).toEqual([
      "message_sent",
      "message_sent",
      "chat_created",
    ])

    events.close()
  })

  test("reuses a persistent Claude session across turns", async () => {
    const events = new AsyncEventQueue<any>()
    const startSessionCalls: Array<{ model: string; planMode: boolean; sessionToken: string | null }> = []
    const prompts: string[] = []

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        startSessionCalls.push({
          model: args.model,
          planMode: args.planMode,
          sessionToken: args.sessionToken,
        })

        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (content: string) => {
            prompts.push(content)
            if (prompts.length === 1) {
              events.push({ type: "session_token" as const, sessionToken: "claude-session-1" })
              events.push({
                type: "transcript" as const,
                entry: timestamped({
                  kind: "system_init",
                  provider: "claude",
                  model: "claude-opus-4-1",
                  tools: [],
                  agents: [],
                  slashCommands: [],
                  mcpServers: [],
                }),
              })
            }
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "result",
                subtype: "success",
                isError: false,
                durationMs: 0,
                result: "done",
              }),
            })
          },
        }
      },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "start background task",
      model: "claude-opus-4-1",
    })
    await waitFor(() => store.turnFinishedCount === 1)

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "check task output",
      model: "claude-opus-4-1",
    })
    await waitFor(() => store.turnFinishedCount === 2)

    expect(startSessionCalls).toHaveLength(1)
    expect(startSessionCalls[0]?.planMode).toBe(false)
    expect(startSessionCalls[0]?.sessionToken).toBeNull()
    expect(prompts).toEqual(["start background task", "check task output"])
    expect(store.chat.sessionToken).toBe("claude-session-1")

    events.close()
  })

  test("a chat made a delegator restarts its Claude session, which resumes with the delegator instructions", async () => {
    const startSessionCalls: Array<{ delegator?: boolean; sessionToken: string | null }> = []
    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        startSessionCalls.push({ delegator: args.delegator, sessionToken: args.sessionToken })
        const events = new AsyncEventQueue<any>()
        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => events.close(),
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async () => {
            events.push({ type: "session_token" as const, sessionToken: "claude-session-1" })
            events.push({
              type: "transcript" as const,
              entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }),
            })
          },
        }
      },
    })
    const send = (content: string) => coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content, model: "claude-opus-4-1" })

    await send("one")
    await waitFor(() => store.turnFinishedCount === 1)
    await send("two")
    await waitFor(() => store.turnFinishedCount === 2)
    // The system prompt is fixed when the session starts, so the flag is part
    // of what a session is reused for.
    ;(store.chat as { delegator?: true }).delegator = true
    await send("three")
    await waitFor(() => store.turnFinishedCount === 3)
    delete (store.chat as { delegator?: true }).delegator
    await send("four")
    await waitFor(() => store.turnFinishedCount === 4)

    expect(startSessionCalls).toEqual([
      { delegator: false, sessionToken: null },
      { delegator: true, sessionToken: "claude-session-1" },
      { delegator: false, sessionToken: "claude-session-1" },
    ])
    coordinator.dispose()
  })

  test("a restarted Claude session's turn survives the old stream ending after it starts", async () => {
    const queues: AsyncEventQueue<any>[] = []
    const promptIds: string[][] = []
    const store = createFakeStore()
    let turnStartedCount = 0
    store.recordTurnStarted = async () => { turnStartedCount += 1 }
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => {
        const events = new AsyncEventQueue<any>()
        const index = queues.push(events) - 1
        promptIds.push([])
        return {
          provider: "claude",
          echoesPromptIds: true,
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          // The CLI takes a while to exit, so the stream ends later (below).
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (_content: string, promptId?: string) => {
            promptIds[index]!.push(promptId!)
          },
        }
      },
    })
    const send = (content: string) => coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content, model: "claude-opus-4-1" })
    const result = () => timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" })

    await send("one")
    queues[0]!.push({ type: "transcript" as const, entry: result(), promptIds: [promptIds[0]![0]] })
    await waitFor(() => store.turnFinishedCount === 1)

    // Becoming a delegator restarts the session.
    ;(store.chat as { delegator?: true }).delegator = true
    await send("two")
    expect(queues).toHaveLength(2)
    expect(coordinator.isBusy("chat-1")).toBe(true)

    // The old CLI exits now, after the new turn started.
    queues[0]!.close()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(coordinator.isBusy("chat-1")).toBe(true)

    queues[1]!.push({ type: "transcript" as const, entry: timestamped({ kind: "assistant_text", text: "answer" }) })
    queues[1]!.push({ type: "transcript" as const, entry: result(), promptIds: [promptIds[1]![0]] })
    await waitFor(() => store.turnFinishedCount === 2)
    expect(coordinator.isBusy("chat-1")).toBe(false)
    // No second turn was opened for the reply.
    expect(turnStartedCount).toBe(2)

    queues[1]!.close()
    coordinator.dispose()
  })

  test("a Claude turn the CLI started on its own does not end the user's turn", async () => {
    const events = new AsyncEventQueue<any>()
    const promptIds: string[] = []
    const result = (text: string) => timestamped({
      kind: "result",
      subtype: "success",
      isError: false,
      durationMs: 0,
      result: text,
    })

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        echoesPromptIds: true,
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async (_content: string, promptId?: string) => {
          promptIds.push(promptId!)
          // A resumed session first runs the notification about background
          // commands the previous process left behind. Its result echoes no id.
          events.push({ type: "transcript" as const, entry: result("") })
        },
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "widen the page",
      model: "claude-opus-4-1",
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(store.turnFinishedCount).toBe(0)

    events.push({ type: "transcript" as const, entry: result("done"), promptIds: [promptIds[0]!] })
    await waitFor(() => store.turnFinishedCount === 1)

    events.close()
  })

  test("auto plan controls the EnterPlanMode tool and restarts the session when it changes", async () => {
    const queues: AsyncEventQueue<any>[] = []
    const startSessionCalls: Array<{ planMode: boolean; autoPlan: boolean }> = []
    const permissionModeCalls: boolean[] = []

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        startSessionCalls.push({ planMode: args.planMode, autoPlan: args.autoPlan })
        // Each session gets its own stream so the restarted session doesn't
        // compete with the closed one for events.
        const events = new AsyncEventQueue<any>()
        queues.push(events)
        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => events.close(),
          setModel: async () => {},
          setPermissionMode: async (planMode: boolean) => {
            permissionModeCalls.push(planMode)
          },
          sendPrompt: async () => {
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "result",
                subtype: "success",
                isError: false,
                durationMs: 0,
                result: "done",
              }),
            })
          },
        }
      },
    })

    const send = async (options: { planMode?: boolean; autoPlan?: boolean }) => {
      await coordinator.send({
        type: "chat.send",
        chatId: "chat-1",
        provider: "claude",
        content: "go",
        model: "claude-opus-4-1",
        ...options,
      })
    }

    await send({})
    await waitFor(() => store.turnFinishedCount === 1)

    // Plan mode is applied to the live session — no restart.
    await send({ planMode: true })
    await waitFor(() => store.turnFinishedCount === 2)

    // Auto plan changes the tool allowlist, which forces a fresh session.
    await send({ autoPlan: true })
    await waitFor(() => store.turnFinishedCount === 3)

    expect(startSessionCalls).toEqual([
      { planMode: false, autoPlan: false },
      { planMode: false, autoPlan: true },
    ])
    expect(permissionModeCalls).toEqual([true])
    expect(store.chat.autoPlan).toBe(true)

    queues.forEach((queue) => queue.close())
  })

  test("a turn that names no Claude options keeps the live session's effort and fast mode", async () => {
    const queues: AsyncEventQueue<any>[] = []
    const startSessionCalls: Array<{ model: string; effort?: string; serviceTier?: string }> = []
    const fastModeCalls: boolean[] = []

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        startSessionCalls.push({ model: args.model, effort: args.effort, serviceTier: args.serviceTier })
        const events = new AsyncEventQueue<any>()
        queues.push(events)
        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => events.close(),
          setModel: async () => {},
          setPermissionMode: async () => {},
          setFastMode: async (fastMode: boolean) => {
            fastModeCalls.push(fastMode)
          },
          sendPrompt: async () => {
            events.push({
              type: "transcript" as const,
              entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }),
            })
          },
        }
      },
    })

    // The user's turn, at medium in fast mode.
    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "go",
      model: "opus",
      modelOptions: { claude: { reasoningEffort: "medium", fastMode: true } },
    })
    await waitFor(() => store.turnFinishedCount === 1)

    // A report names only the model: no restart, no fast-mode flip.
    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "report", model: "opus" })
    await waitFor(() => store.turnFinishedCount === 2)

    // An effort the caller names still wins.
    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "go", model: "opus", effort: "low" })
    await waitFor(() => store.turnFinishedCount === 3)

    expect(startSessionCalls).toEqual([
      { model: "opus[1m]", effort: "medium", serviceTier: "fast" },
      { model: "opus[1m]", effort: "low", serviceTier: "fast" },
    ])
    expect(fastModeCalls).toEqual([])

    queues.forEach((queue) => queue.close())
  })

  test("claudeToolset only offers EnterPlanMode in auto plan", () => {
    expect(claudeToolset(false)).not.toContain("EnterPlanMode")
    // ExitPlanMode stays available so a mid-session switch into plan mode
    // isn't a one-way door.
    expect(claudeToolset(false)).toContain("ExitPlanMode")
    expect(claudeToolset(true)).toContain("EnterPlanMode")
  })

  test("claudeToolset keeps ToolSearch so MCP tools stay deferred", () => {
    expect(claudeToolset(false)).toContain("ToolSearch")
    expect(claudeToolset(true)).toContain("ToolSearch")
  })

  test("passes Claude fast mode as a service tier and toggles it mid-session", async () => {
    const events = new AsyncEventQueue<any>()
    const startSessionCalls: Array<{ serviceTier?: string }> = []
    const fastModeCalls: boolean[] = []

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        startSessionCalls.push({ serviceTier: args.serviceTier })

        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          setFastMode: async (fastMode: boolean) => {
            fastModeCalls.push(fastMode)
          },
          sendPrompt: async () => {
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "result",
                subtype: "success",
                isError: false,
                durationMs: 0,
                result: "done",
              }),
            })
          },
        }
      },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "go fast",
      model: "claude-opus-4-8",
      modelOptions: { claude: { fastMode: true } },
    })
    await waitFor(() => store.turnFinishedCount === 1)

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "back to standard",
      model: "claude-opus-4-8",
      modelOptions: { claude: { fastMode: false } },
    })
    await waitFor(() => store.turnFinishedCount === 2)

    expect(startSessionCalls).toEqual([{ serviceTier: "fast" }])
    expect(fastModeCalls).toEqual([false])

    events.close()
  })

  test("Claude final results clear running state without using draining mode", async () => {
    const events = new AsyncEventQueue<any>()

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async () => {
          events.push({
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "claude",
              model: "claude-opus-4-1",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          })
          events.push({
            type: "transcript" as const,
            entry: timestamped({
              kind: "result",
              subtype: "success",
              isError: false,
              durationMs: 0,
              result: "done",
            }),
          })
        },
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "run something",
      model: "claude-opus-4-1",
    })

    await waitFor(() => store.turnFinishedCount === 1)
    expect(coordinator.getActiveStatuses().has("chat-1")).toBe(false)
    expect(coordinator.getDrainingChatIds().has("chat-1")).toBe(false)

    events.close()
  })

  test("Claude steer interrupts the active run and immediately sends the steered message", async () => {
    const events = new AsyncEventQueue<any>()
    const prompts: string[] = []

    const store = createFakeStore()
    await store.enqueueMessage("chat-1", {
      id: "queued-1",
      content: "queued follow up",
      attachments: [],
      provider: "claude",
      model: "claude-opus-4-1",
      planMode: false,
    })

    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async (content: string) => {
          prompts.push(content)
        },
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first prompt",
      model: "claude-opus-4-1",
    })

    expect(prompts).toEqual(["first prompt"])
    await coordinator.steer({
      type: "message.steer",
      chatId: "chat-1",
      queuedMessageId: "queued-1",
    })

    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toEqual("first prompt")
    expect(prompts[1]).toContain("queued follow up")
    expect(prompts[1]).toContain("<system-message>")
    expect(prompts[1]).toContain("</system-message>")
    // The steer block is wire-only: the transcript keeps the user's typed
    // text verbatim, with the steered flag recording the steer.
    const steeredEntry = store.messages.find(
      (entry) => entry.kind === "user_prompt" && entry.steered
    ) as Extract<TranscriptEntry, { kind: "user_prompt" }> | undefined
    expect(steeredEntry?.content).toBe("queued follow up")
    expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(true)

    events.push({
      type: "transcript" as const,
      entry: timestamped({
        kind: "interrupted",
      }),
    })
    expect(coordinator.getActiveStatuses().get("chat-1")).toBe("running")

    events.close()
  })

  test("enqueue with steer goes through the same path as Send now on a queued message", async () => {
    const events = new AsyncEventQueue<any>()
    const prompts: string[] = []
    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async (content: string) => {
          prompts.push(content)
        },
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first prompt",
      model: "claude-opus-4-1",
    })
    await coordinator.enqueue({
      type: "message.enqueue",
      chatId: "chat-1",
      content: "actually, do this instead",
      steer: true,
    })

    // Interrupted and re-prompted straight away, with the steer block —
    // exactly what steer() does, because it is steer().
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain("actually, do this instead")
    expect(prompts[1]).toContain("<system-message>")
    expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(true)
    expect(store.getQueuedMessages()).toEqual([])

    events.close()
  })

  test("enqueue with steer is not an error when the queue drained first", async () => {
    // The race the flag exists for: the turn ends while the message is being
    // queued, the drain starts it, and steer() finds nothing to steer. The
    // message is running — which is what was asked for — so that is success.
    const events = new AsyncEventQueue<any>()
    const prompts: string[] = []
    const store = createFakeStore()
    // Simulate the drain: the message is gone by the time steer() looks.
    const enqueueMessage = store.enqueueMessage.bind(store)
    store.enqueueMessage = async (chatId: string, message: any) => {
      const queued = await enqueueMessage(chatId, message)
      await store.removeQueuedMessage(chatId, queued.id)
      return queued
    }
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async (content: string) => {
          prompts.push(content)
        },
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first prompt",
      model: "claude-opus-4-1",
    })
    await expect(coordinator.enqueue({
      type: "message.enqueue",
      chatId: "chat-1",
      content: "late steer",
      steer: true,
    })).resolves.toEqual({ queuedMessageId: expect.any(String) })

    // Nothing was double-sent and the running turn was left alone.
    expect(prompts).toEqual(["first prompt"])
    expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(false)

    events.close()
  })

  test("escape mid-turn does not surface the SDK's interrupt error result", async () => {
    const events = new AsyncEventQueue<any>()
    const store = createFakeStore()

    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async () => {},
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "do something slow",
      model: "claude-opus-4-1",
    })

    await coordinator.cancel("chat-1")
    expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(true)

    // The SDK reports the interrupt as an error result with no text.
    events.push({
      type: "transcript" as const,
      entry: timestamped({
        kind: "result",
        subtype: "error",
        isError: true,
        durationMs: 0,
        result: "",
      }),
    })
    // A later, genuine error result (after the cancel settled) still surfaces.
    events.push({
      type: "transcript" as const,
      entry: timestamped({
        kind: "result",
        subtype: "error",
        isError: true,
        durationMs: 0,
        result: "real failure",
      }),
    })

    await waitFor(() =>
      store.messages.some((entry) => entry.kind === "result" && entry.result === "real failure")
    )
    const errorResults = store.messages.filter((entry) => entry.kind === "result" && entry.isError)
    expect(errorResults).toHaveLength(1)

    events.close()
  })

  test("force-sending a queued message does not surface the cancelled prompt's error result", async () => {
    const events = new AsyncEventQueue<any>()
    const store = createFakeStore()
    await store.enqueueMessage("chat-1", {
      id: "queued-1",
      content: "queued follow up",
      attachments: [],
      provider: "claude",
      model: "claude-opus-4-1",
      planMode: false,
    })

    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async () => {},
      }),
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "first prompt",
      model: "claude-opus-4-1",
    })

    // Force send: cancels the active prompt and immediately sends the queued
    // one, which clears suppressResume before the interrupt error lands.
    await coordinator.steer({
      type: "message.steer",
      chatId: "chat-1",
      queuedMessageId: "queued-1",
    })

    // SDK reports the interrupt of prompt 1 as an empty error result.
    events.push({
      type: "transcript" as const,
      entry: timestamped({
        kind: "result",
        subtype: "error",
        isError: true,
        durationMs: 0,
        result: "",
      }),
    })
    // The steered prompt (seq 2) then completes normally.
    events.push({
      type: "transcript" as const,
      entry: timestamped({
        kind: "result",
        subtype: "success",
        isError: false,
        durationMs: 0,
        result: "done",
      }),
    })

    await waitFor(() => store.turnFinishedCount === 1)
    expect(store.messages.some((entry) => entry.kind === "result" && entry.isError)).toBe(false)
    expect(store.messages.some((entry) => entry.kind === "result" && entry.result === "done")).toBe(true)

    events.close()
  })

  test("uses Claude forkSession when starting a forked chat, cut at the branch point", async () => {
    const startSessionCalls: Array<{ sessionToken: string | null; forkSession: boolean; resumeSessionAt?: string }> = []
    const events = new AsyncEventQueue<any>()
    const store = createFakeStore()
    store.chat.provider = "claude"
    store.chat.pendingForkSessionToken = "claude-parent-1"
    // The source's last message when the fork was made; it has run on since.
    store.chat.pendingForkAt = "uuid-at-fork"

    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        startSessionCalls.push({
          sessionToken: args.sessionToken,
          forkSession: args.forkSession,
          ...(args.resumeSessionAt ? { resumeSessionAt: args.resumeSessionAt } : {}),
        })

        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async () => {
            events.push({ type: "session_token" as const, sessionToken: "claude-fork-1" })
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "system_init",
                provider: "claude",
                model: "claude-opus-4-1",
                tools: [],
                agents: [],
                slashCommands: [],
                mcpServers: [],
              }),
            })
            events.push({
              type: "transcript" as const,
              entry: timestamped({
                kind: "result",
                subtype: "success",
                isError: false,
                durationMs: 0,
                result: "done",
              }),
            })
          },
        }
      },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "branch this",
      model: "claude-opus-4-1",
    })

    await waitFor(() => store.turnFinishedCount === 1)

    expect(startSessionCalls).toEqual([{
      sessionToken: "claude-parent-1",
      forkSession: true,
      resumeSessionAt: "uuid-at-fork",
    }])
    expect(store.chat.pendingForkSessionToken).toBeNull()
    expect(store.chat.pendingForkAt).toBeNull()
    events.close()
  })
})

describe("buildConcurrentAgentsNotice", () => {
  test("returns null when no other chats are running", () => {
    expect(buildConcurrentAgentsNotice([])).toBeNull()
  })

  test("lists each chat title with its transcript path inside one system-message block", () => {
    const notice = buildConcurrentAgentsNotice([
      { title: "Chat One", transcriptPath: "/tmp/transcripts/one.jsonl" },
      { title: "Chat Two", transcriptPath: "/tmp/transcripts/two.jsonl" },
    ])
    expect(notice?.startsWith("<system-message>")).toBe(true)
    expect(notice?.endsWith("</system-message>")).toBe(true)
    expect(notice).toContain("there are other agents working in the current directory")
    expect(notice).toContain("Chat One: /tmp/transcripts/one.jsonl")
    expect(notice).toContain("Chat Two: /tmp/transcripts/two.jsonl")
  })
})

describe("concurrent agents notice injection", () => {
  function createTwoChatCoordinator(store: ReturnType<typeof createFakeStore>) {
    const queues: AsyncEventQueue<any>[] = []
    const prompts: string[] = []
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => {
        const events = new AsyncEventQueue<any>()
        queues.push(events)
        return {
          provider: "claude" as const,
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (content: string) => {
            prompts.push(content)
          },
        }
      },
    })
    return { coordinator, prompts, close: () => queues.forEach((queue) => queue.close()) }
  }

  test("appends the notice to the wire prompt when another chat runs in the same directory", async () => {
    const store = createFakeStore({
      chats: [
        createFakeChat("chat-1", "project-1", "Fix login bug"),
        createFakeChat("chat-2", "project-1", "Chat Two"),
      ],
      projects: [{ id: "project-1", localPath: "/tmp/project" }],
    })
    const { coordinator, prompts, close } = createTwoChatCoordinator(store)

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "first prompt", model: "claude-opus-4-1" })
    await coordinator.send({ type: "chat.send", chatId: "chat-2", provider: "claude", content: "second prompt", model: "claude-opus-4-1" })

    expect(prompts).toHaveLength(2)
    // chat-1 started alone — nothing is appended.
    expect(prompts[0]).toBe("first prompt")
    // chat-2 started while chat-1 was running in the same directory.
    expect(prompts[1]?.startsWith("second prompt")).toBe(true)
    expect(prompts[1]).toContain("there are other agents working in the current directory")
    expect(prompts[1]).toContain("Fix login bug: /tmp/transcripts/chat-1.jsonl")
    expect(prompts[1]).not.toContain("Chat Two:")

    // The transcript keeps the user's typed text verbatim — wire-only injection.
    const userPrompts = store.messages.filter((entry) => entry.kind === "user_prompt")
    expect(userPrompts.map((entry) => (entry as { content: string }).content)).toEqual([
      "first prompt",
      "second prompt",
    ])

    close()
  })

  test("does not append the notice when the other running chat is in a different directory", async () => {
    const store = createFakeStore({
      chats: [
        createFakeChat("chat-1", "project-1", "Chat One"),
        createFakeChat("chat-2", "project-2", "Chat Two"),
      ],
      projects: [
        { id: "project-1", localPath: "/tmp/project-a" },
        { id: "project-2", localPath: "/tmp/project-b" },
      ],
    })
    const { coordinator, prompts, close } = createTwoChatCoordinator(store)

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "first prompt", model: "claude-opus-4-1" })
    await coordinator.send({ type: "chat.send", chatId: "chat-2", provider: "claude", content: "second prompt", model: "claude-opus-4-1" })

    expect(prompts).toEqual(["first prompt", "second prompt"])

    close()
  })
})

describe("skill mentions", () => {
  test("claude expands the leading skill itself; later ones get the failsafe", async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), "kanna-skill-mentions-"))
    for (const name of ["review", "simplify"]) {
      mkdirSync(path.join(projectDir, ".claude", "skills", name), { recursive: true })
      writeFileSync(path.join(projectDir, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`)
    }
    const store = createFakeStore({
      chats: [createFakeChat("chat-1", "project-1", "Chat One")],
      projects: [{ id: "project-1", localPath: projectDir }],
    })
    const queues: AsyncEventQueue<any>[] = []
    const prompts: string[] = []
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => {
        const events = new AsyncEventQueue<any>()
        queues.push(events)
        return {
          provider: "claude" as const,
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (content: string) => {
            prompts.push(content)
          },
        }
      },
    })

    const content = "/review this, then /simplify it and read /etc/hosts"
    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content, model: "claude-opus-4-1" })

    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.startsWith(content)).toBe(true)
    const simplifyPath = path.join(projectDir, ".claude", "skills", "simplify", "SKILL.md")
    expect(prompts[0]).toContain(
      `<system-message>the user would like to use the skill available at ${simplifyPath}</system-message>`
    )
    expect(prompts[0]).not.toContain("skills/review/SKILL.md")

    queues.forEach((queue) => queue.close())
    rmSync(projectDir, { recursive: true, force: true })
  })
})

describe("mid-conversation provider switch", () => {
  function createSwitchFixture() {
    const chat = createFakeChat("chat-1", "project-1", "Fix login bug")
    chat.provider = "claude"
    chat.sessionToken = "claude-session-1"
    chat.pendingForkSessionToken = "claude-fork-1"
    const store = createFakeStore({ chats: [chat] })
    store.messages.push(
      timestamped({ kind: "user_prompt", content: "fix the login bug" }),
      timestamped({ kind: "assistant_text", text: "Fixed it." }),
    )

    const sentContents: string[] = []
    const stoppedCodexSessions: string[] = []
    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {
        return { sessionToken: "codex-thread-1", resumeFellBack: false }
      },
      stopSession(chatId: string) {
        stoppedCodexSessions.push(chatId)
      },
      async startTurn(args: { content: string }): Promise<HarnessTurn> {
        sentContents.push(args.content)
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "" }),
          }
        }
        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {},
          close: () => {},
        }
      },
    }

    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    return { store, coordinator, sentContents, stoppedCodexSessions }
  }

  test("switching clears the session, marks a boundary, and prepends the handoff on the wire only", async () => {
    const { store, coordinator, sentContents, stoppedCodexSessions } = createSwitchFixture()

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "keep going with codex",
      model: "gpt-5.4",
    })

    // Fresh native session on the new harness; the old one is never resumed.
    expect(store.chat.provider).toBe("codex")
    expect(store.chat.sessionToken).toBeNull()
    expect(store.chat.pendingForkSessionToken).toBeNull()
    expect(stoppedCodexSessions).toEqual(["chat-1"])

    // Boundary entry precedes the new user prompt and records the switch.
    const boundaryIndex = store.messages.findIndex((entry) => entry.kind === "handoff_boundary")
    const promptIndex = store.messages.findIndex(
      (entry) => entry.kind === "user_prompt" && (entry as { content: string }).content === "keep going with codex"
    )
    expect(boundaryIndex).toBeGreaterThan(-1)
    expect(promptIndex).toBeGreaterThan(boundaryIndex)
    const boundary = store.messages[boundaryIndex] as Extract<TranscriptEntry, { kind: "handoff_boundary" }>
    expect(boundary.fromProvider).toBe("claude")
    expect(boundary.toProvider).toBe("codex")
    expect(boundary.stats?.includedEntries).toBe(2)

    // Wire content leads with the handoff transcript and ends with the
    // user's prompt; the persisted prompt entry stays verbatim.
    expect(sentContents).toHaveLength(1)
    expect(sentContents[0]).toContain("<handoff_transcript>")
    expect(sentContents[0]).toContain("fix the login bug")
    expect(sentContents[0]?.endsWith("keep going with codex")).toBe(true)
    expect((store.messages[promptIndex] as { content: string }).content).toBe("keep going with codex")
  })

  test("sending with the chat's current provider does not hand off", async () => {
    const { store, coordinator, sentContents } = createSwitchFixture()

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "keep going with codex",
      model: "gpt-5.4",
    })
    await waitFor(() => store.turnFinishedCount === 1)

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "same harness again",
      model: "gpt-5.4",
    })

    const boundaries = store.messages.filter((entry) => entry.kind === "handoff_boundary")
    expect(boundaries).toHaveLength(1)
    expect(sentContents[1]).toBe("same harness again")
  })
})

describe("session restore on lost native session", () => {
  function createClaudeRestoreFixture(artifactStatus: SessionArtifactStatus) {
    const chat = createFakeChat("chat-1", "project-1", "Old conversation")
    chat.provider = "claude"
    chat.sessionToken = "claude-session-old"
    const store = createFakeStore({ chats: [chat] })
    store.messages.push(
      timestamped({ kind: "user_prompt", content: "earlier question" }),
      timestamped({ kind: "assistant_text", text: "earlier answer" }),
    )

    const events = new AsyncEventQueue<any>()
    const prompts: string[] = []
    const startSessionCalls: Array<{ sessionToken: string | null; forkSession: boolean }> = []
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      checkSessionArtifact: () => artifactStatus,
      startClaudeSession: async (args) => {
        startSessionCalls.push({ sessionToken: args.sessionToken, forkSession: args.forkSession })
        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (content: string) => {
            prompts.push(content)
            events.push({ type: "session_token" as const, sessionToken: "claude-session-new" })
            events.push({
              type: "transcript" as const,
              entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }),
            })
          },
        }
      },
    })

    return { store, coordinator, events, prompts, startSessionCalls }
  }

  test("rebuilds context and marks a boundary when the Claude session file is gone", async () => {
    const { store, coordinator, events, prompts, startSessionCalls } = createClaudeRestoreFixture("missing")

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "continue please",
      model: "claude-opus-4-1",
    })
    await waitFor(() => store.turnFinishedCount === 1)

    // Boundary precedes the new user prompt and records the provider + stats.
    const boundaryIndex = store.messages.findIndex((entry) => entry.kind === "session_restored")
    const promptIndex = store.messages.findIndex(
      (entry) => entry.kind === "user_prompt" && (entry as { content: string }).content === "continue please"
    )
    expect(boundaryIndex).toBeGreaterThan(-1)
    expect(promptIndex).toBeGreaterThan(boundaryIndex)
    const boundary = store.messages[boundaryIndex] as Extract<TranscriptEntry, { kind: "session_restored" }>
    expect(boundary.provider).toBe("claude")
    expect(boundary.stats?.includedEntries).toBe(2)

    // Stale token cleared; a fresh session is started (no resume, no fork).
    expect(startSessionCalls).toEqual([{ sessionToken: null, forkSession: false }])

    // Wire leads with the rebuilt transcript + restore preamble and ends with
    // the user's verbatim prompt.
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain("<handoff_transcript>")
    expect(prompts[0]).toContain("restored from Kanna's saved transcript")
    expect(prompts[0]).toContain("earlier question")
    expect(prompts[0]?.endsWith("continue please")).toBe(true)
    expect((store.messages[promptIndex] as { content: string }).content).toBe("continue please")

    events.close()
  })

  test("does not restore when the session artifact status is unknown", async () => {
    const { store, coordinator, events, prompts, startSessionCalls } = createClaudeRestoreFixture("unknown")

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "claude",
      content: "continue please",
      model: "claude-opus-4-1",
    })
    await waitFor(() => store.turnFinishedCount === 1)

    expect(store.messages.some((entry) => entry.kind === "session_restored")).toBe(false)
    // Normal resume with the existing token; prompt is not wrapped in a transcript.
    expect(startSessionCalls).toEqual([{ sessionToken: "claude-session-old", forkSession: false }])
    expect(prompts[0]).toBe("continue please")

    events.close()
  })

  test("marks a boundary once when codex resume falls back to a fresh thread", async () => {
    const chat = createFakeChat("chat-1", "project-1", "Old codex conversation")
    chat.provider = "codex"
    chat.sessionToken = "codex-thread-old"
    const store = createFakeStore({ chats: [chat] })
    store.messages.push(
      timestamped({ kind: "user_prompt", content: "earlier question" }),
      timestamped({ kind: "assistant_text", text: "earlier answer" }),
    )

    const sentContents: string[] = []
    let resumeFellBack = true
    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {
        return { sessionToken: "codex-thread-new", resumeFellBack }
      },
      stopSession() {},
      async startTurn(args: { content: string }): Promise<HarnessTurn> {
        sentContents.push(args.content)
        async function* stream() {
          yield { type: "session_token" as const, sessionToken: "codex-thread-new" }
          yield {
            type: "transcript" as const,
            entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "" }),
          }
        }
        return { provider: "codex", stream: stream(), interrupt: async () => {}, close: () => {} }
      },
    }

    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "continue please",
      model: "gpt-5.4",
    })
    await waitFor(() => store.turnFinishedCount === 1)

    const boundaryIndex = store.messages.findIndex((entry) => entry.kind === "session_restored")
    const promptIndex = store.messages.findIndex(
      (entry) => entry.kind === "user_prompt" && (entry as { content: string }).content === "continue please"
    )
    expect(boundaryIndex).toBeGreaterThan(-1)
    expect(promptIndex).toBeGreaterThan(boundaryIndex)
    expect((store.messages[boundaryIndex] as Extract<TranscriptEntry, { kind: "session_restored" }>).provider).toBe("codex")
    expect(sentContents[0]).toContain("<handoff_transcript>")
    expect(sentContents[0]?.endsWith("continue please")).toBe(true)

    // Live session on the follow-up turn: resume succeeds, so no second boundary.
    resumeFellBack = false
    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "and again",
      model: "gpt-5.4",
    })
    await waitFor(() => store.turnFinishedCount === 2)

    expect(store.messages.filter((entry) => entry.kind === "session_restored")).toHaveLength(1)
    expect(sentContents[1]).toBe("and again")
  })

  test("the codex lost-session preflight starts the session with the turn's Kanna tools", async () => {
    const chat = createFakeChat("chat-1", "project-1", "Old codex conversation")
    chat.provider = "codex"
    chat.sessionToken = "codex-thread-old"
    const store = createFakeStore({ chats: [chat] })
    store.messages.push(timestamped({ kind: "user_prompt", content: "earlier question" }))

    const startSessionCalls: Array<{ customTools?: unknown; env?: Record<string, string> }> = []
    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession(args: { customTools?: unknown; env?: Record<string, string> }) {
        startSessionCalls.push(args)
        return { sessionToken: "codex-thread-old", resumeFellBack: false }
      },
      stopSession() {},
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "" }),
          }
        }
        return { provider: "codex", stream: stream(), interrupt: async () => {}, close: () => {} }
      },
    }

    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
      toolGateway: { register: () => ({ KANNA_TOOLS_AUTH: "chat-1-auth" }), revoke() {}, close() {} },
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "continue please",
      model: "gpt-5.4",
    })
    await waitFor(() => store.turnFinishedCount === 1)

    // The first call starts the process the turn then reuses, so it must
    // carry the tools: a later call with them finds a live session and
    // returns early, and Codex never sees them.
    expect(startSessionCalls.length).toBeGreaterThan(0)
    for (const call of startSessionCalls) {
      expect(call.env).toEqual({ KANNA_TOOLS_AUTH: "chat-1-auth" })
      expect(call.customTools).toBeDefined()
    }
  })
})

describe("AgentCoordinator restart resume", () => {
  test("shutdown cancels running turns and marks their chats for resume", async () => {
    const events = new AsyncEventQueue<any>()
    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        return {
          provider: "codex",
          stream: events,
          interrupt: async () => {},
          close: () => events.close(),
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "long running task",
    })
    await waitFor(() => coordinator.activeTurns.has("chat-1"))

    await coordinator.interruptForShutdown()

    expect(store.chat.resumePending).toBe(true)
    expect(coordinator.activeTurns.size).toBe(0)
    // The turn is still cancelled like any other, so a chat that never gets
    // resumed reads exactly as it does today.
    expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(true)
  })

  test("shutdown does not mark a chat that is waiting on the user", async () => {
    let releaseInterrupt!: () => void
    const interrupted = new Promise<void>((resolve) => {
      releaseInterrupt = resolve
    })

    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(args: { onToolRequest: (request: any) => Promise<unknown> }): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "codex",
              model: "gpt-5.4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          void args.onToolRequest({
            tool: {
              kind: "tool",
              toolKind: "ask_user_question",
              toolName: "AskUserQuestion",
              toolId: "question-1",
              input: { questions: [{ question: "Provider?" }] },
            },
          })
          await interrupted
        }

        return {
          provider: "codex",
          stream: stream(),
          interrupt: async () => {
            releaseInterrupt()
          },
          close: () => {},
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "ask me something",
    })
    await waitFor(() => coordinator.getPendingTool("chat-1")?.toolKind === "ask_user_question")

    await coordinator.interruptForShutdown()

    // A resume would tell the model to carry on past a question nobody
    // answered, so the chat is cancelled like today and left unmarked.
    expect(store.chat.resumePending).toBeUndefined()
    expect(coordinator.activeTurns.size).toBe(0)
    expect(store.messages.some((entry) => entry.kind === "tool_result" && entry.toolId === "question-1")).toBe(true)
    expect(store.messages.some((entry) => entry.kind === "interrupted")).toBe(true)
  })

  test("a user-initiated cancel leaves no resume marker", async () => {
    const events = new AsyncEventQueue<any>()
    const fakeCodexManager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        return {
          provider: "codex",
          stream: events,
          interrupt: async () => {},
          close: () => events.close(),
        }
      },
    }

    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: fakeCodexManager as never,
    })

    await coordinator.send({
      type: "chat.send",
      chatId: "chat-1",
      provider: "codex",
      content: "long running task",
    })
    await waitFor(() => coordinator.activeTurns.has("chat-1"))

    await coordinator.cancel("chat-1")

    expect(store.chat.resumePending).toBeUndefined()
  })

  test("resuming an interrupted turn sends a wire-only continuation, not a user prompt", async () => {
    const events = new AsyncEventQueue<any>()
    const prompts: string[] = []
    const store = createFakeStore()
    store.chat.provider = "claude"
    store.chat.sessionToken = "session-1"
    store.chat.resumePending = true
    store.chat.lastModel = "opus"

    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      checkSessionArtifact: () => "present" as SessionArtifactStatus,
      startClaudeSession: async () => ({
        provider: "claude",
        stream: events,
        getAccountInfo: async () => null,
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        sendPrompt: async (content: string) => {
          prompts.push(content)
        },
      }),
    })

    expect(await coordinator.resumeInterruptedTurn("chat-1")).toBe(true)

    expect(prompts).toEqual([RESUME_AFTER_RESTART_MESSAGE])
    // Nobody typed anything, so nothing lands in the transcript as if they had.
    expect(store.messages.some((entry) => entry.kind === "user_prompt")).toBe(false)
    expect(coordinator.activeTurns.has("chat-1")).toBe(true)
  })

  test("does not resume a chat with no session to resume into", async () => {
    const store = createFakeStore()
    store.chat.provider = "claude"
    store.chat.resumePending = true

    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async () => {
        throw new Error("Should not start a session")
      },
    })

    expect(await coordinator.resumeInterruptedTurn("chat-1")).toBe(false)
    expect(store.messages).toEqual([])
  })
})

describe("AgentCoordinator out-of-memory resume", () => {
  /** A Linux watch over a fake cgroup `oom_kill` counter, at a fake time. */
  function fakeOomWatch() {
    let kills = 0
    let now = Date.UTC(2026, 11, 19, 14, 0, 0)
    const watch = new OutOfMemoryWatch({
      platform: "linux",
      counter: { source: "cgroup", read: () => kills },
      now: () => now,
    })
    return {
      watch,
      /** The kernel OOM-kills something in Kanna's cgroup. */
      kill: () => { kills += 1 },
      advance: (ms: number) => { now += ms },
      now: () => now,
    }
  }

  const SIGKILLED = "Codex app-server was killed by SIGKILL"

  /** Codex turns whose streams the test ends: each `die()` ends the oldest open one as killed. */
  function fakeCodex() {
    const contents: string[] = []
    const streams: AsyncEventQueue<any>[] = []
    const manager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(args: { content: string }): Promise<HarnessTurn> {
        contents.push(args.content)
        const stream = new AsyncEventQueue<any>()
        streams.push(stream)
        return { provider: "codex", stream, interrupt: async () => {}, close: () => stream.close() }
      },
    }
    return {
      manager,
      contents,
      die(message = SIGKILLED) {
        const stream = streams.shift()!
        stream.push({
          type: "transcript",
          entry: timestamped({ kind: "result", subtype: "error", isError: true, durationMs: 0, result: message }),
        })
        stream.close()
      },
    }
  }

  function storeRecordingFailures() {
    const store = createFakeStore()
    const failures: string[] = []
    Object.assign(store, { recordTurnFailed: async (_chatId: string, error: string) => { failures.push(error) } })
    return { store, failures }
  }

  const errorResults = (messages: TranscriptEntry[]) => messages
    .filter((entry): entry is Extract<TranscriptEntry, { kind: "result" }> => entry.kind === "result" && entry.isError)
    .map((entry) => entry.result)

  test("a turn whose process was OOM-killed is resumed once, told why, with a note in the transcript", async () => {
    const oom = fakeOomWatch()
    const codex = fakeCodex()
    const { store } = storeRecordingFailures()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: codex.manager as never,
      outOfMemory: oom.watch,
    })

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "run the ingest" })
    await waitFor(() => coordinator.activeTurns.has("chat-1"))

    oom.kill()
    codex.die()
    await waitFor(() => codex.contents.length === 2)

    const kill: OomKill = { at: oom.now(), process: "the Codex process (`codex app-server`)", cause: "turn" }
    expect(codex.contents[1]).toContain(outOfMemoryResumeMessage(kill))
    expect(store.chat.lastOomAt).toBe(kill.at)
    // The raw "killed by SIGKILL" becomes a note that says what happened.
    expect(errorResults(store.messages)).toEqual([
      "The machine ran out of memory at about 2026-12-19T14:00:00Z, and the out-of-memory killer killed the Codex process (`codex app-server`). Kanna resumed the turn and told the agent to cut its memory use rather than relaunch the same workload.",
    ])
    // Wire-only: the only prompt in the transcript is the one the user typed.
    expect(store.messages.filter((entry) => entry.kind === "user_prompt")).toHaveLength(1)
    await waitFor(() => coordinator.activeTurns.has("chat-1"))
  })

  test("a second OOM kill soon after fails the turn instead of resuming it again", async () => {
    const oom = fakeOomWatch()
    const codex = fakeCodex()
    const { store, failures } = storeRecordingFailures()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: codex.manager as never,
      outOfMemory: oom.watch,
    })

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "run the ingest" })
    await waitFor(() => coordinator.activeTurns.has("chat-1"))
    oom.kill()
    codex.die()
    await waitFor(() => codex.contents.length === 2)
    await waitFor(() => coordinator.activeTurns.has("chat-1"))

    oom.advance(5 * 60_000)
    oom.kill()
    codex.die()
    await waitFor(() => !coordinator.activeTurns.has("chat-1") && failures.length === 2)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(codex.contents).toHaveLength(2)
    expect(failures[1]).toBe(
      "The machine ran out of memory twice within 30 minutes while this chat was working (about 2026-12-19T14:00:00Z and 2026-12-19T14:05:00Z). Kanna did not resume the turn again, so the same workload doesn't keep exhausting memory. Reduce what it runs at once before asking the agent to continue.",
    )
    expect(errorResults(store.messages)[1]).toBe(failures[1])
  })

  test("a SIGKILL with no OOM kill behind it fails the turn as before", async () => {
    const oom = fakeOomWatch()
    const codex = fakeCodex()
    const { store, failures } = storeRecordingFailures()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: codex.manager as never,
      outOfMemory: oom.watch,
    })

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "run it" })
    await waitFor(() => coordinator.activeTurns.has("chat-1"))
    codex.die()
    await waitFor(() => failures.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(failures).toEqual([SIGKILLED])
    expect(codex.contents).toHaveLength(1)
    expect(store.chat.lastOomAt).toBeUndefined()
  })

  test("a Claude CLI the OOM killer took down is resumed in a new session", async () => {
    const oom = fakeOomWatch()
    const { store } = storeRecordingFailures()
    store.chat.provider = "claude"
    const prompts: string[] = []
    let sessions = 0
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      outOfMemory: oom.watch,
      checkSessionArtifact: () => "present" as SessionArtifactStatus,
      startClaudeSession: async () => {
        sessions += 1
        const first = sessions === 1
        const stream = new AsyncEventQueue<any>()
        let failed = false
        return {
          provider: "claude",
          stream: {
            async *[Symbol.asyncIterator]() {
              for await (const event of stream) yield event
              if (failed) throw new Error("Claude Code process terminated by signal SIGKILL")
            },
          },
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => stream.close(),
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (content: string) => {
            prompts.push(content)
            if (first) {
              oom.kill()
              failed = true
              stream.close()
            }
          },
        }
      },
    })

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "run the ingest" })
    await waitFor(() => prompts.length === 2)

    expect(sessions).toBe(2)
    expect(prompts[1]).toContain("The machine ran out of memory at about 2026-12-19T14:00:00Z, and the out-of-memory killer killed the Claude Code process (`claude`) with SIGKILL")
    expect(store.chat.lastOomAt).toBe(oom.now())
  })

  test("a shutdown right after an OOM kill marks the turn's resume as out of memory", async () => {
    const oom = fakeOomWatch()
    const codex = fakeCodex()
    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      codexManager: codex.manager as never,
      outOfMemory: oom.watch,
    })

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "run the ingest" })
    await waitFor(() => coordinator.activeTurns.has("chat-1"))
    oom.kill()
    oom.advance(2_000)
    await coordinator.interruptForShutdown()

    expect(store.chat.resumePending).toBe(true)
    expect(store.chat.resumeOom).toEqual({ at: oom.now(), process: "Kanna's service", cause: "shutdown" })
  })

  function claudeResumeHarness() {
    const prompts: string[] = []
    const { store, failures } = storeRecordingFailures()
    store.chat.provider = "claude"
    store.chat.sessionToken = "session-1"
    store.chat.lastModel = "opus"
    let sessions = 0
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      outOfMemory: fakeOomWatch().watch,
      checkSessionArtifact: () => "present" as SessionArtifactStatus,
      startClaudeSession: async () => {
        sessions += 1
        const events = new AsyncEventQueue<any>()
        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => events.close(),
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (content: string) => { prompts.push(content) },
        }
      },
    })
    return { coordinator, store, failures, prompts, sessions: () => sessions }
  }

  test("the boot resume after an OOM shutdown tells the agent and notes it", async () => {
    const { coordinator, store, prompts } = claudeResumeHarness()
    const kill: OomKill = { at: Date.UTC(2026, 11, 19, 14, 0, 0), process: "Kanna's service", cause: "shutdown" }

    expect(await coordinator.resumeInterruptedTurn("chat-1", kill)).toBe(true)

    expect(prompts).toEqual([outOfMemoryResumeMessage(kill)])
    expect(prompts[0]).toContain("stopped Kanna's service")
    expect(store.chat.lastOomAt).toBe(kill.at)
    expect(errorResults(store.messages)[0]).toContain("Kanna's service was stopped by the out-of-memory killer and restarted")
  })

  test("the boot resume for the kill the turn was already resumed from goes ahead", async () => {
    const { coordinator, store, prompts } = claudeResumeHarness()
    const kill: OomKill = { at: Date.UTC(2026, 11, 19, 14, 0, 0), process: "Kanna's service", cause: "shutdown" }
    // The turn failed and was resumed in-process, then systemd stopped Kanna for the same kill.
    store.chat.lastOomAt = kill.at

    expect(await coordinator.resumeInterruptedTurn("chat-1", kill)).toBe(true)
    expect(prompts).toHaveLength(1)
  })

  test("the boot resume after a second OOM shutdown fails the turn instead", async () => {
    const { coordinator, store, failures, sessions } = claudeResumeHarness()
    const kill: OomKill = { at: Date.UTC(2026, 11, 19, 14, 10, 0), process: "Kanna's service", cause: "shutdown" }
    store.chat.lastOomAt = Date.UTC(2026, 11, 19, 14, 0, 0)

    expect(await coordinator.resumeInterruptedTurn("chat-1", kill)).toBe(false)

    expect(sessions()).toBe(0)
    expect(failures[0]).toContain("ran out of memory twice within 30 minutes")
    expect(errorResults(store.messages)).toEqual(failures)
  })
})

function createFakeChat(id: string, projectId: string, title = "New Chat") {
  return {
    id,
    projectId,
    title,
    provider: null as "claude" | "codex" | null,
    planMode: false,
    autoPlan: false,
    sessionToken: null as string | null,
    pendingForkSessionToken: null as string | null,
    pendingForkAt: null as string | null,
    resumePending: undefined as boolean | undefined,
    resumeOom: undefined as OomKill | undefined,
    lastOomAt: undefined as number | undefined,
    lastModel: undefined as string | undefined,
    deletedAt: undefined as number | undefined,
  }
}

function createFakeStore(options?: {
  chats?: ReturnType<typeof createFakeChat>[]
  projects?: { id: string; localPath: string }[]
}) {
  const chats = options?.chats ?? [createFakeChat("chat-1", "project-1")]
  const projects = options?.projects ?? [{ id: "project-1", localPath: "/tmp/project" }]
  const chatsById = new Map(chats.map((entry) => [entry.id, entry]))
  const projectsById = new Map(projects.map((entry) => [entry.id, entry]))
  const chat = chats[0]!
  function requireChat(chatId: string) {
    const found = chatsById.get(chatId)
    if (!found) throw new Error(`Chat not found: ${chatId}`)
    return found
  }
  return {
    chat,
    turnFinishedCount: 0,
    messages: [] as TranscriptEntry[],
    queuedMessages: [] as any[],
    requireChat,
    getChat(chatId: string) {
      return chatsById.get(chatId) ?? null
    },
    getProject(projectId: string) {
      return projectsById.get(projectId) ?? null
    },
    getTranscriptPath(chatId: string) {
      return `/tmp/transcripts/${chatId}.jsonl`
    },
    getMessages() {
      return this.messages
    },
    async setChatProvider(chatId: string, provider: "claude" | "codex") {
      requireChat(chatId).provider = provider
    },
    async setPlanMode(chatId: string, planMode: boolean) {
      requireChat(chatId).planMode = planMode
    },
    async setAutoPlan(chatId: string, autoPlan: boolean) {
      requireChat(chatId).autoPlan = autoPlan
    },
    async renameChat(chatId: string, title: string) {
      requireChat(chatId).title = title
    },
    async appendMessage(_chatId: string, entry: TranscriptEntry) {
      this.messages.push(entry)
    },
    async recordTurnStarted() {},
    async recordTurnFinished() {
      this.turnFinishedCount += 1
    },
    async recordTurnFailed() {
      throw new Error("Did not expect turn failure")
    },
    async recordTurnCancelled() {},
    async setTurnResumePending(chatId: string, pending: boolean, oom?: OomKill) {
      const target = requireChat(chatId)
      if (pending) {
        target.resumePending = true
      } else {
        delete target.resumePending
      }
      if (pending && oom) target.resumeOom = oom
      else delete target.resumeOom
    },
    async recordTurnOom(chatId: string, at: number) {
      requireChat(chatId).lastOomAt = at
    },
    async setSessionToken(chatId: string, sessionToken: string | null) {
      requireChat(chatId).sessionToken = sessionToken
    },
    async setPendingForkSessionToken(chatId: string, pendingForkSessionToken: string | null, pendingForkAt: string | null = null) {
      requireChat(chatId).pendingForkSessionToken = pendingForkSessionToken
      requireChat(chatId).pendingForkAt = pendingForkSessionToken === null ? null : pendingForkAt
    },
    async createChat() {
      return chat
    },
    async forkChat() {
      return {
        ...chat,
        id: "chat-fork-1",
        title: "Fork: New Chat",
        sessionToken: null,
        pendingForkSessionToken: chat.sessionToken ?? chat.pendingForkSessionToken,
      }
    },
    async enqueueMessage(_chatId: string, message: any) {
      const queuedMessage = {
        id: message.id ?? crypto.randomUUID(),
        content: message.content,
        attachments: message.attachments ?? [],
        createdAt: message.createdAt ?? Date.now(),
        provider: message.provider,
        model: message.model,
        modelOptions: message.modelOptions,
        planMode: message.planMode,
      }
      this.queuedMessages.push(queuedMessage)
      return queuedMessage
    },
    getQueuedMessages() {
      return [...this.queuedMessages]
    },
    getQueuedMessage(_chatId: string, queuedMessageId: string) {
      return this.queuedMessages.find((entry) => entry.id === queuedMessageId) ?? null
    },
    async removeQueuedMessage(_chatId: string, queuedMessageId: string) {
      this.queuedMessages = this.queuedMessages.filter((entry) => entry.id !== queuedMessageId)
    },
  }
}

describe("shared display tool lifecycle", () => {
  for (const provider of ["claude", "codex", "cursor", "pi"] as const) {
    test(`${provider} displays visualizations and attachments through the shared host`, async () => {
      const events = new AsyncEventQueue<any>()
      let host: import("./kanna-tools").KannaToolHost | undefined
      const capture = (args: { customTools?: import("./kanna-tools").KannaToolHost }) => { host = args.customTools }
      const manager = {
        getSessionPids: () => new Map<string, number>(),
        async startSession(args: { customTools?: import("./kanna-tools").KannaToolHost }) { capture(args) },
        async startTurn(args: { customTools?: import("./kanna-tools").KannaToolHost }): Promise<HarnessTurn> {
          if (args.customTools) capture(args)
          return { provider, stream: events, interrupt: async () => { events.close() }, close: () => { events.close() } }
        },
      }
      const dataDir = mkdtempSync(path.join(tmpdir(), "kanna-viz-host-"))
      const store = Object.assign(createFakeStore(), { dataDir })
      const coordinator = new AgentCoordinator({
        store: store as never,
        onStateChange: () => {},
        codexManager: manager as never,
        cursorManager: manager as never,
        piManager: manager as never,
        resolvePiConnection: async () => ({ provider: "openai", baseUrl: "https://example.invalid", apiKey: "test" }),
        generateTitle: async () => ({ title: "Tool test", usedFallback: false, failureMessage: null }),
        startClaudeSession: async (args) => {
          capture(args)
          return {
            provider: "claude", stream: events,
            interrupt: async () => { events.close() }, close: () => { events.close() },
            sendPrompt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {},
          }
        },
      })
      await coordinator.send({ type: "chat.send", chatId: "chat-1", provider, content: "Test tools", model: "test-model" })
      expect(host).toBeDefined()
      try {
        const visualization = await host!.execute("show_visualization", {
          title: "Sales", html: "<p>January sales: 10</p>",
        })
        expect(visualization).toMatchObject({ structuredContent: { displayed: true } })
        const attachments = await host!.execute("send_attachments", {
          attachments: [{ url: "https://example.com/report.pdf" }],
        })
        expect(attachments).toMatchObject({ structuredContent: { displayed: true } })
        expect(coordinator.getPendingTool("chat-1")).toBeNull()
        expect(store.messages.filter(entry => entry.kind === "tool_call")).toHaveLength(2)
        expect(store.messages.filter(entry => entry.kind === "tool_result")).toHaveLength(2)
      } finally {
        await coordinator.cancel("chat-1")
        events.close()
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  }
})

describe("subagent activity", () => {
  function coordinator() {
    const store = createFakeStore()
    return new AgentCoordinator({ store: store as never, onStateChange: () => {} })
  }

  test("tracks an agent from start to stop", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "a1", type: "subagent", label: "code-reviewer" }, 1000)

    expect(agent.getSubagents("chat-1")).toEqual([
      { id: "a1", type: "subagent", label: "code-reviewer", status: "running", startedAt: 1000 },
    ])
    expect(agent.getSubagents("chat-1").some((a) => a.status === "running")).toBe(true)

    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "a1", failed: false }, 4000)
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ status: "completed", endedAt: 4000 })
    expect(agent.getSubagents("chat-1").some((a) => a.status === "running")).toBe(false)
  })

  test("the Stop sweep closes an agent whose stop hook never landed", () => {
    // The whole feature rests on a count you can believe. A killed or crashed
    // agent never fires SubagentStop, and without the sweep it would pin the
    // chat in "waiting" forever — the stuck-spinner bug in a new costume.
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "gone", type: "subagent", label: "lost" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "live", type: "subagent", label: "still going" }, 1000)

    agent.applySubagentActivity(
      "chat-1",
      { kind: "inFlight", ids: [{ id: "live", type: "subagent", label: "still going" }] },
      5000
    )

    const byId = new Map(agent.getSubagents("chat-1").map((entry) => [entry.id, entry]))
    expect(byId.get("gone")).toMatchObject({ status: "completed", endedAt: 5000 })
    expect(byId.get("live")).toMatchObject({ status: "running" })
    expect(agent.getSubagents("chat-1").some((a) => a.status === "running")).toBe(true)
  })

  test("the sweep discovers background work that never fired a start hook", () => {
    // A backgrounded shell or a monitor is registered on the session without a
    // SubagentStart, so Stop is the first time we hear of it. The turn is not
    // done, and the count has to say so.
    const agent = coordinator()
    agent.applySubagentActivity(
      "chat-1",
      { kind: "inFlight", ids: [{ id: "sh1", type: "shell", label: "bun test" }] },
      2000
    )

    expect(agent.getSubagents("chat-1")).toEqual([
      { id: "sh1", type: "shell", label: "bun test", status: "running", startedAt: 2000 },
    ])
  })

  test("an empty sweep ends the turn", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "a1", type: "subagent", label: "x" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "inFlight", ids: [] }, 3000)

    expect(agent.getSubagents("chat-1").some((a) => a.status === "running")).toBe(false)
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ status: "completed", endedAt: 3000 })
  })

  test("a late stop does not reopen or re-stamp a closed agent", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "a1", type: "subagent", label: "x" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "inFlight", ids: [] }, 3000)
    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "a1", failed: true }, 9000)

    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ status: "completed", endedAt: 3000 })
  })

  test("chats without delegated work stay empty", () => {
    expect(coordinator().getSubagents("chat-1")).toEqual([])
  })

  test("a monitor shows the moment it starts, not at the next Stop", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", {
      kind: "started", id: "m1", type: "monitor", label: "Watch deploy", toolUseId: "toolu_m", description: "Watch deploy", stoppable: true,
    }, 1000)
    expect(agent.getSubagents("chat-1")).toEqual([{
      id: "m1", type: "monitor", label: "Watch deploy", status: "running", startedAt: 1000,
      toolUseId: "toolu_m", description: "Watch deploy", stoppable: true,
    }])

    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "m1", failed: false, stopped: true }, 5000)
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ status: "stopped", endedAt: 5000 })
  })

  test("a workflow's progress replaces its agents, and ties its agents' own tasks to it", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "w1", type: "workflow", label: "review", workflowName: "review" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "agent-a", type: "subagent", label: "general-purpose" }, 1100)
    agent.applySubagentActivity("chat-1", {
      kind: "progress",
      id: "w1",
      usage: { totalTokens: 500, toolUses: 2 },
      workflow: {
        phases: [{ index: 1, title: "Review" }],
        agents: [
          { index: 1, label: "a", state: "running", agentId: "agent-a", phaseIndex: 1 },
          { index: 2, label: "b", state: "queued", phaseIndex: 1 },
        ],
      },
    }, 2000)

    const byId = new Map(agent.getSubagents("chat-1").map((entry) => [entry.id, entry]))
    expect(byId.get("w1")?.workflow).toEqual({
      name: "review",
      phases: [{ index: 1, title: "Review" }],
      agents: [
        { index: 1, label: "a", state: "running", agentId: "agent-a", phaseIndex: 1 },
        { index: 2, label: "b", state: "queued", phaseIndex: 1 },
      ],
    })
    expect(byId.get("w1")?.usage).toEqual({ totalTokens: 500, toolUses: 2 })
    expect(byId.get("agent-a")?.workflowId).toBe("w1")

    // An agent starting after the run named it is tied at once.
    agent.applySubagentActivity("chat-1", {
      kind: "progress",
      id: "w1",
      workflow: { phases: [], agents: [{ index: 2, label: "b", state: "running", agentId: "agent-b" }] },
    }, 3000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "agent-b", type: "subagent", label: "x" }, 3100)
    expect(agent.getSubagents("chat-1").find((entry) => entry.id === "agent-b")?.workflowId).toBe("w1")
  })

  test("a workflow first heard of mid-run is picked up from its progress", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", {
      kind: "progress", id: "w1", workflow: { phases: [], agents: [{ index: 1, label: "a", state: "running" }] },
    }, 1000)
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ id: "w1", type: "workflow", status: "running", stoppable: true })
  })

  test("the notification's totals land even after task_updated closed it", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "w1", type: "workflow", label: "review" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "w1", failed: false }, 2000)
    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "w1", failed: true, usage: { totalTokens: 9, toolUses: 1 }, summary: "all good" }, 3000)
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({
      status: "completed", endedAt: 2000, usage: { totalTokens: 9, toolUses: 1 }, summary: "all good",
    })
  })

  test("the sweep keeps ambient tasks out", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "ambient", id: "watcher" }, 1000)
    agent.applySubagentActivity("chat-1", {
      kind: "inFlight", ids: [{ id: "watcher", type: "monitor", label: "live update" }, { id: "sh1", type: "shell", label: "bun test" }],
    }, 2000)
    expect(agent.getSubagents("chat-1").map((entry) => entry.id)).toEqual(["sh1"])
  })

  test("a start after the sweep found the task keeps when the sweep saw it start", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "inFlight", ids: [{ id: "sh1", type: "shell", label: "bun test" }] }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "sh1", type: "shell", label: "Run tests", toolUseId: "t1", stoppable: true }, 4000)
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ startedAt: 1000, label: "Run tests", toolUseId: "t1" })
  })

  test("a foreground shell gets no row unless it moves to the background", () => {
    const agent = coordinator()
    const task = { id: "sh1", type: "shell", label: "Find viewport meta tag", stoppable: true }
    agent.applySubagentActivity("chat-1", { kind: "foreground", task }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "sh1", failed: false }, 2000)
    expect(agent.getSubagents("chat-1")).toEqual([])
    // Its end took it off the held list, so a stray move can't raise it.
    agent.applySubagentActivity("chat-1", { kind: "backgrounded", id: "sh1" }, 2500)
    expect(agent.getSubagents("chat-1")).toEqual([])

    agent.applySubagentActivity("chat-1", { kind: "foreground", task: { ...task, id: "sh2" } }, 3000)
    agent.applySubagentActivity("chat-1", { kind: "backgrounded", id: "sh2" }, 9000)
    expect(agent.getSubagents("chat-1")).toEqual([
      { id: "sh2", type: "shell", label: "Find viewport meta tag", status: "running", startedAt: 3000, stoppable: true },
    ])
  })

  test("a Claude session's task reports reach the registry, and Stop reaches the CLI", async () => {
    const events = new AsyncEventQueue<any>()
    const stopped: string[] = []
    let report: ((update: SubagentActivityUpdate) => void) | undefined
    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        report = args.onSubagentActivity
        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          stopTask: async (taskId: string) => { stopped.push(taskId) },
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async () => {},
        }
      },
    })
    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "watch it" })
    await waitFor(() => report !== undefined)

    report!({ kind: "started", id: "m1", type: "monitor", label: "Watch deploy", stoppable: true })
    expect(coordinator.getSubagents("chat-1")[0]).toMatchObject({ id: "m1", type: "monitor", status: "running" })

    await coordinator.stopBackgroundTask("chat-1", "m1")
    expect(stopped).toEqual(["m1"])
    events.close()
  })

  test("stopping a task needs a live session that can", async () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "m1", type: "monitor", label: "Watch", stoppable: true }, 1000)
    await expect(agent.stopBackgroundTask("chat-1", "m1")).rejects.toThrow("can't be stopped")
    // Stopping something already over is a no-op, not an error.
    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "m1", failed: false }, 2000)
    await agent.stopBackgroundTask("chat-1", "m1")
  })

  test("interrupting the turn closes agents still marked running", async () => {
    // An interrupt ends the turn without the Stop hook's sweep, so nothing
    // else would ever close these. Grok here: Codex's agents report their own
    // ends and are left to (see "waiting on a subagent").
    let release!: () => void
    const fakeGrokManager = {
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "system_init",
              provider: "grok",
              model: "grok-4",
              tools: [],
              agents: [],
              slashCommands: [],
              mcpServers: [],
            }),
          }
          await new Promise<void>((resolve) => { release = resolve })
        }
        return { provider: "grok", stream: stream(), interrupt: async () => release(), close: () => {} }
      },
    }
    const agent = new AgentCoordinator({
      store: createFakeStore() as never,
      onStateChange: () => {},
      grokManager: fakeGrokManager as never,
    })
    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "grok", content: "work" })
    await waitFor(() => agent.getActiveStatuses().get("chat-1") === "running")
    agent.applySubagentActivity("chat-1", { kind: "started", id: "a1", type: "subagent", label: "x" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "a2", type: "subagent", label: "y" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "a2", failed: false }, 2000)

    await agent.cancel("chat-1")

    const byId = new Map(agent.getSubagents("chat-1").map((entry) => [entry.id, entry]))
    expect(byId.get("a1")).toMatchObject({ status: "failed" })
    expect(byId.get("a1")?.endedAt).toBeDefined()
    // Work that already finished keeps its outcome.
    expect(byId.get("a2")).toMatchObject({ status: "completed", endedAt: 2000 })
  })
})

describe("Kanna tools from the agent's shell", () => {
  test("grok's shell gets its chat's credential, is told to use it, and calls run as that chat's turn", async () => {
    let release!: () => void
    let started: { env?: Record<string, string>; content: string } | undefined
    const fakeGrokManager = {
      async startTurn(args: { env?: Record<string, string>; content: string }): Promise<HarnessTurn> {
        started = args
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({ kind: "system_init", provider: "grok", model: "grok-4", tools: [], agents: [], slashCommands: [], mcpServers: [] }),
          }
          await new Promise<void>((resolve) => { release = resolve })
        }
        return { provider: "grok", stream: stream(), interrupt: async () => release(), close: () => {} }
      },
    }
    const toolGateway = createKannaToolGateway({ isLive: () => true })
    const agent = new AgentCoordinator({
      store: createFakeStore() as never,
      onStateChange: () => {},
      grokManager: fakeGrokManager as never,
      toolGateway,
    })
    const call = async (env: Record<string, string>) => {
      let stdout = "", stderr = ""
      const code = await runKannaToolCli(["get_context"], { env, stdout: (text) => { stdout += text }, stderr: (text) => { stderr += text }, readStdin: async () => "" })
      return { code, stdout, stderr }
    }
    try {
      await agent.send({ type: "chat.send", chatId: "chat-1", provider: "grok", content: "work" })
      await waitFor(() => agent.getActiveStatuses().get("chat-1") === "running")
      const env = started!.env!
      expect(env.KANNA_CHAT_ID).toBe("chat-1")
      expect(env.KANNA_TOOLS_URL).toStartWith("http://127.0.0.1:")
      expect(env.KANNA_TOOLS_AUTH).toBeString()
      // Grok takes no MCP tools, so it hears of them as commands.
      expect(started!.content).toContain("# Kanna tools as commands")
      expect(started!.content).toContain("You have no Kanna tools to call directly.")
      expect(started!.content).toContain("`create_chat`")

      // The call reached this chat's own tool runtime. The fake has no orchestrator behind it.
      expect(await call(env)).toMatchObject({ code: 1, stderr: expect.stringContaining("The chat tools are not available in this session.") })

      await agent.cancel("chat-1")
      expect(await call(env)).toMatchObject({ code: 1, stderr: expect.stringContaining("Chat turn ended") })
    } finally {
      toolGateway.close()
    }
  })
})

describe("waiting on a subagent", () => {
  function coordinator() {
    return new AgentCoordinator({ store: createFakeStore() as never, onStateChange: () => {} })
  }

  test("a chat with no turn and a task still running is waiting on it", () => {
    const agent = coordinator()
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)

    agent.applySubagentActivity("chat-1", { kind: "started", id: "a1", type: "subagent", label: "explore" }, 1000)
    expect(agent.getChatStatuses().get("chat-1")).toBe("waiting_on_subagent")
    // Not a turn: nothing to stop or queue behind.
    expect(agent.getActiveStatuses().has("chat-1")).toBe(false)

    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "a1", failed: false }, 2000)
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
  })

  test("it ends the wait however the task ends", () => {
    for (const end of [{ failed: true }, { failed: false, stopped: true }]) {
      const agent = coordinator()
      agent.applySubagentActivity("chat-1", { kind: "started", id: "a1", type: "subagent", label: "explore" }, 1000)
      expect(agent.getChatStatuses().get("chat-1")).toBe("waiting_on_subagent")
      agent.applySubagentActivity("chat-1", { kind: "stopped", id: "a1", ...end }, 2000)
      expect(agent.getChatStatuses().has("chat-1")).toBe(false)
    }
    // A task killed with no end event is closed by the next sweep.
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "w1", type: "workflow", label: "review" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "inFlight", ids: [] }, 2000)
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
  })

  test("a shell left running is not a wait, though the Tasks widget still lists it", () => {
    // A dev server never ends. The chat that started one has finished.
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "sh1", type: "shell", label: "bun run dev", stoppable: true }, 1000)
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
    expect(agent.hasDelegatedWork("chat-1")).toBe(false)
    expect(agent.getSubagents("chat-1")).toMatchObject([{ id: "sh1", type: "shell", status: "running", stoppable: true }])
    // It can still give the chat another turn, which is a different question.
    expect(agent.getLeftRunning("chat-1")).toEqual(["shell"])
  })

  test("a shell beside a real subagent leaves the chat waiting on the subagent alone", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "sh1", type: "shell", label: "bun run dev" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "a1", type: "subagent", label: "explore" }, 1000)
    expect(agent.getChatStatuses().get("chat-1")).toBe("waiting_on_subagent")

    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "a1", failed: false }, 2000)
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
    expect(agent.getSubagents("chat-1").find((task) => task.id === "sh1")).toMatchObject({ status: "running" })
  })

  test("counts the agents a chat is waiting on, a workflow and its own agents as one", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "a1", type: "subagent", label: "explore" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "a2", type: "subagent", label: "review" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "sh1", type: "shell", label: "bun run dev" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "m1", type: "monitor", label: "Watch CI" }, 1000)
    expect(agent.getWaitingOn("chat-1")).toEqual({ chats: 0, agents: 2 })

    agent.applySubagentActivity("chat-1", { kind: "started", id: "w1", type: "workflow", label: "review", workflowName: "review" }, 2000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "wa1", type: "subagent", label: "general-purpose" }, 2100)
    agent.applySubagentActivity("chat-1", {
      kind: "progress",
      id: "w1",
      workflow: { phases: [], agents: [{ index: 0, label: "Review", state: "running", agentId: "wa1" }] },
    }, 2200)
    // The workflow's agent is the workflow's: three, not four.
    expect(agent.getWaitingOn("chat-1")).toEqual({ chats: 0, agents: 3 })

    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "a1", failed: false }, 3000)
    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "w1", failed: false }, 3000)
    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "wa1", failed: false }, 3000)
    expect(agent.getWaitingOn("chat-1")).toEqual({ chats: 0, agents: 1 })
  })

  test("only work handed to another agent is a wait", () => {
    const waits = (type: string) => {
      const agent = coordinator()
      agent.applySubagentActivity("chat-1", { kind: "started", id: "t1", type, label: type }, 1000)
      return agent.getChatStatuses().get("chat-1") === "waiting_on_subagent"
    }
    for (const type of ["subagent", "workflow", "teammate", "cloud session"]) expect([type, waits(type)]).toEqual([type, true])
    // Not an agent, or the CLI's own housekeeping, or a kind nothing here knows.
    for (const type of ["shell", "monitor", "MCP task", "dream", "auto-mode scan", "task", "something_new"]) expect([type, waits(type)]).toEqual([type, false])
  })

  test("a monitor left running is not a wait either, though the Tasks widget still lists it", () => {
    // It watches for something rather than works toward an end, and nobody
    // handed it work that is coming back.
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "m1", type: "monitor", label: "Watch CI", stoppable: true }, 1000)
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
    expect(agent.hasDelegatedWork("chat-1")).toBe(false)
    expect(agent.getSubagents("chat-1")).toMatchObject([{ id: "m1", type: "monitor", status: "running", stoppable: true }])
    expect(agent.getLeftRunning("chat-1")).toEqual(["monitor"])
  })

  test("a monitor beside a real subagent leaves the chat waiting on the subagent alone", () => {
    const agent = coordinator()
    agent.applySubagentActivity("chat-1", { kind: "started", id: "m1", type: "monitor", label: "Watch CI" }, 1000)
    agent.applySubagentActivity("chat-1", { kind: "started", id: "a1", type: "subagent", label: "explore" }, 1000)
    expect(agent.getChatStatuses().get("chat-1")).toBe("waiting_on_subagent")
    // Only what it left running, not what it is waiting on.
    expect(agent.getLeftRunning("chat-1")).toEqual(["monitor"])

    agent.applySubagentActivity("chat-1", { kind: "stopped", id: "a1", failed: false }, 2000)
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
    expect(agent.getSubagents("chat-1").find((task) => task.id === "m1")).toMatchObject({ status: "running" })
  })

  test("a Claude turn that ends with a task in the background leaves the chat waiting", async () => {
    const events = new AsyncEventQueue<any>()
    let report: ((update: SubagentActivityUpdate) => void) | undefined
    const settled: string[] = []
    const store = createFakeStore()
    const agent = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        report = args.onSubagentActivity
        return {
          provider: "claude",
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async () => {},
        }
      },
    })
    agent.onChatSettled = (chatId) => settled.push(chatId)
    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "review this in the background" })
    await waitFor(() => report !== undefined)

    // While the turn runs the chat is running, whatever it has handed off.
    report!({ kind: "started", id: "a1", type: "subagent", label: "code-reviewer" })
    expect(agent.getChatStatuses().get("chat-1")).not.toBe("waiting_on_subagent")
    expect(agent.getChatStatuses().has("chat-1")).toBe(true)

    events.push({
      type: "transcript" as const,
      entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "Started the review." }),
    })
    await waitFor(() => store.turnFinishedCount === 1)
    await waitFor(() => agent.getChatStatuses().get("chat-1") === "waiting_on_subagent")

    // The task's end is the only thing left to say the chat is finished.
    const settledBefore = settled.length
    report!({ kind: "stopped", id: "a1", failed: false })
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
    expect(settled.length).toBe(settledBefore + 1)
    events.close()
  })

  test("a subagent the provider never closed does not outlive its stream", async () => {
    // Grok reports a subagent as a tool call and its result. A stream that
    // ends without the result would leave the chat waiting for good.
    let release!: () => void
    const fakeGrokManager = {
      async startTurn(): Promise<HarnessTurn> {
        async function* stream() {
          yield {
            type: "transcript" as const,
            entry: timestamped({
              kind: "tool_call",
              tool: {
                kind: "tool",
                toolKind: "subagent_task",
                toolName: "Task",
                toolId: "spawn-1",
                input: { subagentType: "spawnAgent" },
              },
            }),
          }
          yield {
            type: "transcript" as const,
            entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "" }),
          }
          await new Promise<void>((resolve) => { release = resolve })
        }
        return { provider: "grok", stream: stream(), interrupt: async () => release(), close: () => {} }
      },
    }
    const agent = new AgentCoordinator({
      store: createFakeStore() as never,
      onStateChange: () => {},
      grokManager: fakeGrokManager as never,
    })
    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "grok", content: "work" })
    // The result is in and the stream is still open, with the subagent on it.
    await waitFor(() => agent.getChatStatuses().get("chat-1") === "waiting_on_subagent")

    release()
    await waitFor(() => !agent.getChatStatuses().has("chat-1"))
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ id: "spawn-1", status: "failed" })
  })

  /** A Codex manager whose turn the test ends by hand, and that records what it is asked to stop. */
  function codexWithAgents() {
    const events = new AsyncEventQueue<any>()
    let report: ((chatId: string, update: SubagentActivityUpdate) => void) | null = null
    const stopped: string[] = []
    const manager = {
      getSessionPids: () => new Map<string, number>(),
      setTaskActivityListener(listener: typeof report) { report = listener },
      async startSession() {},
      async startTurn(): Promise<HarnessTurn> {
        return { provider: "codex", stream: events, interrupt: async () => events.close(), close: () => {} }
      },
      async stopAgent(_chatId: string, threadId: string) {
        stopped.push(threadId)
        return true
      },
      async stopAgents() { stopped.push("all") },
    }
    const store = createFakeStore()
    const agent = new AgentCoordinator({ store: store as never, onStateChange: () => {}, codexManager: manager as never })
    const agentStarted = (id: string) => report!("chat-1", { kind: "started", id, type: "subagent", label: "audit parser", stoppable: true })
    const finishTurn = () => {
      events.push({
        type: "transcript" as const,
        entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "" }),
      })
      events.close()
    }
    return { agent, store, events, stopped, agentStarted, finishTurn, report: (update: SubagentActivityUpdate) => report!("chat-1", update) }
  }

  test("a Codex chat waits on the agents it spawned, past the end of its own turn", async () => {
    const { agent, store, agentStarted, finishTurn, report } = codexWithAgents()
    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "split this up" })
    await waitFor(() => agent.getActiveStatuses().has("chat-1"))

    agentStarted("agent-thread-1")
    expect(agent.getChatStatuses().get("chat-1")).not.toBe("waiting_on_subagent")

    // The turn's stream closes with the turn. The agent's row is not on it.
    finishTurn()
    await waitFor(() => store.turnFinishedCount === 1)
    await waitFor(() => agent.getChatStatuses().get("chat-1") === "waiting_on_subagent")
    expect(agent.getSubagents("chat-1")).toMatchObject([{ id: "agent-thread-1", status: "running", stoppable: true }])

    report({ kind: "stopped", id: "agent-thread-1", failed: false })
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
  })

  test("a Codex wait or close call is not an agent", async () => {
    const { agent, events, finishTurn } = codexWithAgents()
    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "wait for them" })
    await waitFor(() => agent.getActiveStatuses().has("chat-1"))
    events.push({
      type: "transcript" as const,
      entry: timestamped({
        kind: "tool_call",
        tool: { kind: "tool", toolKind: "subagent_task", toolName: "Task", toolId: "wait-1", input: { subagentType: "wait" } },
      }),
    })
    finishTurn()
    await waitFor(() => !agent.getActiveStatuses().has("chat-1"))
    expect(agent.getSubagents("chat-1")).toEqual([])
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
  })

  test("stopping a Codex chat stops its agents and leaves their rows for them to close", async () => {
    const { agent, stopped, agentStarted, report } = codexWithAgents()
    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "work" })
    await waitFor(() => agent.getActiveStatuses().has("chat-1"))
    agentStarted("agent-thread-1")

    await agent.cancel("chat-1")
    expect(stopped).toEqual(["all"])
    // Still running until Codex says its turn was interrupted.
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ status: "running" })
    report({ kind: "stopped", id: "agent-thread-1", failed: false, stopped: true })
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ status: "stopped" })
    expect(agent.getChatStatuses().has("chat-1")).toBe(false)
  })

  test("steering a Codex chat leaves its agents running", async () => {
    const { agent, stopped, agentStarted } = codexWithAgents()
    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "work" })
    await waitFor(() => agent.getActiveStatuses().has("chat-1"))
    agentStarted("agent-thread-1")

    await agent.cancel("chat-1", { hideInterrupted: true })
    expect(stopped).toEqual([])
    expect(agent.getSubagents("chat-1")[0]).toMatchObject({ status: "running" })
  })

  test("a Codex agent's row stops that agent's own turn, once the chat's turn is over", async () => {
    const { agent, stopped, agentStarted, finishTurn } = codexWithAgents()
    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "work" })
    await waitFor(() => agent.getActiveStatuses().has("chat-1"))
    agentStarted("agent-thread-1")
    // Not while the turn may be waiting on it: Codex would leave the turn
    // waiting for an agent that is never going to finish.
    await expect(agent.stopBackgroundTask("chat-1", "agent-thread-1")).rejects.toThrow("Stop the chat")
    expect(stopped).toEqual([])
    finishTurn()
    await waitFor(() => agent.getChatStatuses().get("chat-1") === "waiting_on_subagent")

    await agent.stopBackgroundTask("chat-1", "agent-thread-1")
    expect(stopped).toEqual(["agent-thread-1"])
  })
})

describe("a chat made a delegator, or an ordinary chat again, mid-conversation", () => {
  test("claude: the system prompt is rendered at each launch, so a resumed session hears a flip", () => {
    // The CLI's default records the first launch's prompt and resends it on
    // every resume; a restart would change nothing.
    expect(claudeSystemPrompt("claude-opus-4-1", true)).toMatchObject({ type: "preset", preset: "claude_code", snapshot: false })
    expect(claudeSystemPrompt("claude-opus-4-1", true).append).toContain("# This chat is a delegator")
    expect(claudeSystemPrompt("claude-opus-4-1", false).append).not.toContain("# This chat is a delegator")
    expect(claudeSystemPrompt("claude-opus-4-1", false).append).toContain("# Kanna chats")
  })

  function setDelegator(store: ReturnType<typeof createFakeStore>, on: boolean) {
    const chat = store.chat as { delegator?: true }
    if (on) chat.delegator = true
    else delete chat.delegator
  }

  for (const provider of ["codex", "cursor", "pi"] as const) {
    test(`${provider}: each turn carries the flag as it is when the turn starts, and resumes the same session`, async () => {
      const turns: Array<{ delegator?: boolean; content: string; sessionToken: string | null | undefined }> = []
      const interrupts: number[] = []
      let codexSessionToken: string | null | undefined
      let stream = new AsyncEventQueue<any>()
      const manager = {
        getSessionPids: () => new Map<string, number>(),
        async startSession(args: { sessionToken: string | null }) {
          codexSessionToken = args.sessionToken
          return { sessionToken: "session-1" }
        },
        async startTurn(args: { delegator?: boolean; content: string; sessionToken?: string | null }): Promise<HarnessTurn> {
          const index = turns.push({
            delegator: args.delegator,
            content: args.content,
            sessionToken: provider === "codex" ? codexSessionToken : args.sessionToken,
          }) - 1
          const events = new AsyncEventQueue<any>()
          stream = events
          return {
            provider,
            stream: events,
            interrupt: async () => { interrupts.push(index); events.close() },
            close: () => events.close(),
          }
        },
        stopAll() {},
        dispose() {},
      }
      const store = createFakeStore()
      const coordinator = new AgentCoordinator({
        store: store as never,
        onStateChange: () => {},
        codexManager: manager as never,
        cursorManager: manager as never,
        piManager: manager as never,
        resolvePiConnection: async () => ({ provider: "openai", baseUrl: "https://example.invalid", apiKey: "test" }),
        generateTitle: async () => ({ title: "Flip", usedFallback: false, failureMessage: null }),
      })
      const send = (content: string) => coordinator.send({ type: "chat.send", chatId: "chat-1", provider, content, model: "test-model" })
      const finish = async (count: number) => {
        stream.push({ type: "session_token", sessionToken: "session-1" })
        stream.push({ type: "transcript", entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }) })
        stream.close()
        await waitFor(() => store.turnFinishedCount === count)
      }
      // Cursor has no system prompt hook, so the instructions ride its turn text.
      const toldDelegator = (index: number) => provider === "cursor"
        ? turns[index]!.content.includes("# This chat is a delegator")
        : turns[index]!.delegator

      // Between turns.
      await send("one")
      await finish(1)
      setDelegator(store, true)
      await send("two")
      await finish(2)

      // During a turn: it runs on as it started, and the next turn has the change.
      await send("three")
      setDelegator(store, false)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(turns).toHaveLength(3)
      expect(interrupts).toEqual([])
      expect(coordinator.isBusy("chat-1")).toBe(true)
      await finish(3)
      await send("four")

      // A message queued behind a turn, after a flip during it.
      setDelegator(store, true)
      await coordinator.enqueue({ type: "message.enqueue", chatId: "chat-1", content: "five" })
      await finish(4)
      await waitFor(() => turns.length === 5)

      // A steer after a flip.
      setDelegator(store, false)
      await coordinator.enqueue({ type: "message.enqueue", chatId: "chat-1", content: "six", steer: true })
      expect(interrupts).toEqual([4])
      await finish(5)

      expect(turns.map((_, index) => toldDelegator(index))).toEqual([false, true, true, false, true, false])
      expect(turns.map((turn) => turn.sessionToken)).toEqual([null, "session-1", "session-1", "session-1", "session-1", "session-1"])
      coordinator.dispose()
    })
  }

  test("claude: a flip during a turn leaves the session alone, and the queued turn after it restarts and resumes", async () => {
    const queues: AsyncEventQueue<any>[] = []
    const promptIds: string[][] = []
    const starts: Array<{ delegator?: boolean; sessionToken: string | null }> = []
    const interrupts: number[] = []
    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        starts.push({ delegator: args.delegator, sessionToken: args.sessionToken })
        const events = new AsyncEventQueue<any>()
        const index = queues.push(events) - 1
        promptIds.push([])
        return {
          provider: "claude",
          echoesPromptIds: true,
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => { interrupts.push(index) },
          close: () => events.close(),
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (_content: string, promptId?: string) => { promptIds[index]!.push(promptId!) },
        }
      },
    })
    const result = (index: number, prompt: number) => queues[index]!.push({
      type: "transcript",
      entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }),
      promptIds: [promptIds[index]![prompt]],
    })

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "one", model: "claude-opus-4-1" })
    queues[0]!.push({ type: "session_token", sessionToken: "claude-session-1" })
    await waitFor(() => store.chat.sessionToken === "claude-session-1")

    setDelegator(store, true)
    await coordinator.enqueue({ type: "message.enqueue", chatId: "chat-1", content: "two" })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(starts).toHaveLength(1)
    expect(interrupts).toEqual([])
    expect(coordinator.isBusy("chat-1")).toBe(true)

    result(0, 0)
    await waitFor(() => starts.length === 2)
    expect(starts).toEqual([
      { delegator: false, sessionToken: null },
      { delegator: true, sessionToken: "claude-session-1" },
    ])
    result(1, 0)
    await waitFor(() => store.turnFinishedCount === 2)
    coordinator.dispose()
  })

  test("claude: a steer after a flip restarts the session, and the old session's late result does not end the new turn", async () => {
    const queues: AsyncEventQueue<any>[] = []
    const promptIds: string[][] = []
    const starts: Array<{ delegator?: boolean; sessionToken: string | null }> = []
    const store = createFakeStore()
    let failures = 0
    ;(store as { recordTurnFailed: () => Promise<void> }).recordTurnFailed = async () => { failures += 1 }
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      startClaudeSession: async (args) => {
        starts.push({ delegator: args.delegator, sessionToken: args.sessionToken })
        const events = new AsyncEventQueue<any>()
        const index = queues.push(events) - 1
        promptIds.push([])
        return {
          provider: "claude",
          echoesPromptIds: true,
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          // The CLI takes a while to exit, so the old stream ends later (below).
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (_content: string, promptId?: string) => { promptIds[index]!.push(promptId!) },
        }
      },
    })

    // A fresh session, so its first prompt and its replacement's share a seq.
    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "one", model: "claude-opus-4-1" })
    queues[0]!.push({ type: "session_token", sessionToken: "claude-session-1" })
    await waitFor(() => store.chat.sessionToken === "claude-session-1")

    setDelegator(store, true)
    await coordinator.enqueue({ type: "message.enqueue", chatId: "chat-1", content: "two", steer: true })
    expect(starts).toEqual([
      { delegator: false, sessionToken: null },
      { delegator: true, sessionToken: "claude-session-1" },
    ])
    expect(coordinator.isBusy("chat-1")).toBe(true)

    // The old CLI answers the prompt the steer cancelled, then exits.
    queues[0]!.push({
      type: "transcript",
      entry: timestamped({ kind: "result", subtype: "error", isError: true, durationMs: 0, result: "" }),
      promptIds: [promptIds[0]![0]],
    })
    queues[0]!.close()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(failures).toBe(0)
    expect(coordinator.isBusy("chat-1")).toBe(true)

    queues[1]!.push({
      type: "transcript",
      entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }),
      promptIds: [promptIds[1]![0]],
    })
    await waitFor(() => store.turnFinishedCount === 1)
    expect(coordinator.isBusy("chat-1")).toBe(false)
    queues[1]!.close()
    coordinator.dispose()
  })
})

describe("disable pre-configured MCP servers", () => {
  test("claude: off, the launch keeps the user's MCP config and connectors", () => {
    const options = claudeLaunchOptions({ env: { PATH: "/bin", CLAUDECODE: "1" } })
    expect(options).toEqual({
      settings: { enableWorkflows: true, fastMode: false },
      env: { PATH: "/bin" },
    })
  })

  test("claude: on, the launch is strict and skips claude.ai connectors", () => {
    const options = claudeLaunchOptions({
      serviceTier: "fast",
      disablePreconfiguredMcp: true,
      env: { PATH: "/bin", CLAUDECODE: "1" },
    })
    expect(options).toEqual({
      settings: { enableWorkflows: true, fastMode: true, disableClaudeAiConnectors: true },
      env: { PATH: "/bin", ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
      strictMcpConfig: true,
    })
  })

  test("claude: a flip during a turn leaves the session alone, and the next turn restarts with the setting and resumes", async () => {
    const queues: AsyncEventQueue<any>[] = []
    const promptIds: string[][] = []
    const starts: Array<{ disablePreconfiguredMcp?: boolean; sessionToken: string | null; mcpServers: boolean }> = []
    let disable = false
    const store = createFakeStore()
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      disablePreconfiguredMcp: () => disable,
      startClaudeSession: async (args) => {
        starts.push({
          disablePreconfiguredMcp: args.disablePreconfiguredMcp,
          sessionToken: args.sessionToken,
          // Kanna's own server is handed over either way.
          mcpServers: Boolean(args.customTools),
        })
        const events = new AsyncEventQueue<any>()
        const index = queues.push(events) - 1
        promptIds.push([])
        return {
          provider: "claude",
          echoesPromptIds: true,
          stream: events,
          getAccountInfo: async () => null,
          interrupt: async () => {},
          close: () => events.close(),
          setModel: async () => {},
          setPermissionMode: async () => {},
          sendPrompt: async (_content: string, promptId?: string) => { promptIds[index]!.push(promptId!) },
        }
      },
    })
    const result = (index: number, prompt: number) => queues[index]!.push({
      type: "transcript",
      entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }),
      promptIds: [promptIds[index]![prompt]],
    })

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "one", model: "claude-opus-4-1" })
    queues[0]!.push({ type: "session_token", sessionToken: "claude-session-1" })
    await waitFor(() => store.chat.sessionToken === "claude-session-1")

    disable = true
    await coordinator.enqueue({ type: "message.enqueue", chatId: "chat-1", content: "two" })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(starts).toHaveLength(1)

    result(0, 0)
    await waitFor(() => starts.length === 2)
    expect(starts.map(({ disablePreconfiguredMcp, sessionToken }) => ({ disablePreconfiguredMcp, sessionToken }))).toEqual([
      { disablePreconfiguredMcp: undefined, sessionToken: null },
      { disablePreconfiguredMcp: true, sessionToken: "claude-session-1" },
    ])
    expect(starts[1]!.mcpServers).toBe(starts[0]!.mcpServers)

    // Unchanged, the next turn reuses the session.
    result(1, 0)
    await waitFor(() => store.turnFinishedCount === 2)
    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "three", model: "claude-opus-4-1" })
    expect(starts).toHaveLength(2)
    result(1, 1)
    await waitFor(() => store.turnFinishedCount === 3)
    coordinator.dispose()
  })

  test("codex: the setting reaches the session start of each turn", async () => {
    const sessionArgs: Array<{ disablePreconfiguredMcp?: boolean }> = []
    const store = createFakeStore()
    const turn = (): HarnessTurn => ({
      provider: "codex",
      stream: (async function* () {
        yield { type: "transcript", entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }) }
      })() as never,
      interrupt: async () => {},
      close: () => {},
    })
    let disable = true
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => {},
      disablePreconfiguredMcp: () => disable,
      codexManager: {
        getSessionPids: () => new Map<string, number>(),
        async startSession(args: { disablePreconfiguredMcp?: boolean }) {
          sessionArgs.push({ disablePreconfiguredMcp: args.disablePreconfiguredMcp })
          return { sessionToken: "thread-1", resumeFellBack: false }
        },
        async startTurn() { return turn() },
        stopSession() {},
        stopAll() {},
      } as never,
    })

    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "one", model: "gpt-5.5" })
    await waitFor(() => store.turnFinishedCount === 1)
    disable = false
    await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "two", model: "gpt-5.5" })
    await waitFor(() => store.turnFinishedCount === 2)
    expect(sessionArgs).toEqual([{ disablePreconfiguredMcp: true }, { disablePreconfiguredMcp: false }])
    coordinator.dispose()
  })
})

describe("prompts for the user in a turn another chat's agent started", () => {
  const SENDER = { kind: "agent" as const, chatId: "parent-1" }
  const QUESTION = {
    kind: "tool" as const,
    toolKind: "ask_user_question" as const,
    toolName: "AskUserQuestion",
    toolId: "question-1",
    input: { questions: [{ question: "Which region?" }] },
  }
  const PLAN = {
    kind: "tool" as const,
    toolKind: "exit_plan_mode" as const,
    toolName: "ExitPlanMode",
    toolId: "plan-1",
    input: { plan: "## Plan" },
  }

  /** The orchestrator's rule, without the rest of it: an agent's message is agent-to-agent. */
  function fakeOrchestration() {
    const asked: Array<string | undefined> = []
    return {
      asked,
      orchestration: {
        isAgentToAgent: (_chatId: string, source?: { kind: string }) => {
          asked.push(source?.kind)
          return source?.kind === "agent"
        },
        buildTurnNotices: () => [],
        getChatsWaitingOnSubchats: () => [],
        countSubchatsHolding: () => 0,
        armReportForQueuedMessage: () => {},
        handleBackgroundWorkStarted: () => {},
        getChildActivities: () => [],
      },
    }
  }

  /** A Codex turn that makes one request for the user and reports how it went. */
  function codexAsking(tool: typeof QUESTION | typeof PLAN) {
    const outcomes: Array<{ result?: unknown; error?: string }> = []
    let release!: () => void
    const manager = {
      getSessionPids: () => new Map<string, number>(),
      async startSession() {},
      async startTurn(args: { onToolRequest: (request: any) => Promise<unknown> }): Promise<HarnessTurn> {
        async function* stream() {
          yield { type: "transcript" as const, entry: timestamped({ kind: "tool_call", tool }) }
          void args.onToolRequest({ tool }).then(
            (result) => { outcomes.push({ result }) },
            (error: Error) => { outcomes.push({ error: error.message }) },
          )
          await new Promise<void>((resolve) => { release = resolve })
        }
        return { provider: "codex", stream: stream(), interrupt: async () => release(), close: () => {} }
      },
    }
    return { manager, outcomes }
  }

  test("a question fails at once with the refusal, recorded as the call's error, and the chat never waits", async () => {
    const { manager, outcomes } = codexAsking(QUESTION)
    const store = createFakeStore()
    const agent = new AgentCoordinator({ store: store as never, onStateChange: () => {}, codexManager: manager as never })
    agent.orchestration = fakeOrchestration().orchestration as never

    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "deploy" }, { source: SENDER })
    await waitFor(() => outcomes.length === 1)

    expect(outcomes[0]!.error).toStartWith("Another chat sent you this work")
    expect(outcomes[0]!.error).toContain("put the question in your final reply and end your turn")
    expect(agent.getPendingTool("chat-1")).toBeNull()
    expect(store.messages.find((entry) => entry.kind === "tool_result" && entry.toolId === "question-1"))
      .toMatchObject({ isError: true, content: outcomes[0]!.error })
    await agent.cancel("chat-1")
  })

  test("the user's own turn still asks, and waits", async () => {
    const { manager, outcomes } = codexAsking(QUESTION)
    const agent = new AgentCoordinator({ store: createFakeStore() as never, onStateChange: () => {}, codexManager: manager as never })
    agent.orchestration = fakeOrchestration().orchestration as never

    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "deploy" })
    await waitFor(() => agent.getPendingTool("chat-1")?.toolKind === "ask_user_question")
    expect(outcomes).toEqual([])
    await agent.cancel("chat-1")
  })

  test("a plan the sender asked for is refused approval; one the agent chose to make goes ahead", async () => {
    for (const planMode of [true, false]) {
      const { manager, outcomes } = codexAsking(PLAN)
      const agent = new AgentCoordinator({ store: createFakeStore() as never, onStateChange: () => {}, codexManager: manager as never })
      agent.orchestration = fakeOrchestration().orchestration as never
      await agent.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "plan it", planMode }, { source: SENDER })
      await waitFor(() => outcomes.length === 1)
      if (planMode) {
        expect(outcomes[0]!.error).toContain("Give the plan as your final reply and end your turn")
      } else {
        // Claude's Auto Plan: refused, it would stay read-only in later turns.
        expect(outcomes[0]!.result).toEqual({ confirmed: true })
      }
      await agent.cancel("chat-1")
    }
  })

  test("Grok's refusal goes back as the next turn, from the same sender", async () => {
    const turns: string[] = []
    const outcomes: string[] = []
    const fakeGrokManager = {
      async startTurn(args: { content: string; onToolRequest?: (request: any) => Promise<unknown> }): Promise<HarnessTurn> {
        turns.push(args.content)
        const first = turns.length === 1
        async function* stream() {
          // Headless Grok in plan mode asks at the end of its turn (`deferToUser`).
          if (first) {
            yield { type: "transcript" as const, entry: timestamped({ kind: "tool_call", tool: QUESTION }) }
            await args.onToolRequest!({ tool: QUESTION }).catch((error: Error) => { outcomes.push(error.message) })
          }
          yield { type: "transcript" as const, entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "" }) }
        }
        return { provider: "grok", stream: stream(), interrupt: async () => {}, close: () => {} }
      },
    }
    const { orchestration, asked } = fakeOrchestration()
    const agent = new AgentCoordinator({ store: createFakeStore() as never, onStateChange: () => {}, grokManager: fakeGrokManager as never })
    agent.orchestration = orchestration as never

    await agent.send({ type: "chat.send", chatId: "chat-1", provider: "grok", content: "plan it", planMode: true }, { source: SENDER })
    await waitFor(() => turns.length === 2)

    expect(outcomes).toHaveLength(1)
    expect(turns[1]).toStartWith(outcomes[0]!)
    // Both turns were decided for the agent that sent the work.
    expect(asked).toEqual(["agent", "agent"])
    await waitFor(() => agent.activeTurns.size === 0)
  })

  test("a delegated turn resumed after a restart is still refused", async () => {
    const { manager, outcomes } = codexAsking(QUESTION)
    const store = createFakeStore()
    store.chat.provider = "codex"
    store.chat.sessionToken = "thread-1"
    store.messages.push(timestamped({ kind: "user_prompt", content: "deploy", source: SENDER }))
    const agent = new AgentCoordinator({ store: store as never, onStateChange: () => {}, codexManager: manager as never })
    agent.orchestration = fakeOrchestration().orchestration as never

    expect(await agent.resumeInterruptedTurn("chat-1")).toBe(true)
    await waitFor(() => outcomes.length === 1)
    expect(outcomes[0]!.error).toStartWith("Another chat sent you this work")
    await agent.cancel("chat-1")
  })

  test("Claude's hook denies a refused call, with the refusal as the message", async () => {
    const canUseTool = claudeCanUseTool(async () => { throw new Error("Another chat sent you this work.") })
    const decision = await canUseTool("AskUserQuestion", { questions: [{ question: "Which region?" }] }, { toolUseID: "question-1", signal: new AbortController().signal } as never)
    expect(decision).toEqual({ behavior: "deny", message: "Another chat sent you this work." })
    // Every other tool is untouched.
    expect(await canUseTool("Bash", { command: "ls" }, { toolUseID: "bash-1", signal: new AbortController().signal } as never))
      .toEqual({ behavior: "allow", updatedInput: { command: "ls" } })
  })
})


test("steering during startup leaves the queued prompt intact", async () => {
  const store = createFakeStore()
  const events = new AsyncEventQueue<any>()
  let release!: () => void
  let entered = false
  const gate = new Promise<void>((resolve) => { release = resolve })
  const coordinator = new AgentCoordinator({
    store: store as never,
    onStateChange: () => {},
    startClaudeSession: async () => {
      entered = true
      await gate
      return {
        provider: "claude", stream: events, getAccountInfo: async () => null,
        interrupt: async () => {}, close: () => {}, setModel: async () => {},
        setPermissionMode: async () => {}, sendPrompt: async () => {},
      }
    },
  })
  const sending = coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "claude", content: "first", model: "claude-opus-4-1" })
  try {
    await waitFor(() => entered)
    await store.enqueueMessage("chat-1", { id: "queued-startup", content: "follow up", attachments: [], provider: "claude", model: "claude-opus-4-1", planMode: false })
    await expect(coordinator.steer({ type: "message.steer", chatId: "chat-1", queuedMessageId: "queued-startup" })).rejects.toThrow("still starting")
    expect(store.getQueuedMessage("chat-1", "queued-startup")?.content).toBe("follow up")
  } finally {
    release()
    await sending
    await coordinator.cancel("chat-1")
    events.close()
  }
})

test("a failed Codex resume is reported once and publishes an idle state", async () => {
  const store = createFakeStore()
  store.chat.provider = "codex"
  store.chat.sessionToken = "thread-1"
  ;(store as { recordTurnFailed: () => Promise<void> }).recordTurnFailed = async () => {}
  let starts = 0
  const busy: boolean[] = []
  const coordinator = new AgentCoordinator({
    store: store as never,
    onStateChange: () => { busy.push(coordinator.isBusy("chat-1")) },
    codexManager: {
      getSessionPids: () => new Map(),
      startSession: async () => { starts++; throw new Error("Codex process exited during resume") },
      stopSession() {}, stopAll() {},
    } as never,
  })
  try {
    await expect(coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "resume", model: "gpt-5.5" })).rejects.toThrow("process exited during resume")
    await waitFor(() => busy.at(-1) === false)
    expect(starts).toBe(1)
    expect(store.messages.filter((entry) => entry.kind === "user_prompt")).toMatchObject([{ content: "resume" }])
    expect(coordinator.isBusy("chat-1")).toBe(false)
    expect(store.messages.filter((entry) => entry.kind === "result" && entry.isError)).toHaveLength(1)
  } finally {
    coordinator.dispose()
  }
})

for (const mode of ["queued", "steered", "follow-up"] as const) {
  test(`a failed ${mode} start records one error and preserves user input`, async () => {
    const store = createFakeStore()
    store.chat.provider = "codex"
    store.chat.sessionToken = "thread-1"
    store.chat.title = "Existing chat"
    let failures = 0
    ;(store as { recordTurnFailed: () => Promise<void> }).recordTurnFailed = async () => { failures++ }
    const events = new AsyncEventQueue<any>()
    let failResume = false
    const busy: boolean[] = []
    const coordinator = new AgentCoordinator({
      store: store as never,
      onStateChange: () => { busy.push(coordinator.isBusy("chat-1")) },
      codexManager: {
        getSessionPids: () => new Map(),
        startSession: async () => { if (failResume) throw new Error("resume failed") },
        startTurn: async () => ({ provider: "codex", stream: events, interrupt: async () => {}, close() {} }),
        stopSession() {}, stopAll() {},
      } as never,
    })
    try {
      await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "first", model: "gpt-5.5" })
      const attachments: ChatAttachment[] = [{
        id: "attachment-1", kind: "file", displayName: "report.pdf",
        absolutePath: "/tmp/report.pdf", relativePath: "report.pdf",
        contentUrl: "/media/report.pdf", mimeType: "application/pdf", size: 123,
      }]
      if (mode !== "follow-up") {
        await coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "queued input", attachments, model: "gpt-5.5" })
        expect(store.queuedMessages).toHaveLength(1)
      } else {
        coordinator.activeTurns.get("chat-1")!.postToolFollowUp = { content: "hidden follow-up", planMode: false }
      }
      failResume = true
      if (mode === "steered") {
        await expect(coordinator.steer({ type: "message.steer", chatId: "chat-1", queuedMessageId: store.queuedMessages[0].id })).rejects.toThrow("resume failed")
      } else {
        events.push({ type: "transcript", entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "done" }) })
      }
      events.close()
      await waitFor(() => failures > 0 && !coordinator.isBusy("chat-1"))
      expect(failures).toBe(1)
      expect(store.messages.filter((entry) => entry.kind === "result" && entry.isError)).toHaveLength(1)
      expect(busy.at(-1)).toBe(false)
      const prompts = store.messages.filter((entry) => entry.kind === "user_prompt")
      expect(prompts).toHaveLength(mode !== "follow-up" ? 2 : 1)
      if (mode !== "follow-up") {
        expect(prompts[1]).toMatchObject({ content: "queued input", attachments })
        expect(store.queuedMessages).toHaveLength(0)
      }
    } finally {
      events.close()
      coordinator.dispose()
    }
  })
}

describe("stopping Codex startup", () => {
  for (const phase of ["before spawn", "initialize", "thread/start", "thread/resume", "thread/fork", "config/read", "mcpServerStatus/list", "turn/start", "thread/resume replied", "turn/start replied", "fork turn/start", "fork turn/start replied"] as const) {
    test(`Stop during ${phase} preserves input, settles once, and allows retry`, async () => {
      const store = createFakeStore()
      store.chat.provider = "codex"
      const isFork = phase === "thread/fork" || phase.startsWith("fork ")
      const rpcPhase = phase.replace(/^fork /, "")
      const requests: any[] = []
      store.chat.sessionToken = phase === "thread/start" || isFork ? null : "thread-1"
      if (isFork) store.chat.pendingForkSessionToken = "parent-thread"
      store.chat.title = "Existing chat"
      let cancellations = 0
      let failures = 0
      store.recordTurnCancelled = async () => { cancellations++ }
      ;(store as { recordTurnFailed: () => Promise<void> }).recordTurnFailed = async () => { failures++ }
      let reached = false
      let blocking = true
      let releaseSetup!: () => void
      if (phase === "before spawn") {
        const setPlanMode = store.setPlanMode.bind(store)
        store.setPlanMode = async (chatId, mode) => {
          if (blocking) {
            reached = true
            await new Promise<void>((resolve) => { releaseSetup = resolve })
          }
          await setPlanMode(chatId, mode)
        }
      }
      const children: Array<EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; killed: boolean; kill: () => void }> = []
      let coordinator!: AgentCoordinator
      const manager = new CodexAppServerManager({ spawnProcess: () => {
        const emitter = new EventEmitter()
        const child = Object.assign(emitter, {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false,
          kill() { this.killed = true; emitter.emit("close", 0) },
        })
        let buffer = ""
        child.stdin.on("data", (chunk) => {
          buffer += chunk.toString()
          let newline: number
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const request = JSON.parse(buffer.slice(0, newline))
            buffer = buffer.slice(newline + 1)
            if (!request.id) continue
            requests.push(request)
            if (blocking && request.method === rpcPhase) { reached = true; continue }
            const result = request.method.startsWith("thread/") ? { thread: { id: "thread-1" } }
              : request.method === "turn/start" ? { turn: { id: "turn-1" } }
              : request.method === "config/read" ? { config: {} }
              : { data: [], nextCursor: null }
            child.stdout.write(JSON.stringify({ id: request.id, result }) + "\n")
            if (blocking && phase.endsWith(" replied") && request.method === rpcPhase.replace(" replied", "")) {
              reached = true
              void coordinator.cancel("chat-1")
            }
          }
        })
        children.push(child)
        return child as never
      } })
      const busy: boolean[] = []
      coordinator = new AgentCoordinator({
        store: store as never, codexManager: manager,
        disablePreconfiguredMcp: () => phase === "config/read" || phase === "mcpServerStatus/list",
        onStateChange: () => { busy.push(coordinator.isBusy("chat-1")) },
      })
      const attachments: ChatAttachment[] = [{
        id: "file", kind: "file", displayName: "notes.txt", absolutePath: "/tmp/notes.txt",
        relativePath: "notes.txt", contentUrl: "/media/notes.txt", mimeType: "text/plain", size: 4,
      }]
      const sending = coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "original", attachments, model: "gpt-5.5" })
      try {
        await waitFor(() => reached)
        if (!phase.endsWith(" replied")) {
          expect(coordinator.isBusy("chat-1")).toBe(true)
          expect(coordinator.activeTurns.has("chat-1")).toBe(false)
          await coordinator.send({ type: "chat.send", chatId: "chat-1", content: "queued", provider: "codex", model: "gpt-5.5" })
        }
        await Promise.all([coordinator.cancel("chat-1"), coordinator.cancel("chat-1")])
        releaseSetup?.()
        await sending
        expect(coordinator.isBusy("chat-1")).toBe(false)
        expect(coordinator.activeTurns.has("chat-1")).toBe(false)
        expect(busy.at(-1)).toBe(false)
        expect(cancellations).toBe(1)
        expect(failures).toBe(0)
        expect(store.messages.filter((entry) => entry.kind === "interrupted")).toHaveLength(1)
        expect(store.messages.filter((entry) => entry.kind === "user_prompt")).toMatchObject([{ content: "original", attachments }])
        expect(children.every((child) => child.killed)).toBe(true)
        if (phase === "before spawn") expect(children).toHaveLength(0)
        if (!phase.endsWith(" replied")) expect(store.queuedMessages).toHaveLength(1)
        if (phase.startsWith("fork ")) {
          expect(store.chat.sessionToken).toBe("thread-1")
          expect(store.chat.pendingForkSessionToken).toBeNull()
        }
        blocking = false
        requests.length = 0
        await coordinator.send({ type: "chat.send", chatId: "chat-1", content: "retry", provider: "codex", model: "gpt-5.5" })
        expect(coordinator.activeTurns.has("chat-1")).toBe(true)
        expect(children.at(-1)!.killed).toBe(false)
        if (phase.startsWith("fork ")) {
          const threadRequests = requests.filter((request) => request.method.startsWith("thread/"))
          expect(threadRequests).toHaveLength(1)
          expect(threadRequests[0]).toMatchObject({ method: "thread/resume", params: { threadId: "thread-1" } })
        }
        await coordinator.cancel("chat-1")
      } finally {
        releaseSetup?.()
        coordinator.dispose()
        await sending.catch(() => {})
      }
    })
  }
})

for (const failAt of ["save fork", "clear parent"] as const) {
  test(`a failure to ${failAt} retains a resumable fork source`, async () => {
    const store = createFakeStore()
    store.chat.provider = "codex"
    store.chat.title = "Forked chat"
    store.chat.pendingForkSessionToken = "parent-thread"
    store.chat.pendingForkAt = "parent-turn"
    ;(store as { recordTurnFailed: () => Promise<void> }).recordTurnFailed = async () => {}
    const writes: string[] = []
    const saveToken = store.setSessionToken.bind(store)
    store.setSessionToken = async (chatId, token) => {
      writes.push("save fork")
      if (failAt === "save fork") throw new Error("save fork failed")
      await saveToken(chatId, token)
    }
    store.setPendingForkSessionToken = async () => {
      writes.push("clear parent")
      throw new Error("clear parent failed")
    }
    let turnStarted = false
    const coordinator = new AgentCoordinator({
      store: store as never, onStateChange: () => {},
      codexManager: {
        getSessionPids: () => new Map(),
        startSession: async () => ({ sessionToken: "fork-thread", resumeFellBack: false }),
        startTurn: async () => { turnStarted = true; throw new Error("Should not start a turn") },
        stopSession() {}, stopAll() {},
      } as never,
    })
    try {
      await expect(coordinator.send({ type: "chat.send", chatId: "chat-1", provider: "codex", content: "continue", model: "gpt-5.5" })).rejects.toThrow(`${failAt} failed`)
      expect(writes).toEqual(failAt === "save fork" ? ["save fork"] : ["save fork", "clear parent"])
      expect(store.chat.sessionToken).toBe(failAt === "save fork" ? null : "fork-thread")
      expect(store.chat.pendingForkSessionToken).toBe("parent-thread")
      expect(store.chat.pendingForkAt).toBe("parent-turn")
      expect(turnStarted).toBe(false)
      expect(coordinator.isBusy("chat-1")).toBe(false)
    } finally {
      coordinator.dispose()
    }
  })
}
