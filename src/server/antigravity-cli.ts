import { spawn } from "node:child_process"
import { homedir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import type { Readable, Writable } from "node:stream"
import type { AskUserQuestionItem, HarnessSkill, NormalizedToolCall, TodoItem } from "../shared/types"
import { asNumber, asRecord, asString } from "../shared/json"
import { normalizeToolCall } from "../shared/tools"
import type { HarnessEvent, HarnessToolRequest, HarnessTurn } from "./harness-types"
import { AsyncQueue } from "./async-queue"
import type { KannaToolHost } from "./kanna-tools"
import { createKannaMcpServer } from "./kanna-mcp"
import { timestamped } from "./transcript"
import { describeProcessExit } from "./out-of-memory"

/**
 * Adapter for Google's Antigravity CLI (`agy` binary).
 *
 * The CLI has two headless interfaces. `agy -p --output-format stream-json`
 * is the smaller one, and it is not enough: it reports a tool's output as a
 * summary ("1 lines, 11 bytes"), approves every tool by itself, and takes MCP
 * servers only from the user's saved config. So this drives the other one,
 * the Agent Client Protocol server:
 *
 *   agy acp        JSON-RPC 2.0, one message per line, on stdio
 *
 * One process per turn, like Cursor and Grok. A turn is:
 *
 *   → initialize
 *   → session/new | session/resume | session/fork      (cwd, mcpServers)
 *   → session/set_mode, session/set_model
 *   → session/prompt                                   (answered when the turn ends)
 *   ← session/update notifications while it runs:
 *       agent_message_chunk      text delta
 *       agent_thought_chunk      reasoning (dropped: Kanna has no transcript kind for it)
 *       tool_call                { toolCallId, name, args, status, kind, title, locations }
 *       tool_call_update         the same call again, with status, rawOutput and content
 *       usage_update             { used, size }: the context window, in tokens
 *       available_commands_update, config_option_update, current_mode_update, session_info_update
 *   ← session/request_permission                       (a request: it needs an answer)
 *   → session/cancel                                   (a notification: stops the turn)
 *
 * Sessions are the CLI's conversations (`~/.gemini/antigravity-cli/conversations/<id>.db`),
 * so a later process resumes one by id. Auth is the CLI's own Google sign-in.
 */

export const ANTIGRAVITY_BINARY = "agy"

/** ACP's protocol version, the only one the CLI speaks (1.5.x). */
const ACP_PROTOCOL_VERSION = 1

export interface AntigravityChildProcess {
  readonly stdin: Writable | null
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  kill(signal?: NodeJS.Signals): boolean
  once(event: "close", listener: (code: number | null, signal?: NodeJS.Signals | null) => void): unknown
  once(event: "error", listener: (err: Error) => void): unknown
}

export type SpawnAntigravity = (args: { cwd: string; argv: string[]; env?: Record<string, string> }) => AntigravityChildProcess

export interface StartAntigravityTurnArgs {
  cwd: string
  /** Added to the agent's environment: the chat's `kanna <tool>` credential (kanna-tool-gateway.ts). */
  env?: Record<string, string>
  customTools?: KannaToolHost
  content: string
  /** A picker id: the model without its thinking level, e.g. "gemini-4-neon". */
  model: string
  effort?: string
  planMode: boolean
  sessionToken: string | null
  forkSession: boolean
  /** Kanna's session instructions, appended to the CLI's system prompt when the session is made. */
  instructions?: string
  /** `<provider>/<model>` for this turn, and what to say when a resumed session was made under another. */
  agentId?: string
  agentCorrection?: string
  /** A plan is recorded as a file write and never parks the turn: nobody is there to approve it. */
  skipPlanApproval?: boolean
  /** Parks the turn on a question or a plan approval. See startTurn. */
  onToolRequest?: (request: HarnessToolRequest) => Promise<unknown>
}

type InteractiveTool = HarnessToolRequest["tool"]

function isInteractiveTool(tool: NormalizedToolCall): tool is InteractiveTool {
  return tool.toolKind === "exit_plan_mode" || tool.toolKind === "ask_user_question"
}

export function parseAntigravityVersion(output: string): string | null {
  return /(\d+\.\d+\.\d+\S*)/.exec(output)?.[1] ?? null
}

/** What the CLI prints, and what its ACP server answers, when no Google account is signed in. */
export function isAntigravityAuthError(text: string): boolean {
  return /please sign in|authentication required|not (?:signed|logged) in/i.test(text)
}

export const ANTIGRAVITY_SIGN_IN_HINT = "Antigravity is signed out. Run `agy` in a terminal and sign in with Google."

/** A conversation's file. It is there from the first turn, and gone once the CLI cleans it up. */
export function antigravityConversationPath(home: string, sessionId: string): string {
  return path.join(home, ".gemini", "antigravity-cli", "conversations", `${sessionId}.db`)
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

export interface AntigravityModelListEntry {
  /** The model without a thinking level: "gemini-4-neon". */
  id: string
  label: string
  /** The thinking levels the CLI offers for it, lightest first. Empty when it has none. */
  efforts: string[]
  defaultEffort?: string
  isDefault: boolean
}

const ANTIGRAVITY_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"]

/**
 * The CLI lists a model once per thinking level, the level being the id's
 * last segment and the label's parenthesis:
 *
 *   gemini-4-neon-high            Gemini 4 Neon (High)
 *   gemini-pro-orchestrator-neon  Orchestrator (Neon)
 *
 * Both have to agree before a row is split, or "Orchestrator (Neon)" would
 * lose its name to a level called "neon". ACP's `xhigh` is labelled "XHigh"
 * here and "Extra" in its config options, so the label is matched loosely.
 */
function splitAntigravityModelRow(id: string, label: string): { base: string; baseLabel: string; effort: string | null } {
  const idMatch = /^(.+)-([a-z]+)$/.exec(id)
  const labelMatch = /^(.*\S)\s*\(([^)]+)\)$/.exec(label)
  const effort = idMatch?.[2]
  if (idMatch && effort && ANTIGRAVITY_EFFORT_ORDER.includes(effort)) {
    const named = labelMatch?.[2]?.toLowerCase().replace(/[^a-z]/g, "")
    if (!labelMatch || named === effort || (effort === "xhigh" && named === "extra")) {
      return { base: idMatch[1]!, baseLabel: labelMatch?.[1] ?? label, effort }
    }
  }
  return { base: id, baseLabel: label, effort: null }
}

export function groupAntigravityModels(rows: ReadonlyArray<{ id: string; label: string }>): AntigravityModelListEntry[] {
  const entries: AntigravityModelListEntry[] = []
  for (const row of rows) {
    const { base, baseLabel, effort } = splitAntigravityModelRow(row.id, row.label)
    let entry = entries.find((candidate) => candidate.id === base)
    if (!entry) {
      // The CLI lists its own default first, at the level it defaults to.
      entry = { id: base, label: baseLabel, efforts: [], isDefault: entries.length === 0 }
      if (effort) entry.defaultEffort = effort
      entries.push(entry)
    }
    if (effort && !entry.efforts.includes(effort)) entry.efforts.push(effort)
  }
  for (const entry of entries) {
    entry.efforts.sort((a, b) => ANTIGRAVITY_EFFORT_ORDER.indexOf(a) - ANTIGRAVITY_EFFORT_ORDER.indexOf(b))
  }
  return entries
}

/** Parse `agy models`: a "Fetching available models..." line, then `<id>\t<label>` rows. */
export function parseAntigravityModelList(output: string): AntigravityModelListEntry[] {
  const rows: { id: string; label: string }[] = []
  for (const line of output.split("\n")) {
    const match = /^(\S+)\t+(.+)$/.exec(line.trimEnd())
    if (!match) continue
    rows.push({ id: match[1]!, label: match[2]!.trim() })
  }
  return groupAntigravityModels(rows)
}

/**
 * The id `session/set_model` takes for a picker model and effort. The session
 * lists the ids it accepts, so this picks from that list and never sends one
 * the CLI would reject: the model at the effort asked for, else at the
 * nearest effort it has, else the model alone. Null when the session does
 * not offer the model at all.
 */
export function resolveAntigravityWireModel(
  availableModelIds: readonly string[],
  model: string,
  effort?: string,
): string | null {
  if (effort && availableModelIds.includes(`${model}-${effort}`)) return `${model}-${effort}`
  const levels = ANTIGRAVITY_EFFORT_ORDER.filter((level) => availableModelIds.includes(`${model}-${level}`))
  if (levels.length > 0) {
    const wanted = ANTIGRAVITY_EFFORT_ORDER.indexOf(effort ?? "")
    if (wanted === -1) return `${model}-${levels.includes("high") ? "high" : levels[levels.length - 1]}`
    const nearest = levels.reduce((best, level) =>
      Math.abs(ANTIGRAVITY_EFFORT_ORDER.indexOf(level) - wanted) < Math.abs(ANTIGRAVITY_EFFORT_ORDER.indexOf(best) - wanted)
        ? level
        : best)
    return `${model}-${nearest}`
  }
  return availableModelIds.includes(model) ? model : null
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

export interface AntigravityUsageBucket {
  id: string
  name: string
  window: string | null
  remainingFraction: number | null
  resetTime: string | null
}

export interface AntigravityUsageGroup {
  name: string
  buckets: AntigravityUsageBucket[]
}

/**
 * Parse `agy usage --json`. The quota is under `command.data.groups`: one
 * group per model family, each with a weekly and a five-hour bucket holding
 * the fraction still left.
 */
export function parseAntigravityUsage(output: string): AntigravityUsageGroup[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return null
  }
  const data = asRecord(asRecord(asRecord(parsed)?.command)?.data)
  if (!Array.isArray(data?.groups)) return null
  const groups: AntigravityUsageGroup[] = []
  for (const rawGroup of data.groups) {
    const group = asRecord(rawGroup)
    const name = asString(group?.name)
    if (!group || !name) continue
    const buckets: AntigravityUsageBucket[] = []
    for (const rawBucket of Array.isArray(group.buckets) ? group.buckets : []) {
      const bucket = asRecord(rawBucket)
      const id = asString(bucket?.id)
      if (!bucket || !id) continue
      // A bucket that has never been used reports the epoch as its reset time.
      const resetTime = asString(bucket.reset_time)
      buckets.push({
        id,
        name: asString(bucket.name) ?? id,
        window: asString(bucket.window) ?? null,
        remainingFraction: asNumber(bucket.remaining_fraction) ?? null,
        resetTime: resetTime && Date.parse(resetTime) > 0 ? resetTime : null,
      })
    }
    groups.push({ name, buckets })
  }
  return groups
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function antigravityTodoStatus(value: unknown): TodoItem["status"] {
  const status = String(value ?? "").toLowerCase().replace(/[^a-z]/g, "")
  if (status === "done" || status === "completed" || status === "complete") return "completed"
  if (status === "inprogress" || status === "running") return "in_progress"
  return "pending"
}

function antigravityQuestions(value: unknown): AskUserQuestionItem[] {
  const questions: AskUserQuestionItem[] = []
  for (const raw of Array.isArray(value) ? value : []) {
    const item = asRecord(raw)
    const question = asString(item?.question)
    if (!item || !question) continue
    questions.push({
      question,
      // The CLI's options are bare strings.
      options: (Array.isArray(item.options) ? item.options : [])
        .map((option) => typeof option === "string" ? option : asString(asRecord(option)?.label) ?? "")
        .filter(Boolean)
        .map((label) => ({ label })),
      multiSelect: item.is_multi_select === true,
    })
  }
  return questions
}

/**
 * An MCP tool arrives as `mcp_<server>_<tool>`, which Kanna names
 * `mcp__<server>__<tool>`. The single underscores make the split a guess for
 * any server whose name has one, so Kanna's own server is matched by name
 * (the transcript filter depends on it) and the rest split at the first.
 */
function antigravityMcpToolName(rawName: string): string | null {
  if (rawName.startsWith("mcp_kanna_")) return `mcp__kanna__${rawName.slice("mcp_kanna_".length)}`
  const match = /^mcp_([^_]+)_(.+)$/.exec(rawName)
  return match ? `mcp__${match[1]}__${match[2]}` : null
}

interface TranslatedTool {
  /** Distinguishes the calls one CLI call becomes: an `edit_file` with several edits. */
  suffix: string
  toolName: string
  input: Record<string, unknown>
}

/**
 * Translate an Antigravity tool call into the Claude-style names and argument
 * keys `normalizeToolCall` understands. The names and keys are the ones the
 * ACP server was seen to send; the CLI's print mode names a longer and older
 * set (`view_file`, `grep_search`, …) that an ACP session does not have.
 * Anything else falls through to `unknown_tool`, which still renders.
 */
export function translateAntigravityTool(
  rawName: string,
  args: Record<string, unknown>,
  options: { planArtifactsAreApprovals: boolean },
): TranslatedTool[] {
  // The CLI adds `toolSummary` to every call's arguments: a line saying what the call is for.
  const { toolSummary, ...rest } = args
  const one = (toolName: string, input: Record<string, unknown>): TranslatedTool[] => [{ suffix: "", toolName, input }]

  switch (rawName) {
    case "run_command":
      return one("Bash", { command: args.CommandLine ?? "", description: toolSummary })
    case "read_file":
      return one("Read", { file_path: args.Path ?? "" })
    case "write_file": {
      // An artifact is a document for the user, kept outside the workspace
      // (`~/.gemini/antigravity-cli/brain/<session>/`). One that asks for
      // feedback is how the CLI hands over a plan, in plan mode or after
      // "/plan": it then ends the turn and waits for a reply.
      const artifact = asRecord(args.ArtifactMetadata)
      if (options.planArtifactsAreApprovals && artifact?.RequestFeedback === true) {
        return one("ExitPlanMode", { plan: args.Content ?? "", summary: artifact.Summary })
      }
      return one("Write", { file_path: args.Path ?? "", content: args.Content ?? "" })
    }
    case "edit_file": {
      // One replacement inline, or several under `Edits`.
      const edits = Array.isArray(args.Edits) ? args.Edits.map(asRecord) : [args]
      return edits.map((edit, index) => ({
        suffix: edits.length > 1 ? `#${index + 1}` : "",
        toolName: "Edit",
        input: { file_path: args.Path ?? "", old_string: edit?.Target ?? "", new_string: edit?.Replacement ?? "" },
      }))
    }
    case "search_web":
      return one("WebSearch", { query: args.query ?? "" })
    case "ask_question":
      return one("AskUserQuestion", { questions: antigravityQuestions(args.questions) })
    case "update_steps":
      return one("TodoWrite", {
        todos: (Array.isArray(args.steps) ? args.steps : []).flatMap((raw): TodoItem[] => {
          const step = asRecord(raw)
          const title = asString(step?.title)
          return title ? [{ content: title, status: antigravityTodoStatus(step?.status), activeForm: title }] : []
        }),
      })
    case "invoke_subagent":
      return one("Task", { subagent_type: args.TypeName ?? "subagent", description: args.Role, prompt: args.Prompt })
  }

  const mcpName = antigravityMcpToolName(rawName)
  if (mcpName) return one(mcpName, rest)
  return one(rawName, args)
}

/** The text of a finished tool call: `content` is ACP's, `rawOutput` the CLI's own. */
function antigravityToolResultText(update: Record<string, unknown>): string {
  const texts: string[] = []
  for (const raw of Array.isArray(update.content) ? update.content : []) {
    const block = asRecord(raw)
    const inner = asRecord(block?.content)
    if (block?.type === "content" && inner?.type === "text" && typeof inner.text === "string") texts.push(inner.text)
  }
  const text = texts.length > 0
    ? texts.join("")
    : asString(update.rawOutput) ?? asString(asRecord(update.rawOutput)?.output) ?? ""
  // A command's output comes off a pty, CRLF line ends and all.
  return text.replace(/\r\n/g, "\n")
}

interface TrackedToolCall {
  toolIds: string[]
  interactive: boolean
  finished: boolean
}

/**
 * Turns one turn's `session/update` notifications into transcript events.
 * Text arrives in chunks and is held until something else happens, so a
 * paragraph is one transcript entry and not a dozen.
 */
export class AntigravityUpdateTranslator {
  private text = ""
  private readonly calls = new Map<string, TrackedToolCall>()
  private suppressText = false
  /** The slash commands and skills the session offers, as last announced. */
  commands: HarnessSkill[] = []
  /** The last plan handed over for approval, for a turn that has nobody to approve it. */
  planText: string | null = null

  constructor(private readonly options: { skipPlanApproval: boolean }) {}

  push(rawUpdate: unknown): HarnessEvent[] {
    const update = asRecord(rawUpdate)
    if (!update) return []
    switch (asString(update.sessionUpdate)) {
      case "agent_message_chunk": {
        const text = asString(asRecord(update.content)?.text)
        if (text && !this.suppressText) this.text += text
        return []
      }
      case "tool_call":
      case "tool_call_update":
        return [...this.flush(), ...this.toolEvents(update)]
      case "usage_update": {
        const used = asNumber(update.used)
        const size = asNumber(update.size)
        if (!used) return []
        return [{
          type: "transcript",
          entry: timestamped({
            kind: "context_window_updated",
            usage: {
              usedTokens: used,
              ...(size ? { maxTokens: size } : {}),
              compactsAutomatically: true,
            },
          }),
        }]
      }
      case "available_commands_update": {
        // A built-in command and a skill can share a name ("browser"); the first listed wins.
        const seen = new Set<string>()
        this.commands = (Array.isArray(update.availableCommands) ? update.availableCommands : []).flatMap((raw) => {
          const command = asRecord(raw)
          const name = asString(command?.name)
          if (!name || seen.has(name)) return []
          seen.add(name)
          return [{ name, description: asString(command?.description) ?? "", source: "skill" as const }]
        })
        return []
      }
      default:
        return []
    }
  }

  /** The held text, as the entry that ends it. */
  flush(): HarnessEvent[] {
    const text = this.text.trim()
    this.text = ""
    return text ? [{ type: "transcript", entry: timestamped({ kind: "assistant_text", text }) }] : []
  }

  /**
   * The same call is sent again on every status change, each time whole: the
   * first sight of an id is the call, and `completed` or `failed` its result.
   */
  private toolEvents(update: Record<string, unknown>): HarnessEvent[] {
    const callId = asString(update.toolCallId)
    if (!callId) return []
    const events: HarnessEvent[] = []
    let call = this.calls.get(callId)
    if (!call) {
      const rawName = asString(update.name) ?? asString(update.title) ?? "unknown"
      const args = asRecord(update.rawInput) ?? asRecord(update.args) ?? {}
      const translated = translateAntigravityTool(rawName, args, {
        planArtifactsAreApprovals: !this.options.skipPlanApproval,
      })
      call = { toolIds: [], interactive: false, finished: false }
      this.calls.set(callId, call)
      for (const { suffix, toolName, input } of translated) {
        const tool = normalizeToolCall({ toolName, toolId: `${callId}${suffix}`, input })
        call.toolIds.push(tool.toolId)
        if (isInteractiveTool(tool)) call.interactive = true
        events.push({ type: "transcript", entry: timestamped({ kind: "tool_call", tool }) })
      }
      // After a question the CLI prints it again as prose, and after a plan
      // it says where the file is and asks for a reply. The card stands for
      // both, until the agent goes back to work.
      this.suppressText = call.interactive
      const artifact = asRecord(args.ArtifactMetadata)
      if (rawName === "write_file" && artifact?.RequestFeedback === true) {
        this.planText = asString(args.Content) ?? null
      }
    }

    const status = asString(update.status)
    if (call.finished || (status !== "completed" && status !== "failed")) return events
    call.finished = true
    // A question or a plan is answered by the user, in the turn after this
    // one. The CLI's own result for it would show the card as answered.
    if (call.interactive) return events
    const exitCode = asNumber(asRecord(update.rawOutput)?.exit_code)
    const isError = status === "failed" || (exitCode !== undefined && exitCode !== 0)
    const content = antigravityToolResultText(update)
    for (const toolId of call.toolIds) {
      events.push({ type: "transcript", entry: timestamped({ kind: "tool_result", toolId, content, isError }) })
    }
    return events
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC
// ---------------------------------------------------------------------------

class AcpRequestError extends Error {
  constructor(message: string, readonly code: number | undefined) {
    super(message)
  }
}

/** The line-delimited JSON-RPC connection to one `agy acp` process. */
class AcpConnection {
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private closed: Error | null = null

  constructor(
    private readonly child: AntigravityChildProcess,
    private readonly handlers: {
      onNotification: (method: string, params: unknown) => void
      /** An agent request. Resolve with its result; a rejection is sent back as an error. */
      onRequest: (method: string, params: unknown) => Promise<unknown>
    },
  ) {
    if (child.stdout) {
      createInterface({ input: child.stdout }).on("line", (line) => this.receive(line))
    }
    // A write to a process that has exited: the close handler reports it.
    child.stdin?.on("error", () => undefined)
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(this.closed)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ jsonrpc: "2.0", id, method, params })
    })
  }

  notify(method: string, params: unknown) {
    this.send({ jsonrpc: "2.0", method, params })
  }

  /** Fails everything still waiting. The process is gone, so no answer is coming. */
  close(error: Error) {
    if (this.closed) return
    this.closed = error
    for (const { reject } of this.pending.values()) reject(error)
    this.pending.clear()
  }

  private send(message: Record<string, unknown>) {
    if (this.closed) return
    try {
      this.child.stdin?.write(`${JSON.stringify(message)}\n`)
    } catch {
      // The pipe is closed: the close handler reports it.
    }
  }

  private receive(line: string) {
    let message: Record<string, unknown> | null
    try {
      message = asRecord(JSON.parse(line))
    } catch {
      return
    }
    if (!message) return
    const method = asString(message.method)
    if (method && message.id !== undefined) {
      // The CLI numbers its own requests with strings ("1", "2"), so the id goes back as it came.
      const id = message.id
      this.handlers.onRequest(method, message.params).then(
        (result) => this.send({ jsonrpc: "2.0", id, result }),
        (error) => this.send({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: error instanceof Error ? error.message : String(error) },
        }),
      )
      return
    }
    if (method) {
      this.handlers.onNotification(method, message.params)
      return
    }
    const waiting = typeof message.id === "number" ? this.pending.get(message.id) : undefined
    if (!waiting) return
    this.pending.delete(message.id as number)
    const error = asRecord(message.error)
    if (error) {
      waiting.reject(new AcpRequestError(asString(error.message) ?? "Antigravity request failed", asNumber(error.code)))
    } else {
      waiting.resolve(message.result)
    }
  }
}

