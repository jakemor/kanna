import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createInterface } from "node:readline"
import type { Readable, Writable } from "node:stream"
import type {
  AskUserQuestionItem,
  CodexReasoningEffort,
  ContextWindowUsageSnapshot,
  ServiceTier,
  TodoItem,
  TranscriptEntry,
} from "../shared/types"
import type { HarnessEvent, HarnessToolRequest, HarnessTurn } from "./harness-types"
import { appendSystemMessageBlock, buildSkillSystemMessage } from "./harness-skills"
import { buildKannaAgentId } from "./attribution"
import {
  buildCodexAdditionalContext,
  codexContextSupport,
  contextItems,
  partsHeldByRollout,
  readRollout,
  type CodexAdditionalContext,
  type CodexContextSupport,
} from "./codex-instructions"
import { buildKannaSystemInstructions } from "./harness-instructions"
import { AsyncQueue } from "./async-queue"
import type { SubagentActivityUpdate } from "./background-tasks"
import type { KannaToolHost } from "./kanna-tools"
import { createKannaMcpServer } from "./kanna-mcp"
import { LOG_PREFIX } from "../shared/branding"
import { asNumber, asRecord } from "../shared/json"
import { timestamped } from "./transcript"
import { describeProcessExit } from "./out-of-memory"
import {
  type AccountRateLimitsUpdatedNotification,
  type CollabAgentToolCallItem,
  type ContextCompactedNotification,
  type CodexError,
  type CodexModelSummary,
  type CodexRateLimitSnapshot,
  type CodexRequestId,
  type ConfigReadParams,
  type ConfigReadResponse,
  type ListMcpServerStatusParams,
  type ListMcpServerStatusResponse,
  type GetAccountRateLimitsResponse,
  type CodexSkillMetadata,
  type CodexUserInput,
  type CommandExecutionApprovalDecision,
  type CommandExecutionRequestApprovalParams,
  type CommandExecutionRequestApprovalResponse,
  type DynamicToolCallOutputContentItem,
  type DynamicToolCallResponse,
  type ErrorNotification,
  type FileChangeApprovalDecision,
  type FileChangeRequestApprovalParams,
  type FileChangeRequestApprovalResponse,
  type InitializeParams,
  type ItemCompletedNotification,
  type ItemStartedNotification,
  type JsonRpcResponse,
  type McpToolCallItem,
  type PlanDeltaNotification,
  type ServerNotification,
  type ServerRequest,
  type ModelListParams,
  type ModelListResponse,
  type SkillsListParams,
  type SkillsListResponse,
  type ThreadItem,
  type ThreadInjectItemsParams,
  type ThreadResumeParams,
  type ThreadResumeResponse,
  type ThreadForkParams,
  type ThreadForkResponse,
  type ThreadStartParams,
  type ThreadStartResponse,
  type ThreadTokenUsageUpdatedNotification,
  type ToolRequestUserInputParams,
  type ToolRequestUserInputQuestion,
  type ToolRequestUserInputResponse,
  type TurnPlanStep,
  type TurnPlanUpdatedNotification,
  type TurnCompletedNotification,
  type TurnInterruptParams,
  type TurnStartParams,
  type TurnStartResponse,
  isJsonRpcResponse,
  isServerNotification,
  isServerRequest,
} from "./codex-app-server-protocol"

interface CodexAppServerProcess {
  stdin: Writable
  stdout: Readable
  stderr: Readable
  /** Absent on test doubles. */
  pid?: number
  killed?: boolean
  kill(signal?: NodeJS.Signals | number): void
  on(event: "close", listener: (code: number | null, signal?: NodeJS.Signals | null) => void): this
  on(event: "error", listener: (error: Error) => void): this
  once(event: "close", listener: (code: number | null, signal?: NodeJS.Signals | null) => void): this
  once(event: "error", listener: (error: Error) => void): this
}

type SpawnCodexAppServer = (cwd: string, env?: Record<string, string>) => CodexAppServerProcess

interface PendingRequest<TResult> {
  method: string
  resolve: (value: TResult) => void
  reject: (error: Error) => void
}

interface PendingTurn {
  turnId: string | null
  model: string
  planMode: boolean
  skipPlanApproval: boolean
  queue: AsyncQueue<HarnessEvent>
  startedToolIds: Set<string>
  handledDynamicToolIds: Set<string>
  latestPlanExplanation: string | null
  latestPlanSteps: TurnPlanStep[]
  latestPlanText: string | null
  planTextByItemId: Map<string, string>
  todoSequence: number
  pendingWebSearchResultToolId: string | null
  /**
   * Most informative error from this turn's retry sequence, if it had one.
   * Kept so a turn that ends up failing can still name the problem — codex
   * reports the cause once, somewhere in the sequence, and the terminal
   * notification that follows can be empty.
   */
  retryCause: CodexError | null
  /** When the turn was sent: codex reports no duration, so the result's is measured from here. */
  startedAt: number
  resolved: boolean
  onToolRequest: (request: HarnessToolRequest) => Promise<unknown>
  onApprovalRequest?: (
    request:
      | {
          requestId: CodexRequestId
          kind: "command_execution"
          params: CommandExecutionRequestApprovalParams
        }
      | {
          requestId: CodexRequestId
          kind: "file_change"
          params: FileChangeRequestApprovalParams
        }
  ) => Promise<CommandExecutionApprovalDecision | FileChangeApprovalDecision>
}

/**
 * An agent the chat's thread spawned, or one of those agents spawned.
 *
 * Codex runs each as a thread of its own on the chat's connection, and sends
 * that thread's turns and items in with the chat's, told apart only by
 * `threadId`. An agent outlives the turn that spawned it: the chat's turn can
 * end while the agent works, and nothing wakes the chat when it finishes.
 */
interface SpawnedAgent {
  threadId: string
  label: string
  description?: string
  /** The `spawnAgent` call that made it, where Codex reports one. */
  toolUseId?: string
  /**
   * Its turn now in flight. This is what the agent's task row follows: the row
   * runs exactly while this is set, so it ends the way any Codex turn ends,
   * with a `turn/completed`, or with the process.
   */
  turnId: string | null
}

interface SessionContext {
  customTools?: ReturnType<typeof createKannaMcpServer>
  chatId: string
  cwd: string
  child: CodexAppServerProcess
  pendingRequests: Map<CodexRequestId, PendingRequest<unknown>>
  pendingTurn: PendingTurn | null
  sessionToken: string | null
  /** By thread id. */
  agents: Map<string, SpawnedAgent>
  /**
   * Turns in flight on threads no spawn has named yet, by thread id. The
   * spawn and the agent's first turn arrive within a few milliseconds of each
   * other, and not always in the same order.
   */
  unclaimedTurns: Map<string, string>
  /**
   * Commands and dynamic tool calls on the chat's thread that started and have
   * not completed, by item id. One can outlive its turn (a background
   * terminal), and dies with the process.
   */
  runningItems: Set<string>
  stderrLines: string[]
  closed: boolean
  /** The thread was started with the user's MCP servers off (`StartCodexSessionArgs.disablePreconfiguredMcp`). */
  disablePreconfiguredMcp: boolean
  /** What this process does with Kanna's instructions, for its Codex version. See `codex-instructions.ts`. */
  contextSupport: CodexContextSupport
  /**
   * The thread's rollout file, until its first turn here reads what the thread
   * already holds from it. Only set for a resume or fork on a Codex that would
   * send the instructions again.
   */
  heldPartsRollout: string | null
  /** Parts the resumed thread already held, which this process's Codex was never given. */
  heldParts: CodexAdditionalContext
  /** Every part the thread should hold, as of the last turn. */
  instructionParts: CodexAdditionalContext
  /** The thread was compacted since the last turn started. */
  compacted: boolean
}

function newInstructionState() {
  return {
    contextSupport: codexContextSupport(null),
    heldPartsRollout: null as string | null,
    heldParts: {} as CodexAdditionalContext,
    instructionParts: {} as CodexAdditionalContext,
    compacted: false,
  }
}

export interface StartCodexSessionArgs {
  customTools?: KannaToolHost
  /**
   * Added to the app server's environment, which its shell commands inherit:
   * the chat's `kanna <tool>` credential (kanna-tool-gateway.ts). Stable for
   * the chat, so a process kept across turns still holds a good one.
   */
  env?: Record<string, string>
  chatId: string
  cwd: string
  model: string
  serviceTier?: ServiceTier
  sessionToken: string | null
  pendingForkSessionToken?: string | null
  /** The source's last turn the fork keeps (`ChatRecord.pendingForkAt`). */
  pendingForkAt?: string | null
  /** Start the thread with only Kanna's MCP server (`AppSettingsSnapshot.disablePreconfiguredMcp`). */
  disablePreconfiguredMcp?: boolean
}

export interface StartCodexTurnArgs {
  chatId: string
  model: string
  /** The chat is a delegator, which its instructions say. */
  delegator?: boolean
  /**
   * The turn's message came from another agent, so nobody is there to approve
   * a plan. A plan-mode turn then ends with the plan as its reply.
   */
  skipPlanApproval?: boolean
  effort?: CodexReasoningEffort
  serviceTier?: ServiceTier
  content: string
  /**
   * Skills the prompt names, resolved. Each one adds a structured
   * `{type:"skill", name, path}` item to the turn input (deterministic
   * server-side injection), and one `<system-message>` failsafe listing them
   * is appended to the text item — codex silently skips skill items whose
   * path no longer matches a discovered skill, so the failsafe keeps the
   * intent visible to the model regardless.
   */
  skills?: { name: string; path: string }[]
  /** false for a prompt of Kanna's own (a title, a commit message), which has no chat to be told about. */
  instructions?: boolean
  planMode: boolean
  onToolRequest: (request: HarnessToolRequest) => Promise<unknown>
  onApprovalRequest?: PendingTurn["onApprovalRequest"]
}

export interface GenerateStructuredArgs {
  cwd: string
  prompt: string
  model?: string
  effort?: CodexReasoningEffort
  serviceTier?: ServiceTier
}

/**
 * Thread config that turns off every MCP server Codex would load on its own,
 * for "Disable pre-configured MCP servers". `mcp_servers = {}` cannot: Codex
 * merges config tables, so an empty one leaves the user's servers in place.
 * Each is turned off by name instead, where it comes from. A config.toml
 * server (any layer, project ones included) is `mcp_servers.<name>`; a
 * plugin's is `plugins.<plugin id>.mcp_servers.<name>`, which keeps the
 * plugin's skills. Naming a plugin's server under `mcp_servers` fails the
 * thread start ("invalid transport"), so only config.toml names go there.
 * `features.apps` removes ChatGPT apps (the built-in `codex_apps` server).
 * A dotted key cannot quote a segment, so a name with a dot in it is left on.
 */
export function buildCodexMcpIsolationConfig(args: {
  configServerNames: string[]
  servers: ListMcpServerStatusResponse["data"]
}): Record<string, unknown> {
  const config: Record<string, unknown> = { "features.apps": false }
  // Kanna's own server goes in under this name after; never turn it off.
  const nameable = (name: string) => name !== "kanna" && !name.includes(".")
  for (const name of args.configServerNames) {
    if (nameable(name)) config[`mcp_servers.${name}.enabled`] = false
  }
  for (const server of args.servers) {
    if (!server.pluginId || !nameable(server.name) || server.pluginId.includes(".")) continue
    config[`plugins.${server.pluginId}.mcp_servers.${server.name}.enabled`] = false
  }
  return config
}

// Long enough for the local reads behind both lists (about 300 ms measured);
// past it the thread starts with whatever was found rather than not at all.
const MCP_DISCOVERY_TIMEOUT_MS = 5_000

function codexSystemInitEntry(model: string): TranscriptEntry {
  return timestamped({
    kind: "system_init",
    provider: "codex",
    model,
    tools: ["Bash", "Write", "Edit", "WebSearch", "TodoWrite", "AskUserQuestion", "ExitPlanMode"],
    agents: ["spawnAgent", "sendInput", "resumeAgent", "wait", "closeAgent"],
    slashCommands: [],
    mcpServers: [],
  })
}

function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message
  return String(value)
}

/** The thread a notification is about, for the ones that are about one. */
function notificationThreadId(notification: ServerNotification): string | undefined {
  const threadId = (notification.params as { threadId?: unknown }).threadId
  return typeof threadId === "string" ? threadId : undefined
}

const AGENT_LABEL_LIMIT = 80

/** `/root/audit_parser` → "audit parser": the name the spawning agent gave it. */
function agentLabelFromPath(agentPath: string): string {
  const name = agentPath.split("/").filter(Boolean).pop() ?? ""
  return name.replace(/_/g, " ").trim() || "Agent"
}

function agentLabelFromPrompt(prompt: string | null | undefined): string {
  const line = prompt?.trim().split("\n")[0]?.trim() ?? ""
  if (!line) return "Agent"
  return line.length > AGENT_LABEL_LIMIT ? `${line.slice(0, AGENT_LABEL_LIMIT - 1)}…` : line
}

/**
 * The cause as one readable token. String variants pass through; object
 * variants name their single key and, when the upstream sent one, the HTTP
 * status ("responseStreamDisconnected (HTTP 502)"). Without this the exact
 * errors a retry sequence is about would read as having no cause at all.
 */
function errorDetail(error: CodexError): string {
  const info = error.codexErrorInfo
  if (typeof info === "string") return info.trim()
  if (!info || typeof info !== "object") return ""
  const [kind, data] = Object.entries(info)[0] ?? []
  if (!kind) return ""
  const status = data?.httpStatusCode
  return typeof status === "number" ? `${kind} (HTTP ${status})` : kind
}

/**
 * codex splits an error across `message` and `codexErrorInfo`, and the message
 * on its own is often just a summary. Keep both when the detail adds anything,
 * so a failed turn names the cause rather than the category.
 */
function formatCodexError(error: CodexError | null | undefined): string {
  if (!error) return ""
  const message = error.message?.trim() ?? ""
  const detail = errorDetail(error)
  if (!detail || message.includes(detail)) return message
  return message ? `${message}: ${detail}` : detail
}

/**
 * Of the errors in one retry sequence, keep the one that explains the most.
 * codex mixes a cause ("stream disconnected: unexpected EOF") in with bare
 * progress notices ("Reconnecting... 2/5") and the order isn't guaranteed —
 * the sequences in the wild open with a counter — so neither "first wins" nor
 * "last wins" reliably holds the cause. Prefer whichever carries
 * `codexErrorInfo`, and otherwise keep the first: letting a counter overwrite
 * a real cause is the exact failure this fallback exists to prevent.
 */
function preferredRetryCause(current: CodexError | null, next: CodexError): CodexError {
  if (!current) return next
  if (errorDetail(next) && !errorDetail(current)) return next
  return current
}

function parseJsonLine(line: string): unknown | null {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

function isRecoverableResumeError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase()
  if (!message.includes("thread/resume")) return false
  return ["not found", "missing thread", "no such thread", "unknown thread", "does not exist"].some((snippet) =>
    message.includes(snippet)
  )
}

const MULTI_SELECT_HINT_PATTERN = /\b(all that apply|select all|choose all|pick all|select multiple|choose multiple|pick multiple|multiple selections?|multiple choice|more than one|one or more)\b/i

function inferQuestionAllowsMultiple(question: ToolRequestUserInputQuestion): boolean {
  const combinedText = [question.header, question.question].filter(Boolean).join(" ")
  return MULTI_SELECT_HINT_PATTERN.test(combinedText)
}

function toAskUserQuestionItems(params: ToolRequestUserInputParams): AskUserQuestionItem[] {
  return params.questions.map((question) => ({
    id: question.id,
    question: question.question,
    header: question.header || undefined,
    options: question.options?.map((option) => ({
      label: option.label,
      description: option.description ?? undefined,
    })),
    multiSelect: inferQuestionAllowsMultiple(question),
  }))
}

function toToolRequestUserInputResponse(raw: unknown, questions: ToolRequestUserInputParams["questions"]): ToolRequestUserInputResponse {
  const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : {}
  const answersValue = record.answers
  const value = answersValue && typeof answersValue === "object" && !Array.isArray(answersValue)
    ? answersValue as Record<string, unknown>
    : record
  const answers = Object.fromEntries(
    questions.map((question) => {
      const rawAnswer = value[question.id] ?? value[question.question]
      if (Array.isArray(rawAnswer)) {
        return [question.id, { answers: rawAnswer.map((entry) => String(entry)) }]
      }
      if (typeof rawAnswer === "string") {
        return [question.id, { answers: [rawAnswer] }]
      }
      if (rawAnswer && typeof rawAnswer === "object" && Array.isArray((rawAnswer as { answers?: unknown }).answers)) {
        return [question.id, { answers: ((rawAnswer as { answers: unknown[] }).answers).map((entry) => String(entry)) }]
      }
      return [question.id, { answers: [] }]
    })
  )
  return { answers }
}

function contentFromMcpResult(item: McpToolCallItem): unknown {
  if (item.error?.message) {
    return { error: item.error.message }
  }
  return item.result?.structuredContent ?? item.result?.content ?? null
}