/** The answer to `session/request_permission` that picks an option of the given kind. */
function permissionOutcome(params: unknown, kinds: readonly string[]): Record<string, unknown> {
  const options = (Array.isArray(asRecord(params)?.options) ? asRecord(params)!.options as unknown[] : []).map(asRecord)
  for (const kind of kinds) {
    const optionId = asString(options.find((option) => option?.kind === kind)?.optionId)
    if (optionId) return { outcome: { outcome: "selected", optionId } }
  }
  return { outcome: { outcome: "cancelled" } }
}

const STOP_REASON_ERRORS: Record<string, string> = {
  max_tokens: "Antigravity stopped: the model reached its output limit.",
  max_turn_requests: "Antigravity stopped: the turn reached its limit of model requests.",
  refusal: "Antigravity stopped: the model refused to continue.",
}

function collectOutput(child: AntigravityChildProcess, timeoutMs: number, label: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    const settle = (complete: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      complete()
    }
    const timeout = setTimeout(() => {
      settle(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)))
      try { child.kill() } catch { /* gone */ }
    }, timeoutMs)
    child.stdout?.on("data", (chunk: Buffer | string) => { stdout += chunk.toString() })
    child.stderr?.on("data", (chunk: Buffer | string) => { stderr += chunk.toString() })
    child.once("error", (err) => settle(() => reject(err)))
    child.once("close", (code) => settle(() => resolve({ code, stdout, stderr })))
    child.stdin?.end()
  })
}