function normalizeCodexTokenUsage(
  notification: ThreadTokenUsageUpdatedNotification,
): ContextWindowUsageSnapshot | null {
  const usage = notification.tokenUsage
  const totalUsage = usage.total_token_usage ?? usage.total
  const lastUsage = usage.last_token_usage ?? usage.last

  const totalProcessedTokens = asNumber(totalUsage?.total_tokens) ?? asNumber(totalUsage?.totalTokens)
  const usedTokens = asNumber(lastUsage?.total_tokens) ?? asNumber(lastUsage?.totalTokens) ?? totalProcessedTokens
  if (usedTokens === undefined || usedTokens <= 0) {
    return null
  }

  const inputTokens = asNumber(lastUsage?.input_tokens) ?? asNumber(lastUsage?.inputTokens)
  const cachedInputTokens = asNumber(lastUsage?.cached_input_tokens) ?? asNumber(lastUsage?.cachedInputTokens)
  const outputTokens = asNumber(lastUsage?.output_tokens) ?? asNumber(lastUsage?.outputTokens)
  const reasoningOutputTokens =
    asNumber(lastUsage?.reasoning_output_tokens) ?? asNumber(lastUsage?.reasoningOutputTokens)
  const maxTokens = asNumber(usage.model_context_window) ?? asNumber(usage.modelContextWindow)

  return {
    usedTokens,
    ...(totalProcessedTokens !== undefined && totalProcessedTokens > usedTokens ? { totalProcessedTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(inputTokens !== undefined ? { lastInputTokens: inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { lastCachedInputTokens: cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { lastOutputTokens: outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { lastReasoningOutputTokens: reasoningOutputTokens } : {}),
    lastUsedTokens: usedTokens,
    compactsAutomatically: true,
  }
}

function todoStatus(status: TurnPlanStep["status"]): TodoItem["status"] {
  if (status === "completed") return "completed"
  if (status === "inProgress") return "in_progress"
  return "pending"
}

function planStepsToTodos(steps: TurnPlanStep[]): TodoItem[] {
  return steps.map((step) => ({
    content: step.step,
    status: todoStatus(step.status),
    activeForm: step.step,
  }))
}

function renderPlanMarkdownFromSteps(steps: TurnPlanStep[]): string {
  return steps.map((step) => {
    const checkbox = step.status === "completed" ? "[x]" : "[ ]"
    return `- ${checkbox} ${step.step}`
  }).join("\n")
}

function dynamicContentToText(contentItems: DynamicToolCallOutputContentItem[] | null | undefined): string {
  if (!contentItems?.length) return ""
  return contentItems
    .map((item) => item.type === "inputText" ? item.text ?? "" : item.imageUrl ?? "")
    .filter(Boolean)
    .join("\n")
}

function dynamicToolPayload(value: Record<string, unknown> | unknown[] | string | number | boolean | null | undefined): Record<string, unknown> {
  const record = asRecord(value)
  if (record) return record
  return { value }
}

function webSearchQuery(item: Extract<ThreadItem, { type: "webSearch" }>): string {
  return item.query || item.action?.query || item.action?.queries?.find((query) => typeof query === "string") || ""
}

function genericDynamicToolCall(toolId: string, toolName: string, input: Record<string, unknown>): TranscriptEntry {
  return timestamped({
    kind: "tool_call",
    tool: {
      kind: "tool",
      toolKind: "unknown_tool",
      toolName,
      toolId,
      input: {
        payload: input,
      },
      rawInput: input,
    },
  })
}

function collabToolCall(item: CollabAgentToolCallItem): TranscriptEntry {
  return timestamped({
    kind: "tool_call",
    tool: {
      kind: "tool",
      toolKind: "subagent_task",
      toolName: "Task",
      toolId: item.id,
      input: {
        subagentType: item.tool,
        ...(typeof item.prompt === "string" ? { prompt: item.prompt } : {}),
      },
      rawInput: item as unknown as Record<string, unknown>,
    },
  })
}

function todoToolCall(toolId: string, steps: TurnPlanStep[]): TranscriptEntry {
  return timestamped({
    kind: "tool_call",
    tool: {
      kind: "tool",
      toolKind: "todo_write",
      toolName: "TodoWrite",
      toolId,
      input: {
        todos: planStepsToTodos(steps),
      },
      rawInput: {
        plan: steps,
      },
    },
  })
}

function fileChangeKind(
  kind: "add" | "delete" | "update" | { type: "add" | "delete" | "update"; move_path?: string | null }
): { type: "add" | "delete" | "update"; movePath?: string | null } {
  if (typeof kind === "string") {
    return { type: kind }
  }
  return {
    type: kind.type,
    movePath: kind.move_path ?? null,
  }
}

function fileChangeToolId(itemId: string, index: number, totalChanges: number): string {
  if (totalChanges === 1) {
    return itemId
  }
  return `${itemId}:change:${index}`
}

function fileChangePayload(
  item: Extract<ThreadItem, { type: "fileChange" }>,
  change: Extract<ThreadItem, { type: "fileChange" }>["changes"][number]
): Record<string, unknown> {
  return {
    ...item,
    changes: [change],
  } as unknown as Record<string, unknown>
}

function parseUnifiedDiff(diff: string): { oldString: string; newString: string } {
  const oldLines: string[] = []
  const newLines: string[] = []

  for (const line of diff.split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith("@@") || line.startsWith("---") || line.startsWith("+++")) continue
    if (line === "\\ No newline at end of file") continue

    const prefix = line[0]
    const content = line.slice(1)

    if (prefix === " ") {
      oldLines.push(content)
      newLines.push(content)
      continue
    }
    if (prefix === "-") {
      oldLines.push(content)
      continue
    }
    if (prefix === "+") {
      newLines.push(content)
    }
  }

  return {
    oldString: oldLines.join("\n"),
    newString: newLines.join("\n"),
  }
}

function isUnifiedDiff(diff: string) {
  return diff.includes("@@")
    || diff.startsWith("---")
    || diff.startsWith("+++")
    || diff.split(/\r?\n/).some((line) => (
      line.startsWith("+")
      || line.startsWith("-")
      || line.startsWith(" ")
      || line === "\\ No newline at end of file"
    ))
}

function fileChangeToToolCalls(item: Extract<ThreadItem, { type: "fileChange" }>): TranscriptEntry[] {
  return item.changes.map((change, index) => {
    const payload = fileChangePayload(item, change)
    const toolId = fileChangeToolId(item.id, index, item.changes.length)
    const normalizedKind = fileChangeKind(change.kind)

    if (normalizedKind.movePath) {
      return timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "unknown_tool",
          toolName: "FileChange",
          toolId,
          input: {
            payload,
          },
          rawInput: payload,
        },
      })
    }

    if (typeof change.diff === "string") {
      const diffIsUnified = isUnifiedDiff(change.diff)
      const { oldString, newString } = diffIsUnified
        ? parseUnifiedDiff(change.diff)
        : { oldString: change.diff, newString: change.diff }

      if (normalizedKind.type === "add") {
        return timestamped({
          kind: "tool_call",
          tool: {
            kind: "tool",
            toolKind: "write_file",
            toolName: "Write",
            toolId,
            input: {
              filePath: change.path,
              content: newString,
            },
            rawInput: payload,
          },
        })
      }

      if (normalizedKind.type === "update") {
        if (!diffIsUnified) {
          return timestamped({
            kind: "tool_call",
            tool: {
              kind: "tool",
              toolKind: "unknown_tool",
              toolName: "FileChange",
              toolId,
              input: {
                payload,
              },
              rawInput: payload,
            },
          })
        }

        return timestamped({
          kind: "tool_call",
          tool: {
            kind: "tool",
            toolKind: "edit_file",
            toolName: "Edit",
            toolId,
            input: {
              filePath: change.path,
              oldString,
              newString,
            },
            rawInput: payload,
          },
        })
      }

      if (normalizedKind.type === "delete") {
        return timestamped({
          kind: "tool_call",
          tool: {
            kind: "tool",
            toolKind: "delete_file",
            toolName: "Delete",
            toolId,
            input: {
              filePath: change.path,
              content: oldString,
            },
            rawInput: payload,
          },
        })
      }
    }

    return timestamped({
      kind: "tool_call",
      tool: {
        kind: "tool",
        toolKind: "unknown_tool",
        toolName: "FileChange",
        toolId,
        input: {
          payload,
        },
        rawInput: payload,
      },
    })
  })
}

function fileChangeToToolResults(item: Extract<ThreadItem, { type: "fileChange" }>): TranscriptEntry[] {
  return item.changes.map((change, index) => timestamped({
    kind: "tool_result",
    toolId: fileChangeToolId(item.id, index, item.changes.length),
    content: fileChangePayload(item, change),
    isError: item.status === "failed" || item.status === "declined",
  }))
}

function itemToToolCalls(item: ThreadItem): TranscriptEntry[] {
  switch (item.type) {
    case "dynamicToolCall":
      return [genericDynamicToolCall(item.id, item.tool, dynamicToolPayload(item.arguments))]
    case "collabAgentToolCall":
      return [collabToolCall(item)]
    case "commandExecution":
      return [timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "bash",
          toolName: "Bash",
          toolId: item.id,
          input: {
            command: item.command,
          },
          rawInput: item,
        },
      })]
    case "webSearch":
      return [timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "web_search",
          toolName: "WebSearch",
          toolId: item.id,
          input: {
            query: webSearchQuery(item),
          },
          rawInput: item,
        },
      })]
    case "mcpToolCall":
      return [timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "mcp_generic",
          toolName: `mcp__${item.server}__${item.tool}`,
          toolId: item.id,
          input: {
            server: item.server,
            tool: item.tool,
            payload: item.arguments ?? {},
          },
          rawInput: item.arguments ?? {},
        },
      })]
    case "fileChange":
      return fileChangeToToolCalls(item)
    case "plan":
      return []
    case "error":
      return [timestamped({
        kind: "tool_call",
        tool: {
          kind: "tool",
          toolKind: "unknown_tool",
          toolName: "Error",
          toolId: item.id,
          input: {
            payload: item as unknown as Record<string, unknown>,
          },
          rawInput: item as unknown as Record<string, unknown>,
        },
      })]
    default:
      return []
  }
}

function itemToToolResults(item: ThreadItem): TranscriptEntry[] {
  switch (item.type) {
    case "dynamicToolCall":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: dynamicContentToText(item.contentItems) || item,
        isError: item.status === "failed" || item.success === false,
      })]
    case "collabAgentToolCall":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: item,
        isError: item.status === "failed",
      })]
    case "commandExecution":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: item.aggregatedOutput ?? item,
        isError: (typeof item.exitCode === "number" && item.exitCode !== 0) || item.status === "failed" || item.status === "declined",
      })]
    case "webSearch":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: item,
      })]
    case "mcpToolCall":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: contentFromMcpResult(item),
        isError: item.status === "failed",
      })]
    case "fileChange":
      return fileChangeToToolResults(item)
    case "plan":
      return []
    case "error":
      return [timestamped({
        kind: "tool_result",
        toolId: item.id,
        content: item.message,
        isError: true,
      })]
    default:
      return []
  }
}

export class CodexAppServerManager {
  private readonly sessions = new Map<string, SessionContext>()
  private readonly spawnProcess: SpawnCodexAppServer
  private onRateLimits: ((snapshot: CodexRateLimitSnapshot) => void) | null = null
  private onTaskActivity: ((chatId: string, update: SubagentActivityUpdate) => void) | null = null
  private onProviderActivity: ((chatId: string) => void) | null = null

  constructor(args: { spawnProcess?: SpawnCodexAppServer } = {}) {
    this.spawnProcess = args.spawnProcess ?? ((cwd, env) =>
      spawn("codex", ["app-server"], {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...env },
      }) as unknown as CodexAppServerProcess)
  }

  /** Register a sink for pushed `account/rateLimits/updated` notifications. */
  setRateLimitsListener(listener: ((snapshot: CodexRateLimitSnapshot) => void) | null) {
    this.onRateLimits = listener
  }

  /**
   * Register a sink for the agents a chat's thread spawns: a `started` each
   * time one begins a turn, a `stopped` when that turn ends. They come this
   * way and not on a turn's stream because an agent outlives the turn that
   * spawned it, and that turn's stream closes with the turn.
   */
  setTaskActivityListener(listener: ((chatId: string, update: SubagentActivityUpdate) => void) | null) {
    this.onTaskActivity = listener
  }

  /**
   * Register a sink called for every notification a chat's process sends.
   * The idle close counts silence from the last one (`AgentCoordinator.closeIdleSession`).
   */
  setProviderActivityListener(listener: ((chatId: string) => void) | null) {
    this.onProviderActivity = listener
  }

  /**
   * Work still running in the chat's process that its end would kill, after
   * the turn that started it: an agent it spawned, mid-turn, and a command or
   * dynamic tool call started and not finished. T3 Code's
   * `CodexAdapterV2.hasPendingBackgroundWork`, which the idle close asks.
   */
  hasPendingBackgroundWork(chatId: string) {
    const context = this.sessions.get(chatId)
    if (!context || context.closed) return false
    if (context.runningItems.size > 0 || context.unclaimedTurns.size > 0) return true
    for (const agent of context.agents.values()) {
      if (agent.turnId !== null) return true
    }
    return false
  }

  /**
   * Read account rate limits on demand. Reuses a live session's app-server
   * process when one exists; otherwise spawns a short-lived probe process and
   * tears it down. Returns null only when Codex is unusable (binary missing).
   * Throws on protocol errors (e.g. API-key auth → "chatgpt auth required").
   */
  async readAccountRateLimits(probeCwd: string): Promise<GetAccountRateLimitsResponse | null> {
    for (const context of this.sessions.values()) {
      if (context.closed) continue
      return await this.sendRequest<GetAccountRateLimitsResponse>(
        context,
        "account/rateLimits/read",
        {},
      )
    }
    return await this.probeAccountRateLimits(probeCwd)
  }

  private async probeAccountRateLimits(cwd: string): Promise<GetAccountRateLimitsResponse | null> {
    return await this.withProbe(cwd, (context) =>
      this.sendRequest<GetAccountRateLimitsResponse>(context, "account/rateLimits/read", {}))
  }

  /**
   * The models the signed-in account can run, from `model/list`. Reuses the
   * newest live app-server process when one exists, since an older one may
   * predate a Codex upgrade and list stale models (startSession re-adds a
   * chat's entry, so map order is age order); otherwise spawns a
   * short-lived probe. Hidden rows (internal models the picker should not
   * show) are left out. Returns null only when Codex is unusable (binary
   * missing). Throws on protocol errors, including "method not found" from a
   * codex older than model/list — callers keep the static catalog then.
   */
  async listModels(probeCwd: string): Promise<CodexModelSummary[] | null> {
    const contexts = Array.from(this.sessions.values())
    for (let index = contexts.length - 1; index >= 0; index -= 1) {
      if (contexts[index].closed) continue
      return await this.requestModelList(contexts[index])
    }
    return await this.withProbe(probeCwd, (context) => this.requestModelList(context))
  }

  private async requestModelList(context: SessionContext): Promise<CodexModelSummary[]> {
    const models: CodexModelSummary[] = []
    let cursor: string | null | undefined
    do {
      const response = await this.sendRequest<ModelListResponse>(
        context,
        "model/list",
        (cursor ? { cursor } : {}) satisfies ModelListParams,
      )
      models.push(...(response.data ?? []).filter((model) => !model.hidden))
      cursor = response.nextCursor
    } while (cursor)
    return models
  }

  /**
   * Run one request against a throwaway app-server process: spawn,
   * handshake, `run`, then kill. Account-level reads (rate limits, the model
   * list) use this when no chat has a live process to piggyback on.
   */
  private async withProbe<T>(cwd: string, run: (context: SessionContext) => Promise<T>): Promise<T | null> {
    let child: CodexAppServerProcess
    try {
      child = this.spawnProcess(cwd)
    } catch {
      return null
    }
    const context: SessionContext = {
      chatId: `probe-${randomUUID()}`,
      cwd,
      child,
      pendingRequests: new Map(),
      pendingTurn: null,
      sessionToken: null,
      agents: new Map(),
      unclaimedTurns: new Map(),
      runningItems: new Set(),
      stderrLines: [],
      closed: false,
      disablePreconfiguredMcp: false,
      ...newInstructionState(),
    }
    this.attachListeners(context)
    try {
      await this.sendRequest(context, "initialize", {
        clientInfo: { name: "kanna_desktop", title: "Kanna", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      } satisfies InitializeParams)
      this.writeMessage(context, { method: "initialized" })
      return await run(context)
    } finally {
      context.closed = true
      try {
        child.kill("SIGKILL")
      } catch {
        // ignore
      }
    }
  }

  async startSession(args: StartCodexSessionArgs) {
    const existing = this.sessions.get(args.chatId)
    const disablePreconfiguredMcp = Boolean(args.disablePreconfiguredMcp)
    // A thread's MCP servers are fixed when it starts, so a flip of the
    // setting restarts the process; the new one resumes the same thread.
    if (
      existing
      && !existing.closed
      && existing.cwd === args.cwd
      && existing.disablePreconfiguredMcp === disablePreconfiguredMcp
      && !args.pendingForkSessionToken
    ) {
      return
    }

    if (existing) {
      this.stopSession(args.chatId)
    }

    const child = this.spawnProcess(args.cwd, args.env)
    const customTools = args.customTools ? createKannaMcpServer(args.customTools) : undefined
    const context: SessionContext = {
      customTools,
      chatId: args.chatId,
      cwd: args.cwd,
      child,
      pendingRequests: new Map(),
      pendingTurn: null,
      sessionToken: null,
      agents: new Map(),
      unclaimedTurns: new Map(),
      runningItems: new Set(),
      stderrLines: [],
      closed: false,
      disablePreconfiguredMcp,
      ...newInstructionState(),
    }
    this.sessions.set(args.chatId, context)
    this.attachListeners(context)

    try {
      const initialized = await this.sendRequest<{ userAgent?: string } | null>(context, "initialize", {
        clientInfo: {
          name: "kanna_desktop",
          title: "Kanna",
          version: "0.1.0",
        },
        capabilities: {
          experimentalApi: true,
        },
      } satisfies InitializeParams)
      context.contextSupport = codexContextSupport(initialized?.userAgent)
      this.writeMessage(context, {
        method: "initialized",
      })

      const isolationConfig = disablePreconfiguredMcp
        ? await this.discoverMcpIsolationConfig(context)
        : {}
      // Resume and fork accept MCP config, but this CLI only accepts dynamic tools on thread/start.
      const mcpConfig = {
        ...isolationConfig,
        ...(customTools ? {
          "mcp_servers.kanna": {
            url: customTools.url,
            http_headers: customTools.headers,
            tool_timeout_sec: 86400,
          },
        } : {}),
      }
      const toolConfig = Object.keys(mcpConfig).length > 0 ? { config: mcpConfig } : {}
      // Standard speed is an explicit null. An omitted tier inherits the
      // user's config.toml (`service_tier = "priority"` runs fast while the
      // UI shows "Standard"), and on turn/start it keeps the thread's tier, so
      // turning fast mode off mid-chat would never take effect.
      const serviceTier = args.serviceTier ?? null
      const threadParams = {
        model: args.model,
        cwd: args.cwd,
        serviceTier,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        experimentalRawEvents: false,
        persistExtendedHistory: false,
        ...toolConfig,
      } satisfies ThreadStartParams

      let response: ThreadStartResponse | ThreadResumeResponse | ThreadForkResponse
      // Set when a requested resume failed recoverably and we started a fresh
      // thread instead — the caller surfaces this as a "Conversation Restored"
      // boundary so the silent context loss becomes visible.
      let resumeFellBack = false
      if (args.pendingForkSessionToken) {
        response = await this.sendRequest<ThreadForkResponse>(context, "thread/fork", {
          threadId: args.pendingForkSessionToken,
          model: args.model,
          cwd: args.cwd,
          serviceTier,
          approvalPolicy: "never",
          sandbox: "danger-full-access",
          persistExtendedHistory: false,
          // Cut at the turn the fork's transcript ends on: the source may
          // have run more turns since the fork was made.
          ...(args.pendingForkAt ? { lastTurnId: args.pendingForkAt } : {}),
          ...toolConfig,
        } satisfies ThreadForkParams)
      } else if (args.sessionToken) {
        try {
          response = await this.sendRequest<ThreadResumeResponse>(context, "thread/resume", {
            threadId: args.sessionToken,
            model: args.model,
            cwd: args.cwd,
            serviceTier,
            approvalPolicy: "never",
            sandbox: "danger-full-access",
            persistExtendedHistory: false,
            ...toolConfig,
          } satisfies ThreadResumeParams)
        } catch (error) {
          if (!isRecoverableResumeError(error)) {
            this.stopSession(args.chatId)
            throw error
          }
          response = await this.sendRequest<ThreadStartResponse>(context, "thread/start", threadParams)
          resumeFellBack = true
        }
      } else {
        response = await this.sendRequest<ThreadStartResponse>(context, "thread/start", threadParams)
      }

      context.sessionToken = response.thread.id
      const continues = Boolean(args.pendingForkSessionToken || args.sessionToken) && !resumeFellBack
      if (continues && !context.contextSupport.rememberedOnResume) context.heldPartsRollout = response.thread.path ?? null
      return { sessionToken: context.sessionToken, resumeFellBack }
    } catch (error) {
      this.stopSession(args.chatId)
      throw error
    }
  }

  /**
   * Kanna's instructions for the next turn, as this Codex takes them. Also
   * puts back what a compaction dropped: before the turn rather than after the
   * one that compacted, since a chat may never have another.
   */
  private async turnInstructions(context: SessionContext, agentId: string, delegator: boolean | undefined): Promise<{
    developerInstructions: string | null
    additionalContext?: CodexAdditionalContext
  }> {
    const { contextSupport: support } = context
    if (!support.accepted) return { developerInstructions: buildKannaSystemInstructions(agentId, { delegator }) }

    if (context.compacted) {
      context.compacted = false
      const lost = Object.fromEntries(Object.entries(context.instructionParts)
        .filter(([key]) => !support.keptByCompaction || context.heldParts[key]))
      if (Object.keys(lost).length > 0 && context.sessionToken) {
        await this.sendRequest(context, "thread/inject_items", {
          threadId: context.sessionToken,
          items: contextItems(lost),
        } satisfies ThreadInjectItemsParams).catch((error) => {
          console.warn(LOG_PREFIX, "Could not put Kanna's instructions back after a Codex compaction", error)
        })
      }
    }

    const parts = buildCodexAdditionalContext(agentId, { delegator })
    if (context.heldPartsRollout) {
      const rollout = await readRollout(context.heldPartsRollout)
      context.heldPartsRollout = null
      for (const key of partsHeldByRollout(rollout, parts)) context.heldParts[key] = parts[key]!
    }
    // Left out for as long as the value stands. A changed one is sent, and is
    // from then on Codex's to remember.
    for (const key of Object.keys(context.heldParts)) {
      if (parts[key]?.value !== context.heldParts[key]!.value) delete context.heldParts[key]
    }
    context.instructionParts = parts
    return {
      developerInstructions: null,
      additionalContext: Object.fromEntries(Object.entries(parts).filter(([key]) => !context.heldParts[key])),
    }
  }

  async startTurn(args: StartCodexTurnArgs): Promise<HarnessTurn> {
    const context = this.requireSession(args.chatId)
    if (context.pendingTurn) {
      throw new Error("Codex turn is already running")
    }

    const queue = new AsyncQueue<HarnessEvent>()
    if (context.sessionToken) {
      queue.push({ type: "session_token", sessionToken: context.sessionToken })
    }
    queue.push({ type: "transcript", entry: codexSystemInitEntry(args.model) })

    const pendingTurn: PendingTurn = {
      turnId: null,
      model: args.model,
      planMode: args.planMode,
      skipPlanApproval: Boolean(args.skipPlanApproval),
      queue,
      startedToolIds: new Set(),
      handledDynamicToolIds: new Set(),
      latestPlanExplanation: null,
      latestPlanSteps: [],
      latestPlanText: null,
      planTextByItemId: new Map(),
      todoSequence: 0,
      pendingWebSearchResultToolId: null,
      retryCause: null,
      startedAt: Date.now(),
      resolved: false,
      onToolRequest: args.onToolRequest,
      onApprovalRequest: args.onApprovalRequest,
    }
    context.pendingTurn = pendingTurn

    try {
      const input: CodexUserInput[] = [
        {
          type: "text",
          text: args.skills?.length
            ? appendSystemMessageBlock(args.content, buildSkillSystemMessage(args.skills))
            : args.content,
          text_elements: [],
        },
      ]
      for (const skill of args.skills ?? []) {
        input.push({ type: "skill", name: skill.name, path: skill.path })
      }
      const instructions = args.instructions === false
        ? { developerInstructions: null }
        : await this.turnInstructions(context, buildKannaAgentId("codex", args.model), args.delegator)
      const response = await this.sendRequest<TurnStartResponse>(context, "turn/start", {
        threadId: context.sessionToken ?? "",
        input,
        approvalPolicy: "never",
        model: args.model,
        effort: args.effort,
        // null, not omitted: see startSession.
        serviceTier: args.serviceTier ?? null,
        collaborationMode: {
          mode: args.planMode ? "plan" : "default",
          settings: {
            model: args.model,
            reasoning_effort: args.effort ?? null,
            // null is Codex's own text for the mode. Anything else replaces it,
            // plan mode's included, and is dropped for most models in default mode.
            developer_instructions: instructions.developerInstructions,
          },
        },
        ...(instructions.additionalContext ? { additionalContext: instructions.additionalContext } : {}),
      } satisfies TurnStartParams)
      if (context.pendingTurn) {
        context.pendingTurn.turnId = response.turn.id
      } else {
        pendingTurn.turnId = response.turn.id
      }
    } catch (error) {
      context.pendingTurn = null
      queue.finish()
      throw error
    }

    return {
      provider: "codex",
      stream: queue,
      interrupt: async () => {
        const pendingTurn = context.pendingTurn
        if (!pendingTurn) return

        context.pendingTurn = null
        pendingTurn.resolved = true
        pendingTurn.queue.finish()

        if (!pendingTurn.turnId || !context.sessionToken) return

        await this.sendRequest(context, "turn/interrupt", {
          threadId: context.sessionToken,
          turnId: pendingTurn.turnId,
        } satisfies TurnInterruptParams)
      },
      close: () => {},
    }
  }

  /**
   * Enumerate agent skills via `skills/list` on the chat's live app-server
   * process. Returns null when there is no running process for the chat or the
   * codex binary predates skills/list (< 0.73, "method not found") — callers
   * fall back to Kanna's filesystem scan of the same discovery roots.
   */
  async listSkills(args: { chatId: string; cwd: string }): Promise<CodexSkillMetadata[] | null> {
    const context = this.sessions.get(args.chatId)
    if (!context || context.closed) return null
    try {
      const response = await this.sendRequest<SkillsListResponse>(context, "skills/list", {
        cwds: [args.cwd],
      } satisfies SkillsListParams)
      const skills = (response.data ?? []).flatMap((entry) => entry.skills ?? [])
      // Disabled skills fail structured resolution server-side (silently), so
      // they never belong in the invocation menu.
      return skills.filter((skill) => skill.enabled)
    } catch {
      return null
    }
  }

  async generateStructured(args: GenerateStructuredArgs): Promise<string | null> {
    const chatId = `quick-${randomUUID()}`
    let turn: HarnessTurn | null = null
    let assistantText = ""
    let resultText = ""

    try {
      await this.startSession({
        chatId,
        cwd: args.cwd,
        model: args.model ?? "gpt-5.5",
        serviceTier: args.serviceTier ?? "fast",
        sessionToken: null,
      })

      turn = await this.startTurn({
        chatId,
        model: args.model ?? "gpt-5.5",
        effort: args.effort,
        serviceTier: args.serviceTier ?? "fast",
        content: args.prompt,
        instructions: false,
        planMode: false,
        onToolRequest: async () => ({}),
      })

      for await (const event of turn.stream) {
        if (event.type !== "transcript" || !event.entry) continue
        if (event.entry.kind === "assistant_text") {
          assistantText += assistantText ? `\n${event.entry.text}` : event.entry.text
        }
        if (event.entry.kind === "result" && !event.entry.isError && event.entry.result.trim()) {
          resultText = event.entry.result
        }
      }

      const candidate = assistantText.trim() || resultText.trim()
      return candidate || null
    } finally {
      turn?.close()
      this.stopSession(chatId)
    }
  }

  /**
   * Stops one spawned agent's turn, as a turn of the chat's own is stopped.
   * Its end comes back as a `turn/completed`, which is what closes its row.
   * False when the chat has no such agent running.
   */
  async stopAgent(chatId: string, agentThreadId: string) {
    const context = this.sessions.get(chatId)
    const agent = context?.agents.get(agentThreadId)
    if (!context || context.closed || !agent?.turnId) return false
    await this.sendRequest(context, "turn/interrupt", {
      threadId: agent.threadId,
      turnId: agent.turnId,
    } satisfies TurnInterruptParams)
    return true
  }

  /**
   * Stops every agent a chat has running. Codex leaves them going when the
   * turn that spawned them is interrupted, so stopping the chat has to ask.
   */
  async stopAgents(chatId: string) {
    const running = [...(this.sessions.get(chatId)?.agents.values() ?? [])].filter((agent) => agent.turnId !== null)
    await Promise.allSettled(running.map((agent) => this.stopAgent(chatId, agent.threadId)))
  }

  stopSession(chatId: string) {
    const context = this.sessions.get(chatId)
    if (!context) return
    this.failContext(context, "Codex session closed")
    context.pendingTurn?.queue.finish()
    this.sessions.delete(chatId)
    try {
      context.child.kill("SIGKILL")
    } catch {
      // ignore kill failures
    }
  }

  stopAll() {
    for (const chatId of this.sessions.keys()) {
      this.stopSession(chatId)
    }
  }

  private requireSession(chatId: string) {
    const context = this.sessions.get(chatId)
    if (!context || context.closed) {
      throw new Error("Codex session not started")
    }
    return context
  }

  private attachListeners(context: SessionContext) {
    const lines = createInterface({ input: context.child.stdout })
    void (async () => {
      for await (const line of lines) {
        const parsed = parseJsonLine(line)
        if (!parsed) continue

        if (isJsonRpcResponse(parsed)) {
          this.handleResponse(context, parsed)
          continue
        }

        if (isServerRequest(parsed)) {
          void this.handleServerRequest(context, parsed)
          continue
        }

        if (isServerNotification(parsed)) {
          void this.handleNotification(context, parsed)
        }
      }
    })()

    const stderr = createInterface({ input: context.child.stderr })
    void (async () => {
      for await (const line of stderr) {
        if (line.trim()) {
          context.stderrLines = [line.trim().slice(-8192)]
        }
      }
    })()

    context.child.on("error", (error) => {
      this.failContext(context, error.message)
    })

    context.child.on("close", (code, signal) => {
      if (context.closed) return
      queueMicrotask(() => {
        if (context.closed) return
        // A signal leads, so an out-of-memory kill reads as one (`isKilledBySigkill`).
        const message = signal
          ? describeProcessExit("Codex app-server", code, signal ?? null, context.stderrLines.at(-1))
          : context.stderrLines.at(-1) || `Codex app-server exited with code ${code ?? 1}`
        this.failContext(context, message)
      })
    })
  }

  private handleResponse(context: SessionContext, response: JsonRpcResponse) {
    const pending = context.pendingRequests.get(response.id)
    if (!pending) return
    context.pendingRequests.delete(response.id)
    if (response.error) {
      pending.reject(new Error(`${pending.method} failed: ${response.error.message ?? "Unknown error"}`))
      return
    }
    pending.resolve(response.result)
  }

  private async handleServerRequest(context: SessionContext, request: ServerRequest) {
    const pendingTurn = context.pendingTurn
    if (!pendingTurn) {
      this.writeMessage(context, {
        id: request.id,
        error: {
          message: "No active turn",
        },
      })
      return
    }

    if (request.method === "item/tool/requestUserInput") {
      const questions = toAskUserQuestionItems(request.params)
      const toolId = request.params.itemId
      const toolRequest: HarnessToolRequest = {
        tool: {
          kind: "tool",
          toolKind: "ask_user_question",
          toolName: "AskUserQuestion",
          toolId,
          input: { questions },
          rawInput: {
            questions: request.params.questions,
          },
        },
      }
      pendingTurn.queue.push({
        type: "transcript",
        entry: timestamped({
          kind: "tool_call",
          tool: toolRequest.tool,
        }),
      })

      let result: unknown
      try {
        result = await pendingTurn.onToolRequest(toolRequest)
      } catch (error) {
        // Refused (`requestToolInput`, as in a turn another chat started).
        // Codex has no way to fail this tool with a message: an error answer
        // reaches the model as empty answers (`on_request_user_input_response`
        // in codex-rs app-server). So the refusal goes back as the answer to
        // each question, which the model does read.
        const message = error instanceof Error ? error.message : String(error)
        result = Object.fromEntries(request.params.questions.map((question) => [question.id, [message]]))
      }
      this.writeMessage(context, {
        id: request.id,
        result: toToolRequestUserInputResponse(result, request.params.questions),
      })
      return
    }

    if (request.method === "item/tool/call") {
      pendingTurn.handledDynamicToolIds.add(request.params.callId)
      if (request.params.tool === "update_plan") {
        const args = asRecord(request.params.arguments)
        const plan = Array.isArray(args?.plan) ? args.plan : []
        const steps: TurnPlanStep[] = plan
          .map((entry) => asRecord(entry))
          .filter((entry): entry is Record<string, unknown> => Boolean(entry))
          .map((entry) => {
            const status: TurnPlanStep["status"] =
              entry.status === "completed"
                ? "completed"
                : entry.status === "inProgress" || entry.status === "in_progress"
                  ? "inProgress"
                  : "pending"
            return {
              step: typeof entry.step === "string" ? entry.step : "",
              status,
            }
          })
          .filter((step) => step.step.length > 0)

        if (steps.length > 0) {
          pendingTurn.latestPlanSteps = steps
          pendingTurn.latestPlanExplanation = typeof args?.explanation === "string" ? args.explanation : pendingTurn.latestPlanExplanation
          pendingTurn.queue.push({
            type: "transcript",
            entry: todoToolCall(request.params.callId, steps),
          })
          pendingTurn.queue.push({
            type: "transcript",
            entry: timestamped({
              kind: "tool_result",
              toolId: request.params.callId,
              content: "",
            }),
          })
        }

        this.writeMessage(context, {
          id: request.id,
          result: {
            contentItems: [],
            success: true,
          } satisfies DynamicToolCallResponse,
        })
        return
      }

      const payload = dynamicToolPayload(request.params.arguments)
      pendingTurn.queue.push({
        type: "transcript",
        entry: genericDynamicToolCall(request.params.callId, request.params.tool, payload),
      })
      const errorMessage = `Unsupported dynamic tool call: ${request.params.tool}`
      pendingTurn.queue.push({
        type: "transcript",
        entry: timestamped({
          kind: "tool_result",
          toolId: request.params.callId,
          content: errorMessage,
          isError: true,
        }),
      })
      this.writeMessage(context, {
        id: request.id,
        result: {
          contentItems: [{ type: "inputText", text: errorMessage }],
          success: false,
        } satisfies DynamicToolCallResponse,
      })
      return
    }

    if (request.method === "item/commandExecution/requestApproval") {
      const decision = await pendingTurn.onApprovalRequest?.({
        requestId: request.id,
        kind: "command_execution",
        params: request.params,
      }) ?? "decline"
      this.writeMessage(context, {
        id: request.id,
        result: {
          decision,
        } satisfies CommandExecutionRequestApprovalResponse,
      })
      return
    }

    const decision = await pendingTurn.onApprovalRequest?.({
      requestId: request.id,
      kind: "file_change",
      params: request.params,
    }) ?? "decline"
    this.writeMessage(context, {
      id: request.id,
      result: {
        decision,
      } satisfies FileChangeRequestApprovalResponse,
    })
  }

  private async handleNotification(context: SessionContext, notification: ServerNotification) {
    if (notification.method === "thread/started") {
      // A spawned agent's thread is not a new thread for the chat. Taking its
      // id would send the chat's next turn to the agent.
      const thread = notification.params.thread
      if (thread.parentThreadId || context.agents.has(thread.id)) return
      context.sessionToken = notification.params.thread.id
      if (context.pendingTurn) {
        context.pendingTurn.queue.push({
          type: "session_token",
          sessionToken: notification.params.thread.id,
        })
      }
      return
    }

    // Account rate limits arrive independent of any active turn.
    if (notification.method === "account/rateLimits/updated") {
      const params = notification.params as AccountRateLimitsUpdatedNotification
      if (params?.rateLimits) this.onRateLimits?.(params.rateLimits)
      return
    }

    // After rate limits, which are the account's and not this chat's doing.
    if (this.sessions.get(context.chatId) === context) this.onProviderActivity?.(context.chatId)

    // Everything past here is about one thread, and the threads of the agents
    // a chat spawns report on this connection too. Read as the chat's own, an
    // agent's `turn/completed` ended the chat's turn while it was still
    // waiting on that agent, and the agent's messages and commands went into
    // the chat's transcript.
    const threadId = notificationThreadId(notification)
    if (threadId && context.sessionToken && threadId !== context.sessionToken) {
      this.handleAgentNotification(context, threadId, notification)
      return
    }

    // Before the check for a turn: an agent's end is reported on the chat's
    // thread, and can come after the turn that spawned it is over.
    if (notification.method === "item/started" || notification.method === "item/completed") {
      this.trackSpawnedAgents(context, notification.params.item)
      const item = notification.params.item
      if (item.type === "commandExecution" || item.type === "dynamicToolCall") {
        if (notification.method === "item/started") context.runningItems.add(item.id)
        else context.runningItems.delete(item.id)
      }
    }
    // An interrupt kills the turn's commands without completing their items.
    if (notification.method === "turn/completed" && notification.params.turn.status === "interrupted") {
      context.runningItems.clear()
    }

    const pendingTurn = context.pendingTurn
    if (!pendingTurn) return

    switch (notification.method) {
      case "thread/tokenUsage/updated":
        this.handleTokenUsageUpdated(pendingTurn, notification.params)
        return
      case "turn/plan/updated":
        this.handlePlanUpdated(pendingTurn, notification.params)
        return
      case "item/started":
        this.handleItemStarted(pendingTurn, notification.params)
        return
      case "item/completed":
        if ((notification.params.item as { type: string }).type === "contextCompaction") context.compacted = true
        this.handleItemCompleted(pendingTurn, notification.params)
        return
      case "item/plan/delta":
        this.handlePlanDelta(pendingTurn, notification.params)
        return
      case "turn/completed":
        await this.handleTurnCompleted(context, notification.params)
        return
      case "thread/compacted":
        context.compacted = true
        this.handleContextCompacted(pendingTurn, notification.params)
        return
      case "error":
        this.handleErrorNotification(context, notification.params)
        return
      default:
        return
    }
  }

  /**
   * A notification about a thread that is not the chat's. Only the threads of
   * agents the chat spawned are followed, and of those only the turns: what
   * an agent says and runs is its own, and is not the chat's transcript.
   *
   * The signals were read off `codex app-server` 0.159: a spawned agent's
   * `turn/started` and `turn/completed` arrive here with its thread id, and an
   * agent whose turn is interrupted reports `turn/completed` as `interrupted`.
   */
  private handleAgentNotification(context: SessionContext, threadId: string, notification: ServerNotification) {
    switch (notification.method) {
      case "turn/started":
        this.agentTurnStarted(context, threadId, notification.params.turn.id)
        return
      case "turn/completed": {
        const { id, status } = notification.params.turn
        this.agentTurnEnded(context, threadId, id, status === "failed" ? "failed" : status === "interrupted" ? "stopped" : "completed")
        return
      }
      case "item/started":
      case "item/completed":
        // An agent can spawn agents of its own.
        if (context.agents.has(threadId)) this.trackSpawnedAgents(context, notification.params.item)
        return
      case "error":
        // The end of the agent's turn, not of the chat's session.
        if (!notification.params.willRetry) this.agentTurnEnded(context, threadId, notification.params.turnId ?? null, "failed")
        return
      case "thread/closed":
        this.agentTurnEnded(context, threadId, null, "stopped")
        return
      case "thread/status/changed": {
        // Only the states a thread does not come back from. `idle` is left to
        // `turn/completed`: a new thread is idle for a moment before its
        // first turn, and reading that as an end would close the row early.
        const status = notification.params.status.type
        if (status === "systemError") this.agentTurnEnded(context, threadId, null, "failed")
        else if (status === "notLoaded") this.agentTurnEnded(context, threadId, null, "stopped")
        return
      }
      default:
        return
    }
  }

  /**
   * Learns of an agent from the item that spawned it, and of one of its turns
   * ending from the item that says so. Codex has announced a spawn two ways:
   * a `spawnAgent` call whose result names the new threads, and since then a
   * `subAgentActivity` item. Neither starts a row. The agent's own
   * `turn/started` does, so a row always has a turn that must end.
   */
  private trackSpawnedAgents(context: SessionContext, item: ThreadItem) {
    if (item.type === "collabAgentToolCall") {
      if (item.tool !== "spawnAgent") return
      for (const threadId of item.receiverThreadIds ?? []) {
        this.nameAgent(context, {
          threadId,
          label: agentLabelFromPrompt(item.prompt),
          ...(item.prompt?.trim() ? { description: item.prompt.trim() } : {}),
          toolUseId: item.id,
        })
      }
      return
    }
    if (item.type !== "subAgentActivity") return
    if (item.kind === "started" || item.kind === "interacted") {
      this.nameAgent(context, { threadId: item.agentThreadId, label: agentLabelFromPath(item.agentPath) })
      return
    }
    // The item's id names the turn that ended ("subagent-completed-<turn id>"),
    // which keeps a late report of one turn from ending the agent's next.
    const turnId = /^subagent-(?:completed|interrupted)-(.+)$/.exec(item.id)?.[1] ?? null
    this.agentTurnEnded(context, item.agentThreadId, turnId, item.kind === "interrupted" ? "stopped" : "completed")
  }

  private nameAgent(context: SessionContext, named: Omit<SpawnedAgent, "turnId">) {
    if (named.threadId === context.sessionToken || context.agents.has(named.threadId)) return
    context.agents.set(named.threadId, { ...named, turnId: null })
    const turnId = context.unclaimedTurns.get(named.threadId)
    if (turnId === undefined) return
    context.unclaimedTurns.delete(named.threadId)
    this.agentTurnStarted(context, named.threadId, turnId)
  }

  private agentTurnStarted(context: SessionContext, threadId: string, turnId: string) {
    const agent = context.agents.get(threadId)
    if (!agent) {
      context.unclaimedTurns.set(threadId, turnId)
      return
    }
    agent.turnId = turnId
    this.onTaskActivity?.(context.chatId, {
      kind: "started",
      id: threadId,
      type: "subagent",
      label: agent.label,
      ...(agent.description ? { description: agent.description } : {}),
      ...(agent.toolUseId ? { toolUseId: agent.toolUseId } : {}),
      stoppable: true,
    })
  }

  /** `turnId` is null when the report is of the thread, not of one turn. */
  private agentTurnEnded(
    context: SessionContext,
    threadId: string,
    turnId: string | null,
    outcome: "completed" | "failed" | "stopped",
  ) {
    if (turnId === null || context.unclaimedTurns.get(threadId) === turnId) context.unclaimedTurns.delete(threadId)
    const agent = context.agents.get(threadId)
    if (!agent || agent.turnId === null) return
    if (turnId !== null && turnId !== agent.turnId) return
    agent.turnId = null
    this.onTaskActivity?.(context.chatId, {
      kind: "stopped",
      id: threadId,
      failed: outcome === "failed",
      ...(outcome === "stopped" ? { stopped: true } : {}),
    })
  }

  /**
   * The process is gone, or about to be, and its agents with it. None of them
   * can report an end now, so each one still running is closed here, as cut
   * off rather than finished. Without this a dropped connection would leave
   * the chat waiting on a subagent for good.
   */
  private closeAgents(context: SessionContext) {
    for (const agent of context.agents.values()) {
      if (agent.turnId === null) continue
      agent.turnId = null
      this.onTaskActivity?.(context.chatId, { kind: "stopped", id: agent.threadId, failed: true })
    }
    context.agents.clear()
    context.unclaimedTurns.clear()
  }

  private handleItemStarted(pendingTurn: PendingTurn, notification: ItemStartedNotification) {
    if (notification.item.type === "plan") {
      pendingTurn.planTextByItemId.set(notification.item.id, notification.item.text)
      pendingTurn.latestPlanText = notification.item.text
      return
    }

    if (
      notification.item.type === "commandExecution"
      || notification.item.type === "webSearch"
      || notification.item.type === "mcpToolCall"
      || notification.item.type === "dynamicToolCall"
      || notification.item.type === "collabAgentToolCall"
      || notification.item.type === "fileChange"
      || notification.item.type === "error"
    ) {
      if (pendingTurn.handledDynamicToolIds.has(notification.item.id)) {
        return
      }
      if (notification.item.type === "webSearch" && !webSearchQuery(notification.item)) {
        return
      }
    }

    const entries = itemToToolCalls(notification.item)
    for (const entry of entries) {
      if (entry.kind === "tool_call") {
        pendingTurn.startedToolIds.add(entry.tool.toolId)
      }
      pendingTurn.queue.push({ type: "transcript", entry })
    }
  }

  private handleItemCompleted(pendingTurn: PendingTurn, notification: ItemCompletedNotification) {
    if (notification.item.type === "agentMessage") {
      pendingTurn.queue.push({
        type: "transcript",
        entry: timestamped({
          kind: "assistant_text",
          text: notification.item.text,
        }),
      })
      if (pendingTurn.pendingWebSearchResultToolId && notification.item.text.trim()) {
        pendingTurn.queue.push({
          type: "transcript",
          entry: timestamped({
            kind: "tool_result",
            toolId: pendingTurn.pendingWebSearchResultToolId,
            content: notification.item.text,
          }),
        })
        pendingTurn.pendingWebSearchResultToolId = null
      }
      return
    }

    if (notification.item.type === "plan") {
      pendingTurn.planTextByItemId.set(notification.item.id, notification.item.text)
      pendingTurn.latestPlanText = notification.item.text
      return
    }

    if (pendingTurn.handledDynamicToolIds.has(notification.item.id)) {
      return
    }

    const startedEntries = itemToToolCalls(notification.item)
    for (const entry of startedEntries) {
      if (entry.kind !== "tool_call") {
        continue
      }
      if (pendingTurn.startedToolIds.has(entry.tool.toolId)) {
        continue
      }
      pendingTurn.startedToolIds.add(entry.tool.toolId)
      pendingTurn.queue.push({ type: "transcript", entry })
    }

    const resultEntries = itemToToolResults(notification.item)
    for (const entry of resultEntries) {
      pendingTurn.queue.push({ type: "transcript", entry })
      if (notification.item.type === "webSearch" && entry.kind === "tool_result" && !entry.isError) {
        pendingTurn.pendingWebSearchResultToolId = notification.item.id
      }
    }
  }

  private handlePlanUpdated(pendingTurn: PendingTurn, notification: TurnPlanUpdatedNotification) {
    pendingTurn.latestPlanExplanation = notification.explanation ?? null
    pendingTurn.latestPlanSteps = notification.plan
    if (notification.plan.length === 0) {
      return
    }
    pendingTurn.todoSequence += 1
    pendingTurn.queue.push({
      type: "transcript",
      entry: todoToolCall(
        `${notification.turnId}:todo-${pendingTurn.todoSequence}`,
        notification.plan
      ),
    })
  }

  private handlePlanDelta(pendingTurn: PendingTurn, notification: PlanDeltaNotification) {
    const current = pendingTurn.planTextByItemId.get(notification.itemId) ?? ""
    const next = `${current}${notification.delta}`
    pendingTurn.planTextByItemId.set(notification.itemId, next)
    pendingTurn.latestPlanText = next
  }

  private handleContextCompacted(pendingTurn: PendingTurn, _notification: ContextCompactedNotification) {
    pendingTurn.queue.push({
      type: "transcript",
      entry: timestamped({ kind: "compact_boundary" }),
    })
  }

  private handleTokenUsageUpdated(
    pendingTurn: PendingTurn,
    notification: ThreadTokenUsageUpdatedNotification,
  ) {
    const usage = normalizeCodexTokenUsage(notification)
    if (!usage) {
      return
    }

    pendingTurn.queue.push({
      type: "transcript",
      entry: timestamped({
        kind: "context_window_updated",
        usage,
      }),
    })
  }

  private async handleTurnCompleted(context: SessionContext, notification: TurnCompletedNotification) {
    const pendingTurn = context.pendingTurn
    if (!pendingTurn) return
    const status = notification.turn.status
    const isCancelled = status === "interrupted"
    const isError = status === "failed"
    pendingTurn.pendingWebSearchResultToolId = null

    if (!isCancelled && !isError && pendingTurn.planMode) {
      const planText = pendingTurn.latestPlanText?.trim()
        || renderPlanMarkdownFromSteps(pendingTurn.latestPlanSteps).trim()

      if (planText && pendingTurn.skipPlanApproval) {
        // The plan item is in no transcript entry of its own: the approval
        // card is what shows it. Without the card it goes in as the reply,
        // which is what the sender's report carries.
        pendingTurn.queue.push({
          type: "transcript",
          entry: timestamped({ kind: "assistant_text", text: planText }),
        })
      } else if (planText) {
        pendingTurn.turnId = null
        const tool = {
          kind: "tool" as const,
          toolKind: "exit_plan_mode" as const,
          toolName: "ExitPlanMode",
          toolId: `${notification.turn.id}:exit-plan`,
          input: {
            plan: planText,
            summary: pendingTurn.latestPlanExplanation ?? undefined,
          },
          rawInput: {
            plan: planText,
            summary: pendingTurn.latestPlanExplanation ?? undefined,
          },
        }
        pendingTurn.queue.push({
          type: "transcript",
          entry: timestamped({
            kind: "tool_call",
            tool,
          }),
        })
        await pendingTurn.onToolRequest({ tool })
        pendingTurn.resolved = true
        pendingTurn.queue.finish()
        context.pendingTurn = null
        return
      }
    }

    pendingTurn.resolved = true
    pendingTurn.queue.push({
      type: "transcript",
      entry: timestamped({
        kind: "result",
        // The turn's id: a fork of this chat branches through it (`forkPointOf`, `lastTurnId`).
        ...(notification.turn.id ? { messageId: notification.turn.id } : {}),
        subtype: isCancelled ? "cancelled" : isError ? "error" : "success",
        isError,
        durationMs: Date.now() - pendingTurn.startedAt,
        result: isError
          ? formatCodexError(notification.turn.error)
            || formatCodexError(pendingTurn.retryCause)
            || "Codex turn failed"
          : formatCodexError(notification.turn.error),
      }),
    })
    pendingTurn.queue.finish()
    context.pendingTurn = null
  }

  /**
   * codex reports two different things through `error`. A dropped model stream
   * arrives with `willRetry: true` and a message that is only a progress
   * counter ("Reconnecting... 2/5") — the turn is still alive and codex retries
   * on its own. Failing here killed turns that would have recovered a second
   * later, and reported the counter as the outcome, which says nothing about
   * what went wrong. Show it as a status line instead (the transcript renders
   * only the last one, so it clears itself when the stream comes back) and let
   * the turn run. Only `willRetry: false` is terminal.
   */
  private handleErrorNotification(context: SessionContext, notification: ErrorNotification) {
    const message = formatCodexError(notification.error) || "Codex reported an error"
    if (!notification.willRetry) {
      this.failContext(context, message)
      return
    }

    const pendingTurn = context.pendingTurn
    if (!pendingTurn || pendingTurn.resolved) return
    pendingTurn.retryCause = preferredRetryCause(pendingTurn.retryCause, notification.error)
    pendingTurn.queue.push({
      type: "transcript",
      entry: timestamped({ kind: "status", status: message }),
    })
  }

  private failContext(context: SessionContext, message: string) {
    context.customTools?.close()
    this.closeAgents(context)
    const pendingTurn = context.pendingTurn
    if (pendingTurn && !pendingTurn.resolved) {
      pendingTurn.queue.push({
        type: "transcript",
        entry: timestamped({
          kind: "result",
          subtype: "error",
          isError: true,
          durationMs: Date.now() - pendingTurn.startedAt,
          result: message,
        }),
      })
      pendingTurn.queue.finish()
      context.pendingTurn = null
    }

    for (const pending of context.pendingRequests.values()) {
      pending.reject(new Error(message))
    }
    context.pendingRequests.clear()
    context.closed = true
    if (this.sessions.get(context.chatId) === context) this.sessions.delete(context.chatId)
    // A non-retryable protocol error (e.g. a usage-limit hit) leaves the
    // subprocess itself running — only the child.on("close") path had
    // actually exited already. Without this, the process survives orphaned,
    // still holding its thread's write lock, until the whole Kanna process
    // is killed. A later resume then spawns a second process for the same
    // thread and collides with the still-alive first one.
    try {
      context.child.kill("SIGKILL")
    } catch {
      // ignore kill failures
    }
  }

  /**
   * Each chat's own app-server pid. Every session spawns its own process
   * (`startSession`), so a pid here is that chat's alone; the short-lived
   * probes `readAccountRateLimits` spawns are not sessions and are not listed.
   */
  getSessionPids(): Map<string, number> {
    const pids = new Map<string, number>()
    for (const [chatId, context] of this.sessions) {
      if (context.closed || context.child.killed || typeof context.child.pid !== "number") continue
      pids.set(chatId, context.child.pid)
    }
    return pids
  }

  getResourceCounts() {
    return {
      codexSessions: this.sessions.size,
      codexPendingRequests: [...this.sessions.values()].reduce((sum, session) => sum + session.pendingRequests.size, 0),
      codexStderrChars: [...this.sessions.values()].reduce((sum, session) => sum + session.stderrLines.reduce((total, line) => total + line.length, 0), 0),
    }
  }

  /**
   * Names the MCP servers this process would load for the chat's cwd and
   * turns them off (`buildCodexMcpIsolationConfig`). `config/read` gives the
   * config.toml ones; `mcpServerStatus/list` without a thread lists the rest,
   * plugin servers with their plugin, without connecting to any. A remote
   * plugin syncs in later and is not listed yet, so its servers stay on. A
   * list that fails or runs late counts as empty: apps still go off.
   */
  private async discoverMcpIsolationConfig(context: SessionContext) {
    const withTimeout = async <T,>(promise: Promise<T>) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("timed out")), MCP_DISCOVERY_TIMEOUT_MS)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    const readConfigNames = async () => {
      const response = await this.sendRequest<ConfigReadResponse>(context, "config/read", {
        cwd: context.cwd,
      } satisfies ConfigReadParams)
      return Object.keys(response.config?.mcp_servers ?? {})
    }
    const listServers = async () => {
      const servers: ListMcpServerStatusResponse["data"] = []
      let cursor: string | null = null
      // Bounded: a cursor that never ends must not hold the turn.
      for (let page = 0; page < 20; page += 1) {
        const response: ListMcpServerStatusResponse = await this.sendRequest(context, "mcpServerStatus/list", {
          cursor,
          detail: "toolsAndAuthOnly",
        } satisfies ListMcpServerStatusParams)
        servers.push(...(response.data ?? []))
        cursor = response.nextCursor ?? null
        if (!cursor) break
      }
      return servers
    }
    const [configServerNames, servers] = await Promise.all([
      withTimeout(readConfigNames()).catch(() => []),
      withTimeout(listServers()).catch(() => []),
    ])
    return buildCodexMcpIsolationConfig({ configServerNames, servers })
  }

  private async sendRequest<TResult>(context: SessionContext, method: string, params: unknown): Promise<TResult> {
    const id = randomUUID()
    const promise = new Promise<TResult>((resolve, reject) => {
      context.pendingRequests.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
      })
    })
    this.writeMessage(context, {
      id,
      method,
      params,
    })
    return await promise
  }

  private writeMessage(context: SessionContext, message: Record<string, unknown>) {
    context.child.stdin.write(`${JSON.stringify(message)}\n`)
  }
}