export class AntigravityCliManager {
  private readonly spawnProcess: SpawnAntigravity
  /**
   * The agent id each session's system prompt was written with. The prompt
   * stays with the session, so a turn on another model has to say so. Empty
   * after a restart, when the first turn of each chat says it once more.
   */
  private readonly sessionAgentIds = new Map<string, string>()
  /** The slash commands the last session in each directory announced, for the composer's "/" menu. */
  private readonly commandsByCwd = new Map<string, HarnessSkill[]>()

  constructor(args: { spawnProcess?: SpawnAntigravity } = {}) {
    this.spawnProcess =
      args.spawnProcess ??
      (({ cwd, argv, env }) =>
        spawn(ANTIGRAVITY_BINARY, argv, {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...env },
        }) as unknown as AntigravityChildProcess)
  }

  /** `agy models`. Rejects when the binary is missing or signed out; callers keep the static catalog. */
  async listModels(timeoutMs = 30_000): Promise<AntigravityModelListEntry[]> {
    // The list belongs to the account, not to a workspace.
    const child = this.spawnProcess({ cwd: homedir(), argv: ["models"] })
    const { code, stdout, stderr } = await collectOutput(child, timeoutMs, "agy models")
    const models = parseAntigravityModelList(stdout)
    if (code === 0 && models.length > 0) return models
    throw new Error(stderr.trim() || stdout.trim() || `agy models exited with code ${code ?? "unknown"} without listing models`)
  }

  /** `agy usage --json`, or null when it prints no quota (signed out). */
  async fetchUsage(timeoutMs = 20_000): Promise<AntigravityUsageGroup[] | null> {
    const child = this.spawnProcess({ cwd: homedir(), argv: ["usage", "--json"] })
    const { stdout, stderr } = await collectOutput(child, timeoutMs, "agy usage")
    const groups = parseAntigravityUsage(stdout)
    if (groups) return groups
    if (isAntigravityAuthError(`${stdout}\n${stderr}`)) return null
    throw new Error(stderr.trim() || stdout.trim() || "agy usage printed no quota")
  }

  /**
   * The commands the last turn in this directory was offered. Listing them
   * any other way means opening a session, which the CLI saves as a
   * conversation, so a chat's first "/" menu comes from Kanna's disk scan.
   */
  liveSkills(cwd: string): HarnessSkill[] {
    return this.commandsByCwd.get(cwd) ?? []
  }

  async startTurn(args: StartAntigravityTurnArgs): Promise<HarnessTurn> {
    const kannaTools = args.customTools ? createKannaMcpServer(args.customTools) : undefined
    let child: AntigravityChildProcess
    try {
      child = this.spawnProcess({ cwd: args.cwd, argv: ["acp"], ...(args.env ? { env: args.env } : {}) })
    } catch (error) {
      kannaTools?.close()
      throw error
    }

    const queue = new AsyncQueue<HarnessEvent>()
    const translator = new AntigravityUpdateTranslator({ skipPlanApproval: Boolean(args.skipPlanApproval) })
    const startedAt = Date.now()
    let stderr = ""
    let sessionId: string | null = null
    let cancelled = false
    let finished = false
    // A question or a plan the CLI has left with the user. See the end of `run`.
    let awaitingUser: InteractiveTool | null = null

    const emit = (events: HarnessEvent[]) => {
      for (const event of events) {
        const entry = event.type === "transcript" ? event.entry : undefined
        if (entry?.kind === "tool_call") awaitingUser = isInteractiveTool(entry.tool) ? entry.tool : null
        queue.push(event)
      }
    }

    const result = (isError: boolean, text: string, subtype: "success" | "error" | "cancelled" = isError ? "error" : "success"): HarnessEvent => ({
      type: "transcript",
      entry: timestamped({ kind: "result", subtype, isError, durationMs: Date.now() - startedAt, result: text }),
    })

    // The session is on disk and the next turn starts its own process.
    const stopProcess = () => {
      kannaTools?.close()
      try { child.stdin?.end() } catch { /* gone */ }
      try { child.kill() } catch { /* gone */ }
    }

    let markFinished: () => void = () => undefined
    const whenFinished = new Promise<void>((resolve) => { markFinished = resolve })
    const finish = (last: HarnessEvent | null) => {
      if (finished) return
      finished = true
      emit(translator.flush())
      if (translator.commands.length > 0) this.commandsByCwd.set(args.cwd, translator.commands)
      if (last) queue.push(last)
      queue.finish()
      stopProcess()
      markFinished()
    }

    const connection = new AcpConnection(child, {
      onNotification: (method, params) => {
        if (method !== "session/update" || finished) return
        emit(translator.push(asRecord(params)?.update))
      },
      onRequest: async (method, params) => {
        // Kanna has no approval prompt: a chat runs with full access, as it
        // does on every other provider. The server is started without
        // `--dangerously-skip-permissions` all the same, so that a stopped
        // turn can turn down what it is asked next.
        if (method === "session/request_permission") {
          return permissionOutcome(params, cancelled ? [] : ["allow_once", "allow_always"])
        }
        // No client capability is declared, so no file or terminal request should come.
        throw new Error(`Method not found: ${method}`)
      },
    })

    child.stderr?.on("data", (chunk: Buffer | string) => { stderr += chunk.toString() })
    child.once("error", (err) => {
      connection.close(err)
    })
    child.once("close", (code, signal) => {
      // A signal leads, so an out-of-memory kill reads as one (`isKilledBySigkill`).
      connection.close(new Error(describeProcessExit("agy", code, signal ?? null, stderr)))
    })

    const run = async () => {
      await connection.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        // Neither is offered: the agent reads, writes and runs commands itself.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "kanna", title: "Kanna", version: "1.0.0" },
      })

      const sessionParams = {
        cwd: args.cwd,
        mcpServers: kannaTools
          ? [{
              type: "http",
              name: "kanna",
              url: kannaTools.url,
              headers: Object.entries(kannaTools.headers).map(([name, value]) => ({ name, value })),
            }]
          : [],
      }
      let session: Record<string, unknown> | null
      if (args.sessionToken) {
        session = asRecord(await connection.request(args.forkSession ? "session/fork" : "session/resume", {
          ...sessionParams,
          sessionId: args.sessionToken,
        }))
      } else {
        session = asRecord(await connection.request("session/new", {
          ...sessionParams,
          // Only here. The append is saved with the session, and a resume
          // that sent it again would add a second copy on every turn.
          ...(args.instructions ? { _meta: { antigravity: { systemPrompt: { append: args.instructions } } } } : {}),
        }))
      }
      const resolvedSessionId = asString(session?.sessionId) ?? args.sessionToken
      if (!resolvedSessionId) throw new Error("Antigravity started no session")
      sessionId = resolvedSessionId
      queue.push({ type: "session_token", sessionToken: resolvedSessionId })

      // A resumed session comes back in the mode it was left in.
      await connection.request("session/set_mode", { sessionId, modeId: args.planMode ? "plan" : "default" })

      const availableModels = (Array.isArray(asRecord(session?.models)?.availableModels)
        ? asRecord(session?.models)!.availableModels as unknown[]
        : []
      ).flatMap((model) => asString(asRecord(model)?.modelId) ?? [])
      const wireModel = resolveAntigravityWireModel(availableModels, args.model, args.effort)
      if (!wireModel) {
        throw new Error(`Antigravity does not offer the model "${args.model}" to this account. Pick another model.`)
      }
      await connection.request("session/set_model", { sessionId, modelId: wireModel })

      emit([{
        type: "transcript",
        entry: timestamped({
          kind: "system_init",
          provider: "antigravity",
          model: args.model,
          tools: ["Bash", "Read", "Write", "Edit", "WebSearch", "TodoWrite", "Task"],
          agents: [],
          slashCommands: translator.commands.map((command) => command.name),
          mcpServers: kannaTools ? [{ name: "kanna", status: "connected" }] : [],
          debugRaw: JSON.stringify({ wireModel, session }),
        }),
      }])

      let content = args.content
      if (args.agentId) {
        const previous = args.sessionToken ? this.sessionAgentIds.get(args.sessionToken) : args.agentId
        if (previous !== args.agentId && args.agentCorrection) content = `${content.trim()}\n\n${args.agentCorrection}`
        this.sessionAgentIds.set(resolvedSessionId, args.agentId)
      }

      const response = asRecord(await connection.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: content }],
      }))
      return asString(response?.stopReason) ?? "end_turn"
    }

    void run().then(
      (stopReason) => {
        emit(translator.flush())
        if (stopReason === "cancelled" || cancelled) {
          finish(result(false, "", "cancelled"))
          return
        }
        const stopError = STOP_REASON_ERRORS[stopReason]
        if (stopError) {
          finish(result(true, stopError))
          return
        }
        // The CLI cannot hold a turn open for an answer: after `ask_question`,
        // or a plan handed over for approval, it ends the turn and takes the
        // reply as the next prompt. So the turn is parked here, which puts
        // the chat in waiting_for_user with the card live, and the agent's
        // respondTool queues the follow-up turn that carries the answer to
        // this session. Its own success result is held back meanwhile, so
        // the turn stays active.
        const parked = awaitingUser
        if (parked && args.onToolRequest) {
          stopProcess()
          void args.onToolRequest({ tool: parked }).then(
            () => finish(null),
            // The turn was already gone: close it the ordinary way.
            () => finish(result(false, "")),
          )
          return
        }
        // With nobody to approve it, the plan is the reply. The CLI's own
        // last words only say where the plan file is.
        if (args.skipPlanApproval && translator.planText) {
          emit([{ type: "transcript", entry: timestamped({ kind: "assistant_text", text: translator.planText }) }])
        }
        finish(result(false, ""))
      },
      (error) => {
        if (cancelled) {
          finish(result(false, "", "cancelled"))
          return
        }
        const message = (error as NodeJS.ErrnoException)?.code === "ENOENT"
          ? "The Antigravity CLI (`agy`) is not installed."
          : error instanceof Error ? error.message : String(error)
        finish(result(true, isAntigravityAuthError(message) ? ANTIGRAVITY_SIGN_IN_HINT : message))
      },
    )

    return {
      provider: "antigravity",
      stream: queue,
      interrupt: async () => {
        if (finished || cancelled) return
        cancelled = true
        if (!sessionId) {
          finish(result(false, "", "cancelled"))
          return
        }
        // The prompt request then answers with stopReason "cancelled", once
        // the CLI has stopped its tools and saved the conversation.
        connection.notify("session/cancel", { sessionId })
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          whenFinished,
          new Promise<void>((resolve) => { timer = setTimeout(resolve, 4_000) }),
        ])
        clearTimeout(timer)
      },
      close: () => {
        cancelled = true
        finish(null)
      },
    }
  }
}
