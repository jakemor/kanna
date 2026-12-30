import {
  query,
  type BackgroundTaskSummary,
  type CanUseTool,
  type HookCallback,
  type HookCallbackMatcher,
  type HookEvent,
  type PermissionResult,
  type Query,
  type SDKUserMessage,
  type SlashCommand,
} from "@anthropic-ai/claude-agent-sdk"
import { homedir } from "node:os"
import type {
  AgentProvider,
  AskUserQuestionItem,
  ChatAttachment,
  ChatSkillsSnapshot,
  CodexReasoningEffort,
  ContextWindowUsageSnapshot,
  HarnessSkill,
  ModelOptions,
  PendingToolSnapshot,
  KannaStatus,
  QueuedChatMessage,
  SubagentActivity,
  MessageSource,
  TranscriptEntry,
  WaitingOn,
} from "../shared/types"
import { normalizeToolCall } from "../shared/tools"
import type { ClientCommand } from "../shared/protocol"
import { secretRequestHeading, type RequestSecretsToolResult } from "../shared/secrets"
import { AsyncQueue } from "./async-queue"
import { resolveClaudeExecutable } from "./claude-executable"
import { projectFolderProblem, withClaudeLaunchDiagnostics } from "./claude-launch"
import { LOG_PREFIX } from "../shared/branding"
import { KannaToolRuntime, KannaToolEventFilter, type KannaToolHost } from "./kanna-tools"
import type { KannaToolGateway } from "./kanna-tool-gateway"
import { SecretsService } from "./secrets"
import { buildAttachedSecretsNotice } from "./attached-secrets"
import { SecretChain } from "./secret-chain"
import type { ChatOrchestrator } from "./orchestrator"
import { createClaudeKannaTools } from "./kanna-tool-adapters"
import { buildPromptRefusal } from "./agent-to-agent"
import type { PeerClient } from "./peer-client"
import { startPeerTurn } from "./peer-turn"
import type { PeerSocketPool } from "./peer-socket-pool"
import { EventStore } from "./event-store"
import { STRUCTURED_RESULT_TOOL_KINDS, type ChatRemote } from "./events"
import type { AnalyticsReporter } from "./analytics"
import { NoopAnalyticsReporter } from "./analytics"
import { CodexAppServerManager } from "./codex-app-server"
import { CursorCliManager } from "./cursor-cli"
import { AntigravityCliManager } from "./antigravity-cli"
import { fetchGrokAccountUsage, GrokCliManager } from "./grok-cli"
import { PiAgentManager, resolvePiConnection } from "./pi-agent"
import { type GenerateChatTitleResult, generateTitleForChatDetailed } from "./generate-title"
import type { ClaudeRateLimitInfoRaw, ClaudeUsageRaw } from "./usage-limits"
import type { HarnessEvent, HarnessToolRequest, HarnessTurn } from "./harness-types"
import {
  appendSystemMessageBlock,
  buildSkillSystemMessage,
  findSkillMentions,
  resolveSkillMentions,
  scanAntigravitySkills,
  scanClaudeSkills,
  scanCodexSkills,
  scanCursorSkills,
  scanGrokSkills,
  type SkillReference,
} from "./harness-skills"
import {
  buildKannaAgentCorrection,
  buildKannaAgentId,
} from "./attribution"
import { buildKannaSystemInstructions, buildKannaSystemMessage } from "./harness-instructions"
import {
  applyAntigravityModels,
  applyClaudeSdkModels,
  applyCodexModels,
  applyCursorModels,
  applyGrokModels,
  type ClaudeSdkModelInfo,
  cursorModelIdForOptions,
  getServerProviderCatalog,
  normalizeAntigravityModelOptions,
  normalizeClaudeModelOptions,
  normalizeCodexModelOptions,
  normalizeCursorModelOptions,
  normalizeGrokModelOptions,
  normalizePiModelOptions,
  normalizeServerModel,
  serviceTierFromModelOptions,
} from "./provider-catalog"
import type { ProviderModelCache } from "./provider-model-cache"
import { probeClaudeModels } from "./claude-model-probe"
import { providerHasKannaTools, resolveClaudeApiModelId } from "../shared/types"
import { fallbackTitleFromMessage } from "./generate-title"
import { asNumber, asRecord } from "../shared/json"
import { buildHandoffContext, buildHandoffMessageContent, type HandoffContext } from "./handoff"
import { checkSessionArtifact, type SessionArtifactStatus } from "./session-artifacts"
import { timestamped } from "./transcript"
import {
  isRepeatOom,
  outOfMemoryRepeatError,
  outOfMemoryResumeMessage,
  outOfMemoryTranscriptNote,
  OutOfMemoryWatch,
  providerProcessLabel,
  type OomKill,
} from "./out-of-memory"
import {
  findWorkflowOf,
  finishActivity,
  isDelegatedTask,
  linkWorkflowAgents,
  normalizeClaudeTaskMessage,
  pruneTaskLog,
  type SubagentActivityUpdate,
  type TaskStart,
} from "./background-tasks"
import {
  CLAUDE_SCHEDULED_JOB_TOOLS,
  ClaudeScheduledJobs,
  type ClaudeScheduledJobReport,
} from "./claude-scheduled-jobs"

export type { SubagentActivityUpdate } from "./background-tasks"

/**
 * Tools every Claude session gets. `EnterPlanMode` is deliberately absent — it
 * is added only in "Auto Plan" (see {@link claudeToolset}); without it Claude
 * cannot put itself into plan mode unprompted.
 *
 * `ExitPlanMode` stays in the base set even in Full Access: the user can flip a
 * live session into plan mode via `setPermissionMode` without a restart, and
 * without the exit tool they would be stranded there.
 *
 * `ToolSearch` must stay in the set: without it Claude Code has no way to
 * defer MCP tools, so it inlines every MCP server's full schemas into each
 * request and again after each compaction.
 */
const CLAUDE_BASE_TOOLSET = [
  "ToolSearch",
  "Skill",
  "WebFetch",
  "WebSearch",
  "Task",
  "TaskOutput",
  "Bash",
  "Glob",
  "Grep",
  "Read",
  "Edit",
  "Write",
  "TodoWrite",
  "KillShell",
  "Workflow",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "RemoteTrigger",
  "Monitor",
  "PushNotification",
  "AskUserQuestion",
  "ExitPlanMode",
] as const

/**
 * The SDK's `tools` allowlist is fixed at `query()` time (there is no runtime
 * tool-swap), so a change to `autoPlan` forces a session restart — see the
 * restart condition in {@link AgentCoordinator.startClaudeTurn}.
 */
export function claudeToolset(autoPlan: boolean): string[] {
  return autoPlan ? [...CLAUDE_BASE_TOOLSET, "EnterPlanMode"] : [...CLAUDE_BASE_TOOLSET]
}

/**
 * Append-only: the claude_code preset stays intact, Kanna's session
 * instructions ride on the end of it (see harness-instructions.ts).
 *
 * `snapshot: false` because by default the CLI records a session's system
 * prompt on its first request and sends that record on every resume, whatever
 * a later launch appends, until compaction. Kanna restarts a session to change
 * what it is told (a delegator flip, the model in the attribution), and under
 * the record the resumed session went on hearing the old text. Rendered fresh,
 * a resume after a change misses the prompt cache once, which the change
 * costs anyway.
 */
export function claudeSystemPrompt(model: string, delegator: boolean | undefined) {
  return {
    type: "preset" as const,
    preset: "claude_code" as const,
    append: buildKannaSystemInstructions(buildKannaAgentId("claude", model), { delegator }),
    snapshot: false,
  }
}

/**
 * The launch options that decide which MCP servers a Claude session loads.
 * With pre-configured servers off, `strictMcpConfig` (`--strict-mcp-config`)
 * drops the ones in `~/.claude.json`, `.mcp.json`, plugins and agent
 * frontmatter, and keeps only the SDK `mcpServers` Kanna passes, so its own
 * tools stay. claude.ai connectors are fetched apart from that config: the
 * CLI skips them for the `disableClaudeAiConnectors` setting or for
 * `ENABLE_CLAUDEAI_MCP_SERVERS=false`, and both are set.
 */
export function claudeLaunchOptions(args: {
  serviceTier?: "fast"
  disablePreconfiguredMcp?: boolean
  env: NodeJS.ProcessEnv
}): { settings: Record<string, boolean>; env: NodeJS.ProcessEnv; strictMcpConfig?: boolean } {
  const { CLAUDECODE: _, ...env } = args.env
  // fastMode must go through the flag-settings layer: the CLI only allows
  // fast mode in Agent SDK sessions when flagSettings.fastMode is true,
  // and an explicit false keeps a user-level settings.json from silently
  // enabling it while the UI shows "Standard".
  const settings = { enableWorkflows: true, fastMode: args.serviceTier === "fast" }
  if (!args.disablePreconfiguredMcp) return { settings, env }
  return {
    settings: { ...settings, disableClaudeAiConnectors: true },
    env: { ...env, ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
    strictMcpConfig: true,
  }
}

interface PendingToolRequest {
  toolUseId: string
  tool: HarnessToolRequest["tool"]
  resolve: (result: unknown) => void
  resultOwner?: "tool"
  validateResult?: (result: unknown) => void
  /** A `secrets.submit` is storing values for it; a second one waits its turn by being refused. */
  submitting?: boolean
}

function normalizePreviewText(text: string) {
  return text.replace(/\s+/g, " ").trim()
}

/**
 * One line of what the chat is waiting on, for the sidebar row and the system
 * notification that quotes it: the questions asked, or the plan's summary.
 */
function getToolRequestPreview(tool: PendingToolRequest["tool"]) {
  if (tool.toolKind === "ask_user_question") {
    const questions = tool.input.questions
      .map((question) => normalizePreviewText(question.question))
      .filter(Boolean)
    if (questions.length > 0) return questions.join(" ")
  }

  if (tool.toolKind === "request_secrets") {
    // The heading alone: the sidebar row has room for a few words.
    const title = normalizePreviewText(secretRequestHeading(tool.input).title)
    if (title) return title
  }

  if (tool.toolKind === "exit_plan_mode") {
    const summary = normalizePreviewText(tool.input.summary ?? "")
    if (summary) return summary
    const plan = normalizePreviewText(tool.input.plan ?? "")
    if (plan) return plan
  }

  return "Waiting for your response."
}

interface ActiveTurn {
  customTools?: KannaToolRuntime
  chatId: string
  provider: AgentProvider
  turn: HarnessTurn
  claudePromptSeq?: number
  /** The Claude session this turn runs in (`ClaudeSessionState.id`). See `runClaudeSession`'s cleanup. */
  claudeSessionId?: string
  model: string
  effort?: string
  serviceTier?: "fast"
  planMode: boolean
  autoPlan: boolean
  /** Its agent was told the chat is a delegator. See `turnDelegator`. */
  delegator: boolean
  status: KannaStatus
  pendingTool: PendingToolRequest | null
  /** `source` rides along so the follow-up turn is sent by whoever sent this one. */
  postToolFollowUp: { content: string; planMode: boolean; source?: MessageSource } | null
  /**
   * Another chat's agent sent the message that started this turn
   * (`ChatOrchestrator.isAgentToAgent`), so nobody is there to answer a
   * prompt and `requestToolInput` refuses every one. Decided once per turn.
   */
  agentToAgent?: boolean
  /** Who sent the message that started it, when not the user. */
  source?: MessageSource
  hasFinalResult: boolean
  cancelRequested: boolean
  cancelRecorded: boolean
  /** The user approved this turn's plan, so it is no longer read-only whatever `planMode` says. */
  planExited?: boolean
  /** A peer turn: the work runs on another machine (`ChatRecord.remote`). See `cancel`. */
  remote?: true
  /** `OutOfMemoryWatch.sample()` when the turn started, so a kill during it shows as a rise. */
  oomBaseline?: number | null
  /** Its process was OOM-killed and the turn is to be resumed once its stream has closed (`resumeAfterOom`). */
  oomResume?: OomKill
}

interface ClaudeSessionHandle {
  provider: "claude"
  stream: AsyncIterable<HarnessEvent>
  getAccountInfo?: () => Promise<any>
  getUsage?: () => Promise<ClaudeUsageRaw | null>
  interrupt: () => Promise<void>
  /** Stops one background task; the CLI then reports it ended as `stopped`. */
  stopTask?: (taskId: string) => Promise<void>
  close: () => void
  /** `promptId` rides on the message and comes back on the result that answers it. */
  sendPrompt: (content: string, promptId?: string) => Promise<void>
  /** Whether results are known to echo prompt ids before any has arrived. */
  echoesPromptIds?: boolean
  setModel: (model: string) => Promise<void>
  setPermissionMode: (planMode: boolean) => Promise<void>
  setFastMode?: (fastMode: boolean) => Promise<void>
  supportedModels?: () => Promise<ClaudeSdkModelInfo[]>
  supportedCommands?: () => Promise<SlashCommand[]>
}

interface ClaudeSessionState {
  id: string
  chatId: string
  session: ClaudeSessionHandle
  localPath: string
  model: string
  /**
   * The agent id baked into this session's system-prompt append. Frozen at
   * query() time — unlike `model`, which setModel() updates in place — so a
   * mismatch against the turn's model is exactly the drift the per-turn
   * correction exists to cover.
   */
  promptAgentId: string
  effort?: string
  serviceTier?: "fast"
  planMode: boolean
  autoPlan: boolean
  /** Baked into the system-prompt append, like `promptAgentId`. */
  delegator: boolean
  /** Fixed at `query()` time like the toolset: which MCP servers the process loaded. */
  disablePreconfiguredMcp: boolean
  sessionToken: string | null
  /** Crons and wakeups the CLI holds in memory for the model. Absent on test doubles. */
  scheduledJobs?: ClaudeScheduledJobs
  /** Closed by `closeIdleSession`; its stream's end is not the chat settling. */
  idleClosed?: boolean
  /** Called once this session's stream has ended and its cleanup is done. */
  onStreamEnd?: () => void
  accountInfoLoaded: boolean
  nextPromptSeq: number
  /** Prompts sent and not yet answered, oldest first. */
  pendingPrompts: Array<{ seq: number; id: string }>
  /** Results carry the ids of the prompts they answer (see takeAnsweredClaudePrompts). */
  echoesPromptIds: boolean
  /**
   * Set while a cancel is settling so in-flight stream entries (emitted
   * between cancel() and the interrupt landing) don't re-register an
   * active turn via resumeBackgroundTurn. Cleared on the next result or
   * interrupted entry, and whenever a new prompt is sent.
   */
  suppressResume: boolean
  /**
   * Prompt seqs whose turn was cancelled by the user (escape or steer).
   * The SDK reports an interrupt as an error result (subtype
   * error_during_execution, usually no text); results attributed to these
   * seqs are dropped instead of persisted, since cancel already appended an
   * "interrupted" entry. Unlike suppressResume, this survives a new prompt
   * being sent immediately after the cancel (the steer path).
   */
  cancelledPromptSeqs: Set<number>
}

/** A Claude model-list read: a list arrived, the last one was recent enough to skip, or none came. */
export type ClaudeModelProbeOutcome = "read" | "fresh" | "failed"

export interface AgentCoordinatorArgs {
  store: EventStore
  /** Where `request_secrets` answers are stored. Defaults to this machine's keychain under the store's data dir. */
  secrets?: SecretsService
  onStateChange: (chatId?: string, options?: { immediate?: boolean }) => void
  analytics?: AnalyticsReporter
  codexManager?: CodexAppServerManager
  cursorManager?: CursorCliManager
  grokManager?: GrokCliManager
  antigravityManager?: AntigravityCliManager
  piManager?: PiAgentManager
  /** Keeps each harness's last model list for the next boot. None in tests. */
  modelCache?: ProviderModelCache
  /** Reads Claude Code's model list without a turn. Defaults to the real prompt-less probe. */
  probeClaudeModels?: (cwd: string) => Promise<ClaudeSdkModelInfo[]>
  resolvePiConnection?: () => Promise<import("./pi-agent").PiConnection | null>
  generateTitle?: (messageContent: string, cwd: string) => Promise<GenerateChatTitleResult>
  startClaudeSession?: (args: {
    localPath: string
    model: string
    effort?: string
    serviceTier?: "fast"
    planMode: boolean
    autoPlan: boolean
    delegator?: boolean
    disablePreconfiguredMcp?: boolean
    sessionToken: string | null
    forkSession: boolean
    resumeSessionAt?: string
    customTools?: KannaToolHost
    env?: Record<string, string>
    onToolRequest: (request: HarnessToolRequest) => Promise<unknown>
    onRateLimitEvent?: (info: ClaudeRateLimitInfoRaw) => void
    onSubagentActivity?: (update: SubagentActivityUpdate) => void
    onScheduledJob?: (report: ClaudeScheduledJobReport) => void
  }) => Promise<ClaudeSessionHandle>
  /**
   * App settings' "Disable pre-configured MCP servers"
   * (`AppSettingsSnapshot.disablePreconfiguredMcp`). Read when a turn starts,
   * so a running turn keeps the servers it started with. Off when absent.
   */
  disablePreconfiguredMcp?: () => boolean
  /**
   * Serves each chat's Kanna tools to `kanna <tool>` in its agent's shell.
   * Without it (tests), harnesses get no tool credential in their environment.
   */
  toolGateway?: KannaToolGateway
  /**
   * Reaches the account's other machines, for the turns of chats that run on
   * one (`peer-turn.ts`). Without it such a chat's turn fails with a reason.
   */
  peer?: Pick<PeerClient, "callPeer" | "self">
  /** How often a peer turn reads the worker's chat. Tests shorten it. */
  peerPollMs?: number
  /**
   * This machine's sockets on its workers. A peer turn waits on the worker's
   * word over one, and reads on a timer when there is none (`peer-turn.ts`).
   */
  peerSockets?: Pick<PeerSocketPool, "subscribe">
  /**
   * Probe whether a provider's native session artifact still exists on disk.
   * Injectable so tests can force a "missing" session without touching the
   * filesystem. Defaults to the real {@link checkSessionArtifact}.
   */
  checkSessionArtifact?: (
    provider: AgentProvider,
    query: { cwd: string; sessionToken: string | null | undefined }
  ) => SessionArtifactStatus
  /** Tells an out-of-memory kill from any other crash. Defaults to the real kernel counters; tests fake it. */
  outOfMemory?: OutOfMemoryWatch
}


/**
 * Whether a provider's subagents are known only from its transcript. See
 * `AgentCoordinator.trackSubagentFromEntry`.
 */
function tracksSubagentsFromTranscript(provider: AgentProvider) {
  return provider !== "claude" && provider !== "codex"
}

function isClaudeSteerLoggingEnabled() {
  return process.env.KANNA_LOG_CLAUDE_STEER === "1"
}

/** How long a new turn waits for an idle-closed `claude` to exit before resuming anyway. */
const IDLE_CLOSE_WAIT_MS = 5_000
/** How long a settled chat's agent process stays up with nothing to do: T3 Code's value, for parity. */
export const IDLE_SESSION_TIMEOUT_MS = 30 * 60_000
/**
 * How long background work (a shell, a subagent) may hold an idle process
 * with nothing heard from the provider. Work that keeps reporting is never cut
 * off, but a shell that hangs would otherwise keep a few hundred MB alive for
 * good. T3 Code's value. Scheduled jobs are exempt: the model asked to be
 * woken then, however far off it is.
 */
export const MAX_IDLE_BACKGROUND_WAIT_MS = 4 * 60 * 60_000
/** Longest single wait on a scheduled job, well under setTimeout's 24.8-day ceiling. */
const MAX_SCHEDULED_JOB_WAIT_MS = 24 * 60 * 60_000

function logIdleClose(stage: "closed" | "skipped" | "deferred" | "wait-expired", details: Record<string, unknown>) {
  const line = `[kanna/idle-close] ${JSON.stringify({ stage, ...details })}`
  if (stage === "wait-expired") console.warn(line)
  else console.log(line)
}

function logClaudeSteer(stage: string, details?: Record<string, unknown>) {
  if (!isClaudeSteerLoggingEnabled()) return
  console.log("[kanna/claude-steer]", JSON.stringify({
    stage,
    ...details,
  }))
}

const STEERED_MESSAGE_PREFIX = `<system-message>
The user would like to inform you of something while you continue to work. Acknowledge receipt immediately with a text response, then continue with the task at hand, incorporating the user's feedback if needed.
</system-message>`

/**
 * Wire-only prompt that restarts a turn Kanna killed by shutting down (see
 * `AgentCoordinator.resumeInterruptedTurn`). The harness session carries the
 * original prompt and the work already done, so this only has to say what
 * happened and warn that the last thing it was doing may be half-finished —
 * the process died mid-tool-call as often as not.
 */
export const RESUME_AFTER_RESTART_MESSAGE = `<system-message>
Kanna restarted while you were working on this, so your process was stopped mid-task and is now back up. Continue the task you were on from where it left off.
Whatever you were doing last may not have completed — re-check the state of any file you were editing and any command you had running before assuming it finished.
</system-message>`

interface StartTurnArgs {
  chatId: string
  provider: AgentProvider
  content: string
  attachments: ChatAttachment[]
  model: string
  effort?: string
  serviceTier?: "fast"
  planMode: boolean
  autoPlan: boolean
  appendUserPrompt: boolean
  steered?: boolean
  /** Who sent the prompt, when not the user. Stamped on the transcript entry. */
  source?: MessageSource
  /** When a queued message was sent. Absent for one that starts as it is sent. */
  sentAt?: number
}

interface SendMessageOptions {
  provider?: AgentProvider
  model?: string
  modelOptions?: ModelOptions
  effort?: string
  planMode?: boolean
  autoPlan?: boolean
}

function stringFromUnknown(value: unknown) {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function buildSteeredMessageContent(content: string) {
  const trimmed = content.trim()
  if (trimmed.length === 0) {
    return STEERED_MESSAGE_PREFIX
  }
  // Slash invocations must stay at the very start of the message — claude
  // checks trim().startsWith("/") and pi checks startsWith("/") before
  // expanding — so the steer block trails instead of leading for them.
  if (trimmed.startsWith("/")) {
    return `${content}\n\n${STEERED_MESSAGE_PREFIX}`
  }
  return `${STEERED_MESSAGE_PREFIX}\n\n${content}`
}

export interface ConcurrentProjectChat {
  title: string
  transcriptPath: string
}

/**
 * Wire-only notice (never stored in the transcript — same pattern as the
 * codex/cursor skill failsafe) appended to the harness-bound prompt when
 * other chats have active turns in the same project directory.
 */
export function buildConcurrentAgentsNotice(chats: ConcurrentProjectChat[]): string | null {
  if (chats.length === 0) return null
  const lines = chats.map((chat) => `${chat.title}: ${chat.transcriptPath}`)
  return [
    "<system-message>there are other agents working in the current directory. Don't overwrite their work if builds fail, don't fix broken tests (as they may be stale while the other agent works) and expect changes between reads.",
    "",
    "Active chats & their transcripts can be found here:",
    ...lines,
    "</system-message>",
  ].join("\n")
}

function escapeXmlAttribute(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("\"", "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
}




export function buildAttachmentHintText(attachments: ChatAttachment[]) {
  if (attachments.length === 0) return ""

  const lines = attachments.map((attachment) => (
    `<attachment kind="${escapeXmlAttribute(attachment.kind)}" mime_type="${escapeXmlAttribute(attachment.mimeType)}" path="${escapeXmlAttribute(attachment.absolutePath)}" project_path="${escapeXmlAttribute(attachment.relativePath)}" size_bytes="${attachment.size}" display_name="${escapeXmlAttribute(attachment.displayName)}" />`
  ))

  return [
    "<kanna-attachments>",
    ...lines,
    "</kanna-attachments>",
  ].join("\n")
}

export function buildPromptText(content: string, attachments: ChatAttachment[]) {
  const attachmentHint = buildAttachmentHintText(attachments.filter((attachment) => attachment.kind !== "secret"))
  const secretsNotice = buildAttachedSecretsNotice(attachments)
  const hints = [attachmentHint, secretsNotice].filter((hint) => Boolean(hint))
  if (hints.length === 0) {
    return content.trim()
  }

  const trimmed = content.trim()
  return [
    trimmed || (attachmentHint ? "Please inspect the attached files." : "I attached secrets for you to use."),
    ...hints,
  ].join("\n\n").trim()
}

/**
 * The user's answers to an AskUserQuestion, as the prompt of a follow-up
 * turn for harnesses that cannot take the answer mid-turn. Answers are keyed
 * by question id when the question has one, else by its text.
 */
export function formatQuestionAnswersFollowUp(questions: AskUserQuestionItem[], result: unknown) {
  const answers = asRecord(asRecord(result)?.answers) ?? {}
  const lines = questions.map((question) => {
    const raw = (question.id ? answers[question.id] : undefined) ?? answers[question.question]
    const picked = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map(String).filter(Boolean)
    return `- ${question.question}\n  ${picked.length > 0 ? picked.join(", ") : "(no answer)"}`
  })
  return `Here are my answers to your questions:\n\n${lines.join("\n")}`
}

function discardedToolResult(
  tool: HarnessToolRequest["tool"]
) {
  if (tool.toolKind === "ask_user_question") {
    return {
      discarded: true,
      answers: {},
    }
  }

  return {
    discarded: true,
  }
}

export function normalizeClaudeUsageSnapshot(
  value: unknown,
  maxTokens?: number,
): ContextWindowUsageSnapshot | null {
  const usage = asRecord(value)
  if (!usage) return null

  const directInputTokens = asNumber(usage.input_tokens) ?? asNumber(usage.inputTokens) ?? 0
  const cacheCreationInputTokens =
    asNumber(usage.cache_creation_input_tokens) ?? asNumber(usage.cacheCreationInputTokens) ?? 0
  const cacheReadInputTokens =
    asNumber(usage.cache_read_input_tokens) ?? asNumber(usage.cacheReadInputTokens) ?? 0
  const outputTokens = asNumber(usage.output_tokens) ?? asNumber(usage.outputTokens) ?? 0
  const reasoningOutputTokens =
    asNumber(usage.reasoning_output_tokens) ?? asNumber(usage.reasoningOutputTokens)
  const toolUses = asNumber(usage.tool_uses) ?? asNumber(usage.toolUses)
  const durationMs = asNumber(usage.duration_ms) ?? asNumber(usage.durationMs)

  const inputTokens = directInputTokens + cacheCreationInputTokens + cacheReadInputTokens
  const usedTokens = inputTokens + outputTokens
  if (usedTokens <= 0) {
    return null
  }

  return {
    usedTokens,
    inputTokens,
    ...(cacheReadInputTokens > 0 ? { cachedInputTokens: cacheReadInputTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    lastUsedTokens: usedTokens,
    lastInputTokens: inputTokens,
    ...(cacheReadInputTokens > 0 ? { lastCachedInputTokens: cacheReadInputTokens } : {}),
    ...(outputTokens > 0 ? { lastOutputTokens: outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { lastReasoningOutputTokens: reasoningOutputTokens } : {}),
    ...(toolUses !== undefined ? { toolUses } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(typeof maxTokens === "number" && maxTokens > 0 ? { maxTokens } : {}),
    compactsAutomatically: false,
  }
}

export function maxClaudeContextWindowFromModelUsage(modelUsage: unknown): number | undefined {
  const record = asRecord(modelUsage)
  if (!record) return undefined

  let maxContextWindow: number | undefined
  for (const value of Object.values(record)) {
    const usage = asRecord(value)
    const contextWindow = asNumber(usage?.contextWindow) ?? asNumber(usage?.context_window)
    if (contextWindow === undefined) continue
    maxContextWindow = Math.max(maxContextWindow ?? 0, contextWindow)
  }
  return maxContextWindow
}

export function normalizeClaudeContextUsage(value: unknown): { usedTokens: number; maxTokens?: number } | null {
  const record = asRecord(value)
  if (!record) return null

  const usedTokens = asNumber(record.totalTokens)
  if (usedTokens === undefined || usedTokens <= 0) return null

  const maxTokens = asNumber(record.maxTokens)
  return {
    usedTokens,
    ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
  }
}

function getClaudeAssistantMessageUsageId(message: any): string | null {
  if (typeof message?.message?.id === "string" && message.message.id) {
    return message.message.id
  }
  if (typeof message?.uuid === "string" && message.uuid) {
    return message.uuid
  }
  return null
}

export function normalizeClaudeStreamMessage(
  message: any,
  options?: {
    /**
     * Ids of earlier tool calls whose kind renders `tool_use_result`
     * (`STRUCTURED_RESULT_TOOL_KINDS`). Only their results keep that field;
     * for every other tool it duplicates `content`.
     */
    structuredToolIds?: ReadonlySet<string>
  }
): TranscriptEntry[] {
  const entries = normalizeClaudeStreamMessageEntries(message, options)
  // Subagent (sidechain) messages arrive on the same iterator as the main
  // thread, told apart only by this id. Stamp it on everything the message
  // produced so readers can fold the subagent's work under its Agent row.
  const parentToolUseId = typeof message?.parent_tool_use_id === "string" && message.parent_tool_use_id
    ? message.parent_tool_use_id
    : undefined
  if (!parentToolUseId) return entries
  return entries.map((entry) => ({ ...entry, parentToolUseId }))
}

function normalizeClaudeStreamMessageEntries(
  message: any,
  options?: { structuredToolIds?: ReadonlySet<string> }
): TranscriptEntry[] {
  // Raw SDK JSON is kept only on system_init, for the raw JSON view. Tool
  // results used to carry it too, so `tool_use_result` could be lifted out
  // later; that copy held every screenshot twice and grew chats past 100 MB
  // on disk. Now the one field is stored on its own, and only where read.
  const messageId = typeof message.uuid === "string" ? message.uuid : undefined

  if (message.type === "system" && message.subtype === "init") {
    return [
      timestamped({
        kind: "system_init",
        messageId,
        provider: "claude",
        model: typeof message.model === "string" ? message.model : "unknown",
        tools: Array.isArray(message.tools) ? message.tools : [],
        agents: Array.isArray(message.agents) ? message.agents : [],
        slashCommands: Array.isArray(message.slash_commands)
          ? message.slash_commands.filter((entry: string) => !entry.startsWith("._"))
          : [],
        mcpServers: Array.isArray(message.mcp_servers) ? message.mcp_servers : [],
        debugRaw: JSON.stringify(message),
      }),
    ]
  }

  if (message.type === "assistant" && Array.isArray(message.message?.content)) {
    const entries: TranscriptEntry[] = []
    for (const content of message.message.content) {
      if (content.type === "text" && typeof content.text === "string") {
        entries.push(timestamped({
          kind: "assistant_text",
          messageId,
          text: content.text,
        }))
      }
      if (content.type === "tool_use" && typeof content.name === "string" && typeof content.id === "string") {
        entries.push(timestamped({
          kind: "tool_call",
          messageId,
          tool: normalizeToolCall({
            toolName: content.name,
            toolId: content.id,
            input: (content.input ?? {}) as Record<string, unknown>,
          }),
        }))
      }
    }
    return entries
  }

  if (message.type === "user" && Array.isArray(message.message?.content)) {
    const entries: TranscriptEntry[] = []
    for (const content of message.message.content) {
      if (content.type === "tool_result" && typeof content.tool_use_id === "string") {
        const structured = options?.structuredToolIds?.has(content.tool_use_id)
          ? message.tool_use_result
          : undefined
        entries.push(timestamped({
          kind: "tool_result",
          messageId,
          toolId: content.tool_use_id,
          content: content.content,
          isError: Boolean(content.is_error),
          ...(structured !== undefined ? { structuredResult: structured } : {}),
        }))
      }
      if (message.message.role === "user" && typeof message.message.content === "string") {
        entries.push(timestamped({
          kind: "compact_summary",
          messageId,
          summary: message.message.content,
        }))
      }
    }
    return entries
  }

  if (message.type === "result") {
    if (message.subtype === "cancelled") {
      return [timestamped({ kind: "interrupted", messageId })]
    }
    return [
      timestamped({
        kind: "result",
        messageId,
        subtype: message.is_error ? "error" : "success",
        isError: Boolean(message.is_error),
        durationMs: typeof message.duration_ms === "number" ? message.duration_ms : 0,
        result: typeof message.result === "string" ? message.result : stringFromUnknown(message.result),
        costUsd: typeof message.total_cost_usd === "number" ? message.total_cost_usd : undefined,
      }),
    ]
  }

  if (message.type === "system" && message.subtype === "status" && typeof message.status === "string") {
    return [timestamped({ kind: "status", messageId, status: message.status })]
  }

  if (message.type === "system" && message.subtype === "compact_boundary") {
    return [timestamped({ kind: "compact_boundary", messageId })]
  }

  if (message.type === "system" && message.subtype === "context_cleared") {
    return [timestamped({ kind: "context_cleared", messageId })]
  }

  if (
    message.type === "user" &&
    message.message?.role === "user" &&
    typeof message.message.content === "string" &&
    message.message.content.startsWith("This session is being continued")
  ) {
    return [timestamped({ kind: "compact_summary", messageId, summary: message.message.content })]
  }

  return []
}

function claudeResultPromptIds(message: any): string[] | undefined {
  if (Array.isArray(message.user_message_uuids)) {
    const ids = message.user_message_uuids.filter((id: unknown): id is string => typeof id === "string")
    if (ids.length > 0) return ids
  }
  return typeof message.user_message_uuid === "string" && message.user_message_uuid
    ? [message.user_message_uuid]
    : undefined
}

async function* createClaudeHarnessStream(
  q: Query,
  hooks?: {
    onCommandsChanged?: (commands: SlashCommand[]) => void
    onRateLimitEvent?: (info: ClaudeRateLimitInfoRaw) => void
    /** A background task started, reported progress, or ended. */
    onTaskActivity?: (update: SubagentActivityUpdate) => void
  }
): AsyncGenerator<HarnessEvent> {
  let seenAssistantUsageIds = new Set<string>()
  let latestUsageSnapshot: ContextWindowUsageSnapshot | null = null
  let lastKnownContextWindow: number | undefined
  // The call always streams before its result, so by the time the result
  // arrives this says whether its `tool_use_result` is worth keeping.
  const structuredToolIds = new Set<string>()

  for await (const sdkMessage of q as AsyncIterable<any>) {
    const sessionToken = typeof sdkMessage.session_id === "string" ? sdkMessage.session_id : null
    if (sessionToken) {
      yield { type: "session_token", sessionToken }
    }

    // Mid-session command/skill list changes are pushed by the SDK; per its
    // docs the payload must REPLACE any cached list (a supportedCommands()
    // re-fetch would return the stale initialize-time list).
    if (sdkMessage?.type === "system" && sdkMessage.subtype === "commands_changed" && Array.isArray(sdkMessage.commands)) {
      hooks?.onCommandsChanged?.(sdkMessage.commands as SlashCommand[])
    }

    // Subscription rate-limit utilization pushed on turns (claude.ai plans).
    if (sdkMessage?.type === "rate_limit_event" && sdkMessage.rate_limit_info) {
      hooks?.onRateLimitEvent?.(sdkMessage.rate_limit_info as ClaudeRateLimitInfoRaw)
    }

    // Task reports are live state, not conversation: they go to the chat's
    // task registry and never into the transcript. A workflow reports every
    // few seconds for as long as it runs.
    if (hooks?.onTaskActivity) {
      const task = normalizeClaudeTaskMessage(sdkMessage)
      if (task) hooks.onTaskActivity(task)
    }

    // Per-step usage lives on the nested API message (`sdkMessage.message.usage`);
    // SDKAssistantMessage has no top-level `usage`. Skip sidechain/subagent
    // messages (`parent_tool_use_id` set) — their usage reflects the subagent's
    // own context window, not the main thread's.
    if (sdkMessage?.type === "assistant" && sdkMessage.parent_tool_use_id == null) {
      const usageId = getClaudeAssistantMessageUsageId(sdkMessage)
      const usageSnapshot = normalizeClaudeUsageSnapshot(
        sdkMessage.message?.usage ?? sdkMessage.usage,
        lastKnownContextWindow,
      )
      if (usageId && usageSnapshot && !seenAssistantUsageIds.has(usageId)) {
        seenAssistantUsageIds.add(usageId)
        latestUsageSnapshot = usageSnapshot
        yield {
          type: "transcript",
          entry: timestamped({
            kind: "context_window_updated",
            usage: usageSnapshot,
          }),
        }
      }
    }

    if (sdkMessage?.type === "result") {
      const resultContextWindow = maxClaudeContextWindowFromModelUsage(sdkMessage.modelUsage)
      if (resultContextWindow !== undefined) {
        lastKnownContextWindow = resultContextWindow
      }

      // The result message's `usage` is *cumulative* across every step of the
      // query() call (each step re-counts the whole cached context), so it is
      // never the current context length. Only surface it as
      // `totalProcessedTokens`.
      const accumulatedUsage = normalizeClaudeUsageSnapshot(
        sdkMessage.usage,
        resultContextWindow ?? lastKnownContextWindow,
      )

      // Exact /context parity: ask the CLI for the authoritative breakdown of
      // the current context window. Falls back to the last main-thread
      // per-step snapshot when the control request is unavailable (old CLI,
      // closed transport, timeout).
      const contextUsage = normalizeClaudeContextUsage(
        await Promise.race([
          q.getContextUsage().catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
        ]),
      )

      const baseUsage: ContextWindowUsageSnapshot | null = contextUsage
        ? {
            ...(latestUsageSnapshot ?? { compactsAutomatically: false }),
            usedTokens: contextUsage.usedTokens,
            ...(contextUsage.maxTokens !== undefined ? { maxTokens: contextUsage.maxTokens } : {}),
          }
        : latestUsageSnapshot

      const finalUsage = baseUsage
        ? {
            ...baseUsage,
            ...(baseUsage.maxTokens === undefined
              && typeof (resultContextWindow ?? lastKnownContextWindow) === "number"
              ? { maxTokens: resultContextWindow ?? lastKnownContextWindow }
              : {}),
            ...(accumulatedUsage && accumulatedUsage.usedTokens > baseUsage.usedTokens
              ? { totalProcessedTokens: accumulatedUsage.usedTokens }
              : {}),
          }
        : null

      if (finalUsage) {
        yield {
          type: "transcript",
          entry: timestamped({
            kind: "context_window_updated",
            usage: finalUsage,
          }),
        }
      }

      seenAssistantUsageIds = new Set<string>()
      latestUsageSnapshot = null
    }

    const promptIds = sdkMessage?.type === "result" ? claudeResultPromptIds(sdkMessage) : undefined
    for (const entry of normalizeClaudeStreamMessage(sdkMessage, { structuredToolIds })) {
      if (entry.kind === "tool_call" && STRUCTURED_RESULT_TOOL_KINDS.has(entry.tool.toolKind)) {
        structuredToolIds.add(entry.tool.toolId)
      }
      yield promptIds ? { type: "transcript", entry, promptIds } : { type: "transcript", entry }
    }
  }
}

/**
 * SDK hooks that back up the task stream (see background-tasks.ts).
 *
 * The stream announces every task as it starts and ends. The hooks are the
 * safety net for an end that never lands. `SubagentStop` closes a Task
 * subagent. `Stop` fires when the main agent stops and carries
 * `background_tasks`, the work still registered on the session. That is the
 * sweep: whatever it doesn't name has ended, however it ended.
 *
 * There is no `SubagentStart`: `task_started` announces the same agent under
 * the same id, with its tool call. The hook also fires for every agent a
 * workflow runs, which belong on the workflow's card, not as rows of their own.
 *
 * The same two report the model's scheduled jobs (claude-scheduled-jobs.ts):
 * `PostToolUse`, which fires only for a call that succeeded, for each
 * `CronCreate` / `CronDelete` / `ScheduleWakeup`, and `Stop`'s
 * `session_crons`, the CLI's own list of them.
 *
 * Every hook returns `{}`: these observe, they never block or steer the model.
 */
export function subagentHooks(
  onActivity: (update: SubagentActivityUpdate) => void,
  onScheduledJob?: (report: ClaudeScheduledJobReport) => void
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const one = (hook: HookCallback): HookCallbackMatcher[] => [{ hooks: [hook] }]

  const sweep = (input: { background_tasks?: BackgroundTaskSummary[] }) => {
    onActivity({
      kind: "inFlight",
      ids: (input.background_tasks ?? []).map((task) => ({
        id: task.id,
        type: task.type,
        label: task.agent_type || task.name || task.command || task.description || task.type,
      })),
    })
  }

  return {
    SubagentStop: one(async (input) => {
      if (input.hook_event_name !== "SubagentStop") return {}
      onActivity({ kind: "stopped", id: input.agent_id, failed: false })
      return {}
    }),
    Stop: one(async (input) => {
      if (input.hook_event_name !== "Stop") return {}
      sweep(input)
      // Absent from CLIs older than the field: keep what PostToolUse gave.
      if (Array.isArray(input.session_crons)) {
        onScheduledJob?.({
          kind: "sessionCrons",
          crons: input.session_crons.map((cron) => ({ id: cron.id, schedule: cron.schedule, recurring: cron.recurring })),
        })
      }
      return {}
    }),
    ...(onScheduledJob ? {
      PostToolUse: [{
        matcher: `^(${CLAUDE_SCHEDULED_JOB_TOOLS.join("|")})$`,
        hooks: [async (input) => {
          if (input.hook_event_name !== "PostToolUse") return {}
          onScheduledJob({
            kind: "toolSucceeded",
            toolName: input.tool_name,
            toolUseId: input.tool_use_id,
            input: input.tool_input,
            response: input.tool_response,
          })
          return {}
        }],
      }],
    } : {}),
  }
}

/**
 * Claude's permission hook. Every tool runs except the two that wait on the
 * user, which go to `onToolRequest` (`AgentCoordinator.requestToolInput`).
 */
export function claudeCanUseTool(onToolRequest: (request: HarnessToolRequest) => Promise<unknown>): CanUseTool {
  return async (toolName, input, options) => {
    if (toolName !== "AskUserQuestion" && toolName !== "ExitPlanMode") {
      return {
        behavior: "allow",
        updatedInput: input,
      }
    }

    const tool = normalizeToolCall({
      toolName,
      toolId: options.toolUseID,
      input: (input ?? {}) as Record<string, unknown>,
    })

    if (tool.toolKind !== "ask_user_question" && tool.toolKind !== "exit_plan_mode") {
      return {
        behavior: "deny",
        message: "Unsupported tool request",
      }
    }

    let result: unknown
    try {
      result = await onToolRequest({ tool })
    } catch (error) {
      // A refused request (`requestToolInput`): the model reads the message
      // as the tool's error.
      return {
        behavior: "deny",
        message: error instanceof Error ? error.message : String(error),
      } satisfies PermissionResult
    }

    if (tool.toolKind === "ask_user_question") {
      const record = result && typeof result === "object" ? result as Record<string, unknown> : {}
      return {
        behavior: "allow",
        updatedInput: {
          ...(tool.rawInput ?? {}),
          questions: record.questions ?? tool.input.questions,
          answers: record.answers ?? result,
        },
      } satisfies PermissionResult
    }

    const record = result && typeof result === "object" ? result as Record<string, unknown> : {}
    const confirmed = Boolean(record.confirmed)
    if (confirmed) {
      return {
        behavior: "allow",
        updatedInput: {
          ...(tool.rawInput ?? {}),
          ...record,
        },
      } satisfies PermissionResult
    }

    return {
      behavior: "deny",
      message: typeof record.message === "string"
        ? `User wants to suggest edits to the plan: ${record.message}`
        : "User wants to suggest edits to the plan before approving.",
    } satisfies PermissionResult
  }
}

async function startClaudeSession(args: {
  localPath: string
  model: string
  effort?: string
  serviceTier?: "fast"
  planMode: boolean
  autoPlan: boolean
  /** The chat is a delegator, which its system prompt says. See `ChatRecord.delegator`. */
  delegator?: boolean
  /** Load only Kanna's MCP server (`AppSettingsSnapshot.disablePreconfiguredMcp`). */
  disablePreconfiguredMcp?: boolean
  sessionToken: string | null
  forkSession: boolean
  /**
   * With `forkSession`: the source session's last message the fork keeps
   * (`ChatRecord.pendingForkAt`). Without it the SDK copies the whole session
   * as it is now, turns the source ran since the fork was made included.
   */
  resumeSessionAt?: string
  customTools?: KannaToolHost
  /** Added to the CLI's environment, for its shell: the chat's `kanna <tool>` credential (kanna-tool-gateway.ts). */
  env?: Record<string, string>
  onToolRequest: (request: HarnessToolRequest) => Promise<unknown>
  onRateLimitEvent?: (info: ClaudeRateLimitInfoRaw) => void
  /**
   * Delegated work starting, progressing, finishing, or — on Stop — the
   * authoritative list of what is still in flight. Driven by the task stream
   * (background-tasks.ts) and SDK hooks (`subagentHooks`).
   */
  onSubagentActivity?: (update: SubagentActivityUpdate) => void
  /** A cron or wakeup made or removed, or the CLI's list of them at a Stop. */
  onScheduledJob?: (report: ClaudeScheduledJobReport) => void
}): Promise<ClaudeSessionHandle> {
  const canUseTool = claudeCanUseTool(args.onToolRequest)

  // A missing folder would surface as the SDK's "binary does not match this
  // system's libc" (claude-launch.ts), so it's caught here, by name.
  const folderProblem = projectFolderProblem(args.localPath)
  if (folderProblem) {
    console.warn(`${LOG_PREFIX} claude: not starting, ${folderProblem}`)
    throw new Error(folderProblem)
  }
  // The user's own `claude`, never the SDK's pinned copy (claude-executable.ts).
  const claudeExecutable = await resolveClaudeExecutable()
  if (!claudeExecutable.ok) throw new Error(claudeExecutable.message)
  const promptQueue = new AsyncQueue<SDKUserMessage>()
  let promptQueueClosed = false

  const q = query({
    prompt: promptQueue,
    options: {
      cwd: args.localPath,
      model: args.model,
      effort: args.effort as "low" | "medium" | "high" | "max" | undefined,
      resume: args.sessionToken ?? undefined,
      forkSession: args.forkSession,
      ...(args.forkSession && args.resumeSessionAt ? { resumeSessionAt: args.resumeSessionAt } : {}),
      permissionMode: args.planMode ? "plan" : "acceptEdits",
      canUseTool,
      ...(args.customTools ? {
        mcpServers: { kanna: createClaudeKannaTools(args.customTools) },
      } : {}),
      tools: claudeToolset(args.autoPlan),
      ...(args.onSubagentActivity ? { hooks: subagentHooks(args.onSubagentActivity, args.onScheduledJob) } : {}),
      // By default the SDK forwards only a subagent's tool calls. Its text
      // (what it is doing, and its final report) completes the nested view
      // under the Agent row; the normalizer stamps it with parent_tool_use_id
      // like the rest.
      forwardSubagentText: true,
      settingSources: ["user", "project", "local"],
      systemPrompt: claudeSystemPrompt(args.model, args.delegator),
      ...claudeLaunchOptions({
        serviceTier: args.serviceTier,
        disablePreconfiguredMcp: args.disablePreconfiguredMcp,
        env: { ...process.env, ...args.env },
      }),
      pathToClaudeCodeExecutable: claudeExecutable.path,
    },
  })

  // Latest command list pushed via system/commands_changed; null until the
  // first push. supportedCommands() below prefers this over a q re-fetch.
  const commandsRef: { current: SlashCommand[] | null } = { current: null }

  return {
    provider: "claude",
    // A readable version passed the minimum-version gate, and every CLI from
    // that version on echoes prompt ids. An override wrapper reports none.
    echoesPromptIds: claudeExecutable.version !== null,
    stream: withClaudeLaunchDiagnostics(createClaudeHarnessStream(q, {
      onCommandsChanged: (commands) => {
        commandsRef.current = commands
      },
      onRateLimitEvent: args.onRateLimitEvent,
      onTaskActivity: args.onSubagentActivity,
    }), { binaryPath: claudeExecutable.path, cwd: args.localPath }),
    getAccountInfo: async () => {
      try {
        return await q.accountInfo()
      } catch {
        return null
      }
    },
    getUsage: async () => {
      try {
        const anyQ = q as unknown as {
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: () => Promise<ClaudeUsageRaw>
        }
        if (typeof anyQ.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== "function") {
          return null
        }
        return await Promise.race([
          anyQ.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
        ])
      } catch {
        return null
      }
    },
    interrupt: async () => {
      await q.interrupt()
    },
    stopTask: async (taskId: string) => {
      await q.stopTask(taskId)
    },
    sendPrompt: async (content: string, promptId?: string) => {
      if (promptQueueClosed) {
        throw new Error("Cannot push to a closed queue")
      }
      promptQueue.push({
        type: "user",
        message: {
          role: "user",
          content,
        },
        parent_tool_use_id: null,
        session_id: args.sessionToken ?? "",
        ...(promptId ? { uuid: promptId as SDKUserMessage["uuid"] } : {}),
      })
    },
    setModel: async (model: string) => {
      await q.setModel(model)
    },
    setPermissionMode: async (planMode: boolean) => {
      await q.setPermissionMode(planMode ? "plan" : "acceptEdits")
    },
    setFastMode: async (fastMode: boolean) => {
      await q.applyFlagSettings({ fastMode })
    },
    supportedModels: async () => await q.supportedModels(),
    supportedCommands: async () => commandsRef.current ?? await q.supportedCommands(),
    close: () => {
      promptQueueClosed = true
      promptQueue.finish()
      q.close()
    },
  }
}

export class AgentCoordinator {
  private readonly store: EventStore
  private readonly onStateChange: (chatId?: string, options?: { immediate?: boolean }) => void
  private readonly analytics: AnalyticsReporter
  private readonly codexManager: CodexAppServerManager
  private readonly cursorManager: CursorCliManager
  private readonly grokManager: GrokCliManager
  private readonly antigravityManager: AntigravityCliManager
  private readonly piManager: PiAgentManager
  private readonly resolvePiConnection: () => Promise<import("./pi-agent").PiConnection | null>
  private readonly generateTitle: (messageContent: string, cwd: string) => Promise<GenerateChatTitleResult>
  private readonly startClaudeSessionFn: NonNullable<AgentCoordinatorArgs["startClaudeSession"]>
  private readonly checkSessionArtifactFn: NonNullable<AgentCoordinatorArgs["checkSessionArtifact"]>
  private readonly disablePreconfiguredMcp: () => boolean
  private readonly toolGateway: KannaToolGateway | null
  private readonly peer: Pick<PeerClient, "callPeer" | "self"> | null
  private readonly peerSockets: Pick<PeerSocketPool, "subscribe"> | undefined
  private readonly outOfMemory: OutOfMemoryWatch
  private readonly peerPollMs: number | undefined
  private secretsService: SecretsService | null
  private reportBackgroundError: ((message: string) => void) | null = null
  private onClaudeRateLimit: ((info: ClaudeRateLimitInfoRaw) => void) | null = null
  private readonly modelCache: ProviderModelCache | null
  private cursorModelCatalogApplied = false
  private grokModelCatalogApplied = false
  private antigravityModelCatalogApplied = false
  private codexModelCatalogRefresh: Promise<void> | null = null
  private claudeModelCatalogProbe: Promise<ClaudeModelProbeOutcome> | null = null
  /** When a Claude model list last arrived, from a probe or a chat's session. */
  private claudeModelsReadAt = 0
  private readonly probeClaudeModelsFn: (cwd: string) => Promise<ClaudeSdkModelInfo[]>
  readonly activeTurns = new Map<string, ActiveTurn>()
  /** Whose secrets a chat may use beyond its own project's. See `secret-chain.ts`. */
  readonly secretChain = new SecretChain({
    store: { getChat: (chatId) => this.store.getChat(chatId), getClientTranscript: (chatId, from) => this.store.getClientTranscript(chatId, from), getTranscriptLength: (chatId) => this.store.getTranscriptLength(chatId) },
    secrets: () => this.secrets,
    liveTurn: (chatId) => this.activeTurns.get(chatId) ?? null,
  })
  readonly drainingStreams = new Map<string, { turn: HarnessTurn }>()
  /**
   * Delegated work per chat, keyed by the provider's agent id: a log that
   * runs across turns. Finished entries stay, so the widgets can say what ran
   * whether its turn is going or over, until newer ones push them out
   * (`pruneTaskLog`). In memory only: a restart starts it empty.
   */
  private readonly subagents = new Map<string, Map<string, SubagentActivity>>()
  /**
   * Tasks the CLI called housekeeping when they started, per chat. The Stop
   * sweep lists them with everything else and can't say which they are, so
   * without this it would surface them as work.
   */
  private readonly ambientTaskIds = new Map<string, Set<string>>()
  /**
   * Foreground shells per chat, held back from the log with the time they
   * started, so one moved to the background gets its row from its real start.
   * Each leaves at its end, or at the Stop sweep, when no foreground step can
   * still be running.
   */
  private readonly foregroundTasks = new Map<string, Map<string, { task: TaskStart; startedAt: number }>>()
  readonly claudeSessions = new Map<string, ClaudeSessionState>()
  /**
   * Chats with a turn on its way: a start in progress, a queue drain, a steer
   * between its cancel and its new turn. `activeTurns` has a gap at each of
   * those, and a chat read as idle inside one would be reported finished.
   */
  private readonly startingTurns = new Map<string, number>()
  /** Per chat: the timer that closes its agent process once it has sat idle. */
  private readonly idleCloseTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /**
   * Per chat: an idle close whose Claude stream has not ended yet. A turn that
   * arrives meanwhile waits on it, so the resumed process never overlaps the
   * one that is exiting.
   */
  private readonly idleClosing = new Map<string, Promise<void>>()
  /**
   * Per chat: when an idle check first found background work holding the
   * process, with nothing heard from the provider since (T3's `pinnedSinceMs`).
   */
  private readonly idleWaitingSince = new Map<string, number>()
  private shuttingDown = false
  /**
   * Chats, schedules and the links between them. Set after construction,
   * because the orchestrator is built on top of this coordinator.
   */
  orchestration: ChatOrchestrator | null = null
  /**
   * Fired when a chat has no turn left to run: its turn ended and nothing
   * queued started another. Not fired for a steer or a shutdown, where the
   * turn that ended is about to be replaced.
   */
  onChatSettled?: (chatId: string) => void
  /** Fired when someone stops a chat on purpose, as against a steer or a shutdown. */
  onChatStopped?: (chatId: string) => void

  constructor(args: AgentCoordinatorArgs) {
    this.store = args.store
    this.onStateChange = args.onStateChange
    this.analytics = args.analytics ?? NoopAnalyticsReporter
    this.codexManager = args.codexManager ?? new CodexAppServerManager()
    // Optional: test stand-ins for the manager predate it.
    this.codexManager.setTaskActivityListener?.((chatId, update) => this.applySubagentActivity(chatId, update))
    this.codexManager.setProviderActivityListener?.((chatId) => this.touchIdleClose(chatId))
    this.cursorManager = args.cursorManager ?? new CursorCliManager()
    this.grokManager = args.grokManager ?? new GrokCliManager()
    this.antigravityManager = args.antigravityManager ?? new AntigravityCliManager()
    this.piManager = args.piManager ?? new PiAgentManager()
    this.modelCache = args.modelCache ?? null
    this.resolvePiConnection = args.resolvePiConnection ?? resolvePiConnection
    this.generateTitle = args.generateTitle ?? generateTitleForChatDetailed
    this.startClaudeSessionFn = args.startClaudeSession ?? startClaudeSession
    this.probeClaudeModelsFn = args.probeClaudeModels ?? probeClaudeModels
    this.checkSessionArtifactFn = args.checkSessionArtifact ?? checkSessionArtifact
    this.disablePreconfiguredMcp = args.disablePreconfiguredMcp ?? (() => false)
    this.toolGateway = args.toolGateway ?? null
    this.secretsService = args.secrets ?? null
    this.peer = args.peer ?? null
    this.peerPollMs = args.peerPollMs
    this.peerSockets = args.peerSockets
    this.outOfMemory = args.outOfMemory ?? new OutOfMemoryWatch()
    this.outOfMemory.start()
  }

  /** Made on first use, so a coordinator that never sees a secret never touches a keychain. */
  get secrets(): SecretsService {
    this.secretsService ??= new SecretsService({ dataDir: this.store.dataDir })
    return this.secretsService
  }

  setBackgroundErrorReporter(report: ((message: string) => void) | null) {
    this.reportBackgroundError = report
  }

  /** Register a sink for pushed Claude rate-limit events (usage page). */
  setClaudeRateLimitListener(listener: ((info: ClaudeRateLimitInfoRaw) => void) | null) {
    this.onClaudeRateLimit = listener
  }

  /**
   * Read Claude subscription usage on demand. Reuses a live session's query
   * when one exists; otherwise spawns a short-lived probe. Returns null when
   * unavailable (no method / timeout / not a subscription session).
   */
  async fetchClaudeUsage(): Promise<ClaudeUsageRaw | null> {
    for (const state of this.claudeSessions.values()) {
      if (state.session.getUsage) {
        const usage = await state.session.getUsage()
        if (usage) return usage
      }
    }
    let probe: ClaudeSessionHandle | null = null
    try {
      probe = await this.startClaudeSessionFn({
        localPath: homedir(),
        // Model choice is irrelevant for the usage read; use the catalog default.
        model: "sonnet",
        planMode: false,
        autoPlan: false,
        sessionToken: null,
        forkSession: false,
        onToolRequest: async () => ({}),
      })
      return (await probe.getUsage?.()) ?? null
    } catch {
      return null
    } finally {
      probe?.close()
    }
  }

  /** Read Codex account rate limits on demand (reuses a live app-server or probes). */
  async fetchCodexRateLimits() {
    return await this.codexManager.readAccountRateLimits(homedir())
  }

  async fetchGrokUsage() {
    return await fetchGrokAccountUsage()
  }

  async refreshGrokModelCatalog() {
    if (this.grokModelCatalogApplied) return
    try {
      const models = await this.grokManager.listModels()
      this.grokModelCatalogApplied = true
      void this.modelCache?.record("grok", models)
      if (applyGrokModels(models)) {
        this.emitStateChange(undefined, { immediate: true })
      }
    } catch {
      // grok missing or signed out — keep the static catalog.
    }
  }

  async fetchAntigravityUsage() {
    return await this.antigravityManager.fetchUsage()
  }

  async refreshAntigravityModelCatalog() {
    if (this.antigravityModelCatalogApplied) return
    try {
      const models = await this.antigravityManager.listModels()
      this.antigravityModelCatalogApplied = true
      void this.modelCache?.record("antigravity", models)
      if (applyAntigravityModels(models)) {
        this.emitStateChange(undefined, { immediate: true })
      }
    } catch {
      // agy missing or signed out — keep the static catalog.
    }
  }

  getCodexManager() {
    return this.codexManager
  }

  getResourceCounts() {
    return {
      activeTurns: this.activeTurns.size,
      drainingStreams: this.drainingStreams.size,
      claudeSessions: this.claudeSessions.size,
      ...this.codexManager.getResourceCounts(),
      ...this.piManager.getResourceCounts(),
    }
  }

  dispose() {
    for (const timer of this.idleCloseTimers.values()) clearTimeout(timer)
    this.idleCloseTimers.clear()
    for (const session of this.claudeSessions.values()) session.session.close()
    this.claudeSessions.clear()
    for (const stream of this.drainingStreams.values()) stream.turn.close()
    this.drainingStreams.clear()
    this.codexManager.stopAll()
    this.piManager.dispose()
    this.outOfMemory.stop()
  }

  getActiveStatuses() {
    const statuses = new Map<string, KannaStatus>()
    for (const [chatId, turn] of this.activeTurns.entries()) {
      statuses.set(chatId, turn.status)
    }
    return statuses
  }

  /**
   * What the sidebar and the chat page show: the turns in flight, plus every
   * chat whose own turn has ended while work it handed off is still going.
   *
   * Read off the task log, but not every running row there counts: a chat is
   * waiting on work it gave another agent (`hasDelegatedWork`), not on a
   * shell or a monitor it left running, which the Tasks widget still lists.
   */
  getChatStatuses() {
    const statuses = this.getActiveStatuses()
    for (const [chatId, byId] of this.subagents) {
      if (statuses.has(chatId)) continue
      for (const activity of byId.values()) {
        if (activity.status !== "running" || !isDelegatedTask(activity.type)) continue
        statuses.set(chatId, "waiting_on_subagent")
        break
      }
    }
    // What only the coordinator knows to be going. The orchestrator adds the
    // rest (queues, reports on their way) and finds the chats above them.
    const unsettled = new Set([...this.activeTurns.keys(), ...this.startingTurns.keys(), ...this.drainingStreams.keys()])
    for (const chatId of this.subagents.keys()) {
      if (this.hasDelegatedWork(chatId)) unsettled.add(chatId)
    }
    for (const chatId of this.orchestration?.getChatsWaitingOnSubchats(unsettled) ?? []) {
      if (!statuses.has(chatId)) statuses.set(chatId, "waiting_on_subagent")
    }
    return statuses
  }

  /**
   * What a chat that reads `waiting_on_subagent` is waiting on, by the two
   * checks `getChatStatuses` makes. Meaningful only for such a chat.
   *
   * An agent running inside a workflow that is itself running is that
   * workflow's, and is not counted beside it: the Tasks widget gives it no
   * row of its own either.
   */
  getWaitingOn(chatId: string): WaitingOn {
    const byId = this.subagents.get(chatId)
    let agents = 0
    for (const activity of byId?.values() ?? []) {
      if (activity.status !== "running" || !isDelegatedTask(activity.type)) continue
      if (activity.workflowId && byId?.get(activity.workflowId)?.status === "running") continue
      agents += 1
    }
    return { chats: this.orchestration?.countSubchatsHolding(chatId) ?? 0, agents }
  }

  getPendingTool(chatId: string): PendingToolSnapshot | null {
    const pending = this.activeTurns.get(chatId)?.pendingTool
    if (!pending) return null
    return {
      toolUseId: pending.toolUseId,
      toolKind: pending.tool.toolKind,
      preview: getToolRequestPreview(pending.tool),
    }
  }

  getDrainingChatIds(): Set<string> {
    return new Set(this.drainingStreams.keys())
  }

  /** Delegated work for a chat, oldest first. Empty when it has spawned none. */
  getSubagents(chatId: string): SubagentActivity[] {
    const native = [...(this.subagents.get(chatId)?.values() ?? [])]
    // Sub-chats are derived from the store on each read rather than kept in
    // the registry: its sweeps close anything the provider does not name, and
    // a sub-chat outlives the turn that started it.
    const chats = this.orchestration?.getChildActivities(chatId) ?? []
    return [...native, ...chats].sort((a, b) => a.startedAt - b.startedAt)
  }

  /** A turn is running or about to. See `startingTurns`. */
  isBusy(chatId: string) {
    return this.activeTurns.has(chatId) || this.startingTurns.has(chatId)
  }

  /**
   * Whether the chat's running turn was told it is a delegator, or undefined
   * with no turn running. A flip reaches the agent on its next turn, so a turn
   * running across one is held to what it was told, not to the new flag.
   */
  turnDelegator(chatId: string): boolean | undefined {
    return this.activeTurns.get(chatId)?.delegator
  }

  /** A turn gave its result and its stream is still open. */
  isDraining(chatId: string) {
    return this.drainingStreams.has(chatId)
  }

  /**
   * Work the chat handed to another agent of its provider's is still going: a
   * subagent, a workflow, a Codex agent. This is what the chat is waiting on
   * once its own turn is over (`isDelegatedTask`).
   */
  hasDelegatedWork(chatId: string) {
    for (const activity of this.subagents.get(chatId)?.values() ?? []) {
      if (activity.status === "running" && isDelegatedTask(activity.type)) return true
    }
    return false
  }

  /**
   * The kinds of task still running here that the chat is not waiting on: a
   * shell, a monitor. The other half of the task log from `hasDelegatedWork`,
   * and for a different question. A chat with only these is at rest, but any
   * of them can start another turn in it (a shell by ending, a monitor each
   * time it fires), and that turn is still one its parent is owed.
   */
  getLeftRunning(chatId: string) {
    const types = new Set<string>()
    for (const activity of this.subagents.get(chatId)?.values() ?? []) {
      if (activity.status === "running" && !isDelegatedTask(activity.type)) types.add(activity.type)
    }
    return [...types]
  }

  /** Whether the chat is read-only right now. */
  isPlanning(chatId: string) {
    const active = this.activeTurns.get(chatId)
    if (active) return active.planMode && !active.planExited
    return Boolean(this.store.getChat(chatId)?.planMode)
  }

  private markStarting(chatId: string) {
    this.cancelIdleClose(chatId)
    this.idleWaitingSince.delete(chatId)
    this.startingTurns.set(chatId, (this.startingTurns.get(chatId) ?? 0) + 1)
  }

  private unmarkStarting(chatId: string) {
    const count = (this.startingTurns.get(chatId) ?? 1) - 1
    if (count > 0) this.startingTurns.set(chatId, count)
    else this.startingTurns.delete(chatId)
  }

  private notifySettled(chatId: string) {
    if (this.shuttingDown || this.isBusy(chatId)) return
    this.scheduleIdleClose(chatId)
    this.onChatSettled?.(chatId)
  }

  // ── Idle sessions ──────────────────────────────────────────────────────
  //
  // A chat's agent process (Claude's `claude`, Codex's `codex app-server`)
  // outlives its turn so the next message skips the startup. Each holds a few
  // hundred MB, so one left idle is closed after IDLE_SESSION_TIMEOUT_MS. The
  // next turn resumes it by `sessionToken`, the same way every chat comes
  // back after Kanna restarts. Cursor, Grok and Antigravity spawn a process per turn and
  // Pi runs in this process, so they have nothing to close.
  //
  // This follows T3 Code's ProviderSessionManager: the timer starts when a
  // turn ends and restarts on every provider event; when it fires, the
  // provider is asked whether background work is still running in the
  // process, and if so the check comes round again after another timeout,
  // until the provider has been silent for MAX_IDLE_BACKGROUND_WAIT_MS.
  // Unlike T3, a Claude process holding a scheduled job is never closed for
  // being idle.

  /** Whether the chat has an agent process this can close. */
  private hasIdleClosableSession(chatId: string) {
    return this.claudeSessions.has(chatId) || (this.codexManager.getSessionPids().has(chatId) ?? false)
  }

  /**
   * (Re)starts the chat's idle timer. Called whenever the chat settles and on
   * provider activity after that; a turn starting cancels it.
   */
  private scheduleIdleClose(chatId: string, delayMs = IDLE_SESSION_TIMEOUT_MS, then: "check" | "restart" = "check") {
    this.cancelIdleClose(chatId)
    if (this.shuttingDown || !this.hasIdleClosableSession(chatId)) return
    const timer = setTimeout(() => {
      if (this.idleCloseTimers.get(chatId) !== timer) return
      this.idleCloseTimers.delete(chatId)
      if (then === "restart") this.scheduleIdleClose(chatId)
      else void this.closeIdleSession(chatId, "idle")
    }, delayMs)
    timer.unref?.()
    this.idleCloseTimers.set(chatId, timer)
  }

  private cancelIdleClose(chatId: string) {
    const timer = this.idleCloseTimers.get(chatId)
    if (!timer) return
    clearTimeout(timer)
    this.idleCloseTimers.delete(chatId)
  }

  /**
   * The provider said something about a settled chat: its idle wait starts
   * over, and so does the time its background work has been silent.
   */
  private touchIdleClose(chatId: string) {
    this.idleWaitingSince.delete(chatId)
    if (this.idleCloseTimers.has(chatId)) this.scheduleIdleClose(chatId)
  }

  /** A turn is using the process: running, about to, or still answering a prompt. */
  private idleCloseBusy(chatId: string): string | null {
    if (this.isBusy(chatId)) return "turn running"
    if (this.drainingStreams.has(chatId)) return "stream draining"
    if (this.claudeSessions.get(chatId)?.pendingPrompts.length) return "prompts pending"
    return null
  }

  /**
   * Work still running in the chat's process, which closing it would kill:
   * T3's `hasPendingBackgroundWork`, asked of the provider. For Claude that
   * is the task log the CLI keeps us told of (subagents, workflows, and the
   * shells and monitors left running); Codex answers from its own manager.
   */
  private pendingBackgroundWork(chatId: string): string | null {
    const claude = this.claudeSessions.get(chatId)
    if (claude) {
      for (const activity of this.subagents.get(chatId)?.values() ?? []) {
        if (activity.status === "running") return `${activity.type} running`
      }
      if (this.foregroundTasks.get(chatId)?.size) return "shell running"
    }
    if (this.codexManager.getSessionPids().has(chatId) && this.codexManager.hasPendingBackgroundWork?.(chatId)) {
      return "codex work running"
    }
    return null
  }

  /**
   * Closes the chat's agent process if nothing needs it.
   *
   * `idle` is the timer. A turn still using the process, or a scheduled job
   * still pending, keeps it for as long as that lasts; background work keeps
   * it until the provider has been silent for MAX_IDLE_BACKGROUND_WAIT_MS.
   *
   * `archived` and `done` close at once, as T3's archive and settle do, even
   * with background work running; only a turn or a scheduled job stops them,
   * and they do not retry.
   */
  async closeIdleSession(chatId: string, reason: "idle" | "archived" | "done") {
    this.cancelIdleClose(chatId)
    if (this.shuttingDown || !this.hasIdleClosableSession(chatId)) return false
    const busy = this.idleCloseBusy(chatId)
    if (busy) {
      // The turn's end restarts the timer; this check is for one that ends
      // without the chat settling.
      if (reason === "idle") this.scheduleIdleClose(chatId)
      else logIdleClose("skipped", { chatId, reason, blocker: busy })
      return false
    }

    const now = Date.now()
    const claude = this.claudeSessions.get(chatId)
    const jobsHeldUntil = claude?.scheduledJobs?.heldUntil(now) ?? null
    if (jobsHeldUntil !== null) {
      if (reason === "idle") {
        // Checked again when the next job is due to end; once none is left
        // the idle timeout counts from then.
        this.scheduleIdleClose(chatId, Math.min(jobsHeldUntil - now, MAX_SCHEDULED_JOB_WAIT_MS), "restart")
        logIdleClose("deferred", { chatId, blocker: "scheduled job", jobs: claude?.scheduledJobs?.size, checkAt: new Date(Math.min(jobsHeldUntil, now + MAX_SCHEDULED_JOB_WAIT_MS)).toISOString() })
      } else {
        logIdleClose("skipped", { chatId, reason, blocker: "scheduled job" })
      }
      return false
    }

    if (reason === "idle") {
      const work = this.pendingBackgroundWork(chatId)
      if (work) {
        const since = this.idleWaitingSince.get(chatId) ?? now
        if (now - since < MAX_IDLE_BACKGROUND_WAIT_MS) {
          this.idleWaitingSince.set(chatId, since)
          this.scheduleIdleClose(chatId)
          logIdleClose("deferred", { chatId, blocker: work, waitedMs: now - since })
          return false
        }
        logIdleClose("wait-expired", { chatId, blocker: work, waitedMs: now - since })
      }
    }
    this.idleWaitingSince.delete(chatId)

    if (claude) {
      // Out of the map before close(), so a turn arriving now starts a fresh
      // session instead of reusing this one; it waits on `idleClosing` first.
      this.claudeSessions.delete(chatId)
      claude.idleClosed = true
      const ended = new Promise<void>((resolve) => {
        claude.onStreamEnd = resolve
      })
      const tracked = ended.finally(() => {
        if (this.idleClosing.get(chatId) === tracked) this.idleClosing.delete(chatId)
      })
      this.idleClosing.set(chatId, tracked)
      claude.session.close()
      logIdleClose("closed", { chatId, provider: "claude", reason, sessionToken: claude.sessionToken })
    }
    const codexPid = this.codexManager.getSessionPids().get(chatId)
    if (codexPid !== undefined) {
      this.codexManager.stopSession(chatId)
      logIdleClose("closed", { chatId, provider: "codex", reason, pid: codexPid })
    }
    this.emitStateChange(chatId)
    return true
  }

  /** A turn about to start a Claude session waits out an idle close still exiting. */
  private async awaitIdleClosing(chatId: string) {
    const closing = this.idleClosing.get(chatId)
    if (!closing) return
    await Promise.race([closing, new Promise<void>((resolve) => setTimeout(resolve, IDLE_CLOSE_WAIT_MS).unref?.())])
  }

  /**
   * Fold one hook report into the registry.
   *
   * `inFlight` is a sweep, not an increment: anything running that the sweep
   * does not name has ended without its stop hook landing, so it is closed
   * here. That is what keeps a crashed or killed agent from pinning the chat
   * in "waiting" forever.
   */
  applySubagentActivity(chatId: string, update: SubagentActivityUpdate, now = Date.now()) {
    if (update.kind === "ambient") {
      let ambient = this.ambientTaskIds.get(chatId)
      if (!ambient) {
        ambient = new Set()
        this.ambientTaskIds.set(chatId, ambient)
      }
      ambient.add(update.id)
      return
    }
    if (update.kind === "foreground") {
      let held = this.foregroundTasks.get(chatId)
      if (!held) {
        held = new Map()
        this.foregroundTasks.set(chatId, held)
      }
      held.set(update.task.id, { task: update.task, startedAt: now })
      return
    }
    if (update.kind === "backgrounded") {
      const held = this.foregroundTasks.get(chatId)?.get(update.id)
      if (!held) return
      this.foregroundTasks.get(chatId)?.delete(update.id)
      this.applySubagentActivity(chatId, { kind: "started", ...held.task }, held.startedAt)
      return
    }
    if (update.kind === "stopped") this.foregroundTasks.get(chatId)?.delete(update.id)
    if (update.kind === "inFlight") this.foregroundTasks.delete(chatId)

    let byId = this.subagents.get(chatId)
    if (!byId) {
      byId = new Map()
      this.subagents.set(chatId, byId)
    }

    if (update.kind === "started") {
      const existing = byId.get(update.id)
      const next: SubagentActivity = {
        id: update.id,
        type: update.type,
        label: update.label,
        status: "running",
        // The Stop sweep can list a task before its start event lands, and
        // it started when the sweep first saw it, not now.
        startedAt: existing?.status === "running" ? existing.startedAt : now,
        ...(update.toolUseId ? { toolUseId: update.toolUseId } : {}),
        ...(update.description ? { description: update.description } : {}),
        ...(update.stoppable ? { stoppable: true } : {}),
        ...(update.type === "workflow"
          ? { workflow: { ...(update.workflowName ? { name: update.workflowName } : {}), phases: [], agents: [] } }
          : {}),
      }
      const workflowId = findWorkflowOf(byId, update.id)
      if (workflowId) next.workflowId = workflowId
      byId.set(update.id, next)
    } else if (update.kind === "progress") {
      let existing = byId.get(update.id)
      // A workflow already running when the session (re)attached reports
      // progress with no start before it. Its progress says what it is.
      if (!existing && update.workflow) {
        existing = { id: update.id, type: "workflow", label: "Workflow", status: "running", startedAt: now, stoppable: true }
      }
      if (!existing || existing.status !== "running") return
      const next: SubagentActivity = { ...existing }
      if (update.usage) next.usage = update.usage
      if (update.summary) next.summary = update.summary
      if (update.workflow) {
        next.workflow = { ...(existing.workflow?.name ? { name: existing.workflow.name } : {}), ...update.workflow }
        linkWorkflowAgents(byId, update.id, update.workflow.agents)
      }
      byId.set(update.id, next)
    } else if (update.kind === "stopped") {
      const existing = byId.get(update.id)
      if (!existing) return
      const reported = {
        ...(update.usage ? { usage: update.usage } : {}),
        ...(update.summary ? { summary: update.summary } : {}),
      }
      if (existing.status !== "running") {
        // Two reports can end one task (task_updated, then the notification
        // with its totals), or the sweep can close it first. The outcome and
        // time already stand; the totals are still worth having.
        if (!update.usage && !update.summary) return
        byId.set(update.id, { ...existing, ...reported })
      } else {
        const status = update.stopped ? "stopped" : update.failed ? "failed" : "completed"
        byId.set(update.id, finishActivity({ ...existing, ...reported }, status, now))
      }
    } else {
      const named = new Set(update.ids.map((task) => task.id))
      const ambient = this.ambientTaskIds.get(chatId)
      for (const task of update.ids) {
        if (ambient?.has(task.id)) continue
        const existing = byId.get(task.id)
        // The sweep also *discovers* work whose start event never reached
        // us, so Stop is the first we hear of it.
        if (!existing) {
          byId.set(task.id, { id: task.id, type: task.type, label: task.label, status: "running", startedAt: now })
        } else if (existing.status !== "running") {
          byId.set(task.id, { ...existing, status: "running", endedAt: undefined })
        }
      }
      for (const [id, activity] of byId) {
        if (activity.status === "running" && !named.has(id)) {
          byId.set(id, finishActivity(activity, "completed", now))
        }
      }
    }

    pruneTaskLog(byId)
    this.emitStateChange(chatId)
    // Outside a turn there is no turn start to tell the chats above this one
    // that it is back at work.
    if (update.kind === "started" && !this.isBusy(chatId)) this.orchestration?.handleBackgroundWorkStarted(chatId)
    // A chat whose turn ended with background work still going is finished
    // only now, and no turn end is coming to say so.
    if (update.kind === "stopped" || update.kind === "inFlight") this.notifySettled(chatId)
  }

  /**
   * Stops one background task without cancelling the turn: the Stop in a
   * Tasks row's menu, or on a workflow's card. The CLI answers with the
   * task's end, reported as `stopped`, which is what updates the row.
   */
  async stopBackgroundTask(chatId: string, taskId: string) {
    if (await this.orchestration?.stopChildTask(chatId, taskId)) return
    const task = this.subagents.get(chatId)?.get(taskId)
    if (!task || task.status !== "running") return
    if (task.stoppable && this.store.getChat(chatId)?.provider === "codex") {
      // Codex does not tell a turn that the agent it is waiting on was
      // stopped: its wait runs out after two minutes and it waits again. So
      // an agent is stopped on its own only once the chat's turn is over.
      if (this.isBusy(chatId)) {
        throw new Error("This chat's turn is still using this agent. Stop the chat to end both.")
      }
      // A Codex agent is a thread with a turn of its own to interrupt.
      if (await this.codexManager.stopAgent?.(chatId, taskId)) return
    }
    const stopTask = this.claudeSessions.get(chatId)?.session.stopTask
    if (!task.stoppable || !stopTask) {
      throw new Error("This task can't be stopped on its own. Stop the chat to end it.")
    }
    await stopTask(taskId)
  }

  /**
   * Derive delegated work from the transcript, for providers that report it
   * nowhere else (Grok, which normalizes its spawn call to `subagent_task`).
   * Weaker than a task stream: a subagent is "running" from its tool call
   * until its tool result, which is all such a provider reports.
   *
   * Claude and Codex are deliberately excluded. Each reports its tasks itself
   * (Claude's hooks and task stream, Codex's agent threads) under ids that are
   * not the tool call's, so running both would list every agent twice. And a
   * Codex `wait` or `closeAgent` is a `subagent_task` call that is no agent.
   */
  private trackSubagentFromEntry(chatId: string, provider: AgentProvider, entry: TranscriptEntry) {
    if (!tracksSubagentsFromTranscript(provider)) return
    if (entry.kind === "tool_call" && entry.tool.toolKind === "subagent_task") {
      const input = entry.tool.input as { subagentType?: unknown; description?: unknown }
      const label = typeof input.subagentType === "string" && input.subagentType
        ? input.subagentType
        : typeof input.description === "string" && input.description
          ? input.description
          : "Agent"
      this.applySubagentActivity(chatId, { kind: "started", id: entry.tool.toolId, type: "subagent", label })
      return
    }
    if (entry.kind === "tool_result" && this.subagents.get(chatId)?.has(entry.toolId)) {
      this.applySubagentActivity(chatId, { kind: "stopped", id: entry.toolId, failed: Boolean(entry.isError) })
    }
  }

  /**
   * Close everything still marked running, as failed: it was cut off, not
   * finished. For when the turn ends without the Stop hook's sweep — an
   * interrupt, or a Claude session that died — which would otherwise leave
   * the chat showing agents running forever.
   */
  private closeRunningSubagents(chatId: string, now = Date.now()) {
    const byId = this.subagents.get(chatId)
    if (!byId) return
    let changed = false
    for (const [id, activity] of byId) {
      if (activity.status !== "running") continue
      byId.set(id, finishActivity(activity, "failed", now))
      changed = true
    }
    if (changed) this.emitStateChange(chatId)
  }

  private emitStateChange(chatId?: string, options?: { immediate?: boolean }) {
    this.onStateChange(chatId, options)
  }

  private refreshClaudeModelCatalog(session: ClaudeSessionHandle) {
    if (!session.supportedModels) return
    void this.applyClaudeModelsFrom(session).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      this.reportBackgroundError?.(`[claude-models] failed to refresh Claude model catalog: ${message}`)
    })
  }

  private async applyClaudeModelsFrom(session: ClaudeSessionHandle): Promise<boolean> {
    const models = await session.supportedModels?.()
    return models ? await this.applyClaudeModels(models) : false
  }

  /** False for an empty list: nothing was learned, so the caller counts it a failure. */
  private async applyClaudeModels(models: ClaudeSdkModelInfo[]): Promise<boolean> {
    if (models.length === 0) return false
    this.claudeModelsReadAt = Date.now()
    if (applyClaudeSdkModels(models)) {
      this.emitStateChange(undefined, { immediate: true })
    }
    await this.modelCache?.record("claude", models)
    return true
  }

  /**
   * Read the account's Claude model list without a turn — the Claude analog
   * of the Codex/Cursor/Grok startup probes. Otherwise the list only arrives
   * with a chat's first session, and the picker shows the static catalog
   * until someone sends a message. A live session answers when there is one;
   * otherwise a prompt-less probe (claude-model-probe.ts) does, at no token
   * cost. Failure (not installed, signed out, outdated) keeps the cached or
   * static list. Concurrent callers share one probe.
   *
   * `ifOlderThanMs` skips the probe when a list arrived more recently, so the
   * periodic refresh costs nothing while chats keep the list fresh.
   */
  probeClaudeModelCatalog(options?: { ifOlderThanMs?: number }): Promise<ClaudeModelProbeOutcome> {
    if (this.claudeModelCatalogProbe) return this.claudeModelCatalogProbe
    if (options?.ifOlderThanMs !== undefined && Date.now() - this.claudeModelsReadAt < options.ifOlderThanMs) {
      return Promise.resolve("fresh")
    }
    this.claudeModelCatalogProbe = (async (): Promise<ClaudeModelProbeOutcome> => {
      const live = [...this.claudeSessions.values()].find((state) => state.session.supportedModels)
      try {
        const read = live
          ? await this.applyClaudeModelsFrom(live.session)
          : await this.applyClaudeModels(await this.probeClaudeModelsFn(this.store.dataDir))
        return read ? "read" : "failed"
      } catch {
        // Keep the cached or static list; the refresh loop retries.
        return "failed"
      } finally {
        this.claudeModelCatalogProbe = null
      }
    })()
    return this.claudeModelCatalogProbe
  }

  /**
   * Keep the Claude list current while Kanna runs, as T3 Code re-checks its
   * providers (every 5 minutes, again 30 seconds after a failed check):
   * Claude Code updates itself and accounts gain models in the meantime. The
   * first probe runs now. A tick finds the list fresh when a chat's session
   * brought one within the interval, and probes nothing. Returns a stop
   * function for shutdown.
   */
  startClaudeModelRefresh(args: {
    intervalMs: number
    retryMs: number
    /** Before the first probe, e.g. the login shell's PATH, where `claude` is found. */
    ready?: Promise<unknown>
    log?: (outcome: ClaudeModelProbeOutcome) => void
  }): () => void {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async (options?: { ifOlderThanMs: number }) => {
      if (stopped) return
      const outcome = await this.probeClaudeModelCatalog(options)
      args.log?.(outcome)
      if (stopped) return
      timer = setTimeout(
        () => void tick({ ifOlderThanMs: args.intervalMs }),
        outcome === "failed" ? args.retryMs : args.intervalMs,
      )
      timer.unref?.()
    }
    void Promise.resolve(args.ready).then(() => tick(), () => tick())
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }

  /**
   * Overlay the account's live Cursor model list (`cursor-agent --list-models`)
   * on the catalog — the Cursor analog of refreshClaudeModelCatalog. Runs at
   * server startup and retries on cursor turns until one fetch succeeds (e.g.
   * the user logs in to cursor-agent while the server is running). Failure is
   * expected — cursor-agent missing or logged out — so it stays quiet and the
   * static catalog remains in place.
   */
  async refreshCursorModelCatalog() {
    if (this.cursorModelCatalogApplied) return
    try {
      const models = await this.cursorManager.listModels()
      this.cursorModelCatalogApplied = true
      void this.modelCache?.record("cursor", models)
      if (applyCursorModels(models)) {
        this.emitStateChange(undefined, { immediate: true })
      }
    } catch {
      // Keep the static fallback catalog; the next cursor turn retries.
    }
  }

  /**
   * Overlay the account's live Codex model list (app-server `model/list`) on
   * the catalog — the Codex analog of refreshCursorModelCatalog. Unlike the
   * Cursor one this runs on every codex turn, not once: OpenAI adds models to
   * an account without a codex upgrade, and the turn's own app-server process
   * answers the request, so the repeat costs no extra spawn. Startup and
   * sign-in go through a short-lived probe. Failure is expected — codex
   * missing, signed out, or too old for model/list — so it stays quiet and
   * the static catalog remains in place. Concurrent callers share one fetch.
   */
  refreshCodexModelCatalog(): Promise<void> {
    if (this.codexModelCatalogRefresh) return this.codexModelCatalogRefresh
    this.codexModelCatalogRefresh = (async () => {
      try {
        const models = await this.codexManager.listModels(homedir())
        if (models) void this.modelCache?.record("codex", [...models])
        if (models && applyCodexModels(models)) {
          this.emitStateChange(undefined, { immediate: true })
        }
      } catch {
        // Keep the static fallback catalog; the next codex turn retries.
      } finally {
        this.codexModelCatalogRefresh = null
      }
    })()
    return this.codexModelCatalogRefresh
  }


  async stopDraining(chatId: string) {
    const draining = this.drainingStreams.get(chatId)
    if (!draining) return
    draining.turn.close()
    this.drainingStreams.delete(chatId)
    this.emitStateChange(chatId)
  }

  async closeChat(chatId: string) {
    await this.stopDraining(chatId)
    const claudeSession = this.claudeSessions.get(chatId)
    if (claudeSession) {
      claudeSession.session.close()
      this.claudeSessions.delete(chatId)
    }
    this.codexManager.stopSession(chatId)
    this.piManager.closeChat(chatId)
    this.emitStateChange(chatId)
  }

  /**
   * An explicit provider on the message wins — sending with a different
   * provider than the chat's current one performs a mid-conversation harness
   * switch (fresh session + handoff context, see prepareProviderHandoff).
   */
  private resolveProvider(options: SendMessageOptions, currentProvider: AgentProvider | null) {
    return options.provider ?? currentProvider ?? "claude"
  }

  /** `chatId` names the chat whose live session a turn without options carries on. */
  private getProviderSettings(provider: AgentProvider, options: SendMessageOptions, chatId?: string) {
    const catalog = getServerProviderCatalog(provider)
    if (provider === "claude") {
      const model = normalizeServerModel(provider, options.model)
      // A turn nobody picked options for (a report, a message from another
      // chat, a schedule) keeps the live session's effort and fast mode.
      // Falling back to the defaults instead would restart a session that runs
      // at another effort, and switch back on the user's next turn.
      const live = options.modelOptions?.claude || !chatId ? undefined : this.claudeSessions.get(chatId)
      const modelOptions = normalizeClaudeModelOptions(
        model,
        live ? { claude: { fastMode: live.serviceTier === "fast" } } : options.modelOptions,
        options.effort ?? live?.effort,
      )
      return {
        model: resolveClaudeApiModelId(model),
        effort: modelOptions.reasoningEffort,
        serviceTier: serviceTierFromModelOptions(modelOptions),
        planMode: catalog.supportsPlanMode ? Boolean(options.planMode) : false,
        autoPlan: catalog.supportsAutoPlanMode ? Boolean(options.autoPlan) : false,
      }
    }

    if (provider === "cursor") {
      const modelOptions = normalizeCursorModelOptions(options.modelOptions)
      return {
        model: cursorModelIdForOptions(normalizeServerModel(provider, options.model), modelOptions),
        effort: undefined,
        serviceTier: undefined,
        planMode: false,
        autoPlan: false,
      }
    }

    if (provider === "grok") {
      const modelOptions = normalizeGrokModelOptions(options.modelOptions, options.effort)
      return {
        model: normalizeServerModel(provider, options.model),
        effort: modelOptions.reasoningEffort,
        serviceTier: undefined,
        planMode: catalog.supportsPlanMode ? Boolean(options.planMode) : false,
        autoPlan: false,
      }
    }

    if (provider === "antigravity") {
      const model = normalizeServerModel(provider, options.model)
      const modelOptions = normalizeAntigravityModelOptions(model, options.modelOptions, options.effort)
      return {
        model,
        effort: modelOptions.reasoningEffort,
        serviceTier: undefined,
        planMode: catalog.supportsPlanMode ? Boolean(options.planMode) : false,
        autoPlan: false,
      }
    }

    if (provider === "pi") {
      const modelOptions = normalizePiModelOptions(options.modelOptions, options.effort)
      return {
        model: normalizeServerModel(provider, options.model),
        effort: modelOptions.reasoningEffort,
        serviceTier: undefined,
        planMode: false,
        autoPlan: false,
      }
    }

    const model = normalizeServerModel(provider, options.model)
    const modelOptions = normalizeCodexModelOptions(model, options.modelOptions, options.effort)
    return {
      model,
      effort: modelOptions.reasoningEffort,
      serviceTier: serviceTierFromModelOptions(modelOptions),
      planMode: catalog.supportsPlanMode ? Boolean(options.planMode) : false,
      autoPlan: catalog.supportsAutoPlanMode ? Boolean(options.autoPlan) : false,
    }
  }

  private async enqueueMessage(
    chatId: string,
    content: string,
    attachments: ChatAttachment[],
    options?: SendMessageOptions & { source?: MessageSource },
  ) {
    const queued = await this.store.enqueueMessage(chatId, {
      content,
      attachments,
      provider: options?.provider,
      model: options?.model,
      modelOptions: options?.modelOptions,
      effort: options?.effort,
      planMode: options?.planMode,
      autoPlan: options?.autoPlan,
      source: options?.source,
    })
    this.emitStateChange(chatId)
    return queued
  }

  private async dequeueAndStartQueuedMessage(chatId: string, queuedMessage: QueuedChatMessage, options?: { steered?: boolean }) {
    await this.store.removeQueuedMessage(chatId, queuedMessage.id)
    // Before the turn starts, as a send from the parent arms it: a stop since
    // the message was queued may have released the report it was owed.
    await this.orchestration?.armReportForQueuedMessage(chatId, queuedMessage.source)
    const chat = this.store.requireChat(chatId)
    const provider = this.resolveProvider(queuedMessage, chat.provider)
    const settings = this.getProviderSettings(provider, queuedMessage, chatId)
    await this.startTurnForChat({
      chatId,
      provider,
      content: queuedMessage.content,
      attachments: queuedMessage.attachments,
      model: settings.model,
      effort: settings.effort,
      serviceTier: settings.serviceTier,
      planMode: settings.planMode,
      autoPlan: settings.autoPlan,
      appendUserPrompt: true,
      steered: options?.steered,
      source: queuedMessage.source,
      sentAt: queuedMessage.createdAt,
    })
  }

  private async maybeStartNextQueuedMessage(chatId: string) {
    if (this.isBusy(chatId)) return false
    const nextQueuedMessage = typeof this.store.getQueuedMessages === "function"
      ? this.store.getQueuedMessages(chatId)[0]
      : undefined
    if (!nextQueuedMessage) return false
    // Marked before the first await: two callers that both saw the chat idle
    // would otherwise both take the head of the queue.
    this.markStarting(chatId)
    try {
      await this.dequeueAndStartQueuedMessage(chatId, nextQueuedMessage)
    } finally {
      this.unmarkStarting(chatId)
    }
    return true
  }

  /**
   * Other chats with an active turn in the same project directory as
   * `localPath` (matched by path, not project id, so two Kanna projects
   * pointing at the same directory still see each other). Draining streams
   * are excluded — those turns are winding down, not doing new work.
   */
  private collectConcurrentProjectChats(chatId: string, localPath: string): ConcurrentProjectChat[] {
    const chats: ConcurrentProjectChat[] = []
    for (const activeChatId of this.activeTurns.keys()) {
      if (activeChatId === chatId) continue
      const chat = this.store.getChat(activeChatId)
      if (!chat) continue
      const project = this.store.getProject(chat.projectId)
      if (!project || project.localPath !== localPath) continue
      chats.push({ title: chat.title, transcriptPath: this.store.getTranscriptPath(activeChatId) })
    }
    return chats
  }

  /**
   * Mid-conversation harness switch. Closes the outgoing provider's session
   * plumbing, clears the chat's session tokens (fresh native session on the
   * new harness — stale old sessions are never resumed, even when switching
   * back), and appends a handoff_boundary entry. Returns the wire-only
   * handoff context to prepend to this turn's prompt, or null when the
   * transcript has nothing worth handing off (the switch still happens).
   */
  private async prepareProviderHandoff(
    chatId: string,
    fromProvider: AgentProvider,
    toProvider: AgentProvider,
    entries: TranscriptEntry[],
  ): Promise<HandoffContext | null> {
    const claudeSession = this.claudeSessions.get(chatId)
    if (claudeSession) {
      claudeSession.session.close()
      this.claudeSessions.delete(chatId)
    }
    // Codex keeps a warm per-chat app-server session that would silently
    // resume the old thread on switch-back; kill it so the cleared session
    // token actually takes effect. Cursor spawns per turn — nothing to close.
    this.codexManager.stopSession(chatId)
    this.piManager.closeChat(chatId)
    await this.store.setSessionToken(chatId, null)
    await this.store.setPendingForkSessionToken(chatId, null)

    const handoff = buildHandoffContext({
      entries,
      fromProvider,
      toProvider,
      transcriptPath: this.store.getTranscriptPath(chatId),
    })
    await this.store.appendMessage(chatId, timestamped({
      kind: "handoff_boundary",
      fromProvider,
      toProvider,
      ...(handoff ? { stats: handoff.stats } : {}),
    }))
    return handoff
  }

  /**
   * Decide whether this chat's native provider session is gone and should be
   * rebuilt from the transcript. Only called when the provider is unchanged
   * (a switch already rebuilds context via the handoff path).
   *
   * - claude/cursor: the session artifact is deterministic on disk, so we
   *   probe it directly. A session minted this process lifetime is still warm
   *   (in `claudeSessions`) and can't have been GC'd — skip the check.
   * - codex: the app-server reports a recoverable resume failure by falling
   *   back to a fresh thread, so we preflight `startSession` (which the turn's
   *   own call then reuses via its warm-session early return) and read the
   *   flag. Errors are swallowed so the turn's own startSession surfaces them
   *   with today's ordering.
   * - pi: out of scope.
   */
  private async detectLostProviderSession(args: {
    chatId: string
    provider: AgentProvider
    cwd: string
    model: string
    serviceTier?: "fast"
    sessionToken: string | null | undefined
    pendingForkSessionToken: string | null | undefined
    customTools: KannaToolHost
    env: Record<string, string> | undefined
    disablePreconfiguredMcp: boolean
  }): Promise<boolean> {
    switch (args.provider) {
      case "claude": {
        if (this.claudeSessions.has(args.chatId)) return false
        const token = args.pendingForkSessionToken ?? args.sessionToken
        return this.checkSessionArtifactFn("claude", { cwd: args.cwd, sessionToken: token }) === "missing"
      }
      case "cursor":
        return this.checkSessionArtifactFn("cursor", { cwd: args.cwd, sessionToken: args.sessionToken }) === "missing"
      case "grok":
        return this.checkSessionArtifactFn("grok", {
          cwd: args.cwd,
          sessionToken: args.pendingForkSessionToken ?? args.sessionToken,
        }) === "missing"
      case "antigravity":
        return this.checkSessionArtifactFn("antigravity", {
          cwd: args.cwd,
          sessionToken: args.pendingForkSessionToken ?? args.sessionToken,
        }) === "missing"
      case "codex": {
        // No token → nothing to resume; a fork in progress must not be disturbed.
        if (!args.sessionToken || args.pendingForkSessionToken) return false
        try {
          // The turn reuses this process as is, so it starts with everything
          // the turn's own call would pass. Without them, Codex ran the whole
          // chat with no Kanna MCP server and no `kanna <tool>` credential in
          // its shell.
          const started = await this.codexManager.startSession({
            chatId: args.chatId,
            cwd: args.cwd,
            model: args.model,
            serviceTier: args.serviceTier,
            sessionToken: args.sessionToken,
            pendingForkSessionToken: null,
            customTools: args.customTools,
            env: args.env,
            disablePreconfiguredMcp: args.disablePreconfiguredMcp,
          })
          return started?.resumeFellBack === true
        } catch {
          return false
        }
      }
      default:
        return false
    }
  }

  /**
   * Recover a chat whose native session is gone: clear the stale token, mark a
   * "Conversation Restored" boundary, and rebuild the wire-only context from
   * the transcript (same machinery as a provider handoff, from==to provider).
   * Nothing warm needs closing — claude/cursor have no live session by
   * construction here, and codex's warm context IS the fresh replacement
   * thread, whose id the turn's session_token stream event persists.
   */
  private async prepareSessionRestore(
    chatId: string,
    provider: AgentProvider,
    entries: TranscriptEntry[],
  ): Promise<HandoffContext | null> {
    await this.store.setSessionToken(chatId, null)
    await this.store.setPendingForkSessionToken(chatId, null)

    const restore = buildHandoffContext({
      entries,
      fromProvider: provider,
      toProvider: provider,
      transcriptPath: this.store.getTranscriptPath(chatId),
      reason: "session_restore",
    })
    await this.store.appendMessage(chatId, timestamped({
      kind: "session_restored",
      provider,
      ...(restore ? { stats: restore.stats } : {}),
    }))
    return restore
  }

  private async startTurnForChat(args: StartTurnArgs) {
    this.markStarting(args.chatId)
    try {
      await this.startTurn(args)
    } finally {
      this.unmarkStarting(args.chatId)
    }
  }

  private async startTurn(args: StartTurnArgs) {

    // Close any lingering draining stream before starting a new turn.
    const draining = this.drainingStreams.get(args.chatId)
    if (draining) {
      draining.turn.close()
      this.drainingStreams.delete(args.chatId)
    }

    const chat = this.store.requireChat(args.chatId)
    if (this.activeTurns.has(args.chatId)) {
      throw new Error("Chat is already running")
    }

    const previousProvider = chat.provider
    if (chat.provider !== args.provider) {
      await this.store.setChatProvider(args.chatId, args.provider)
    }
    await this.store.setPlanMode(args.chatId, args.planMode)
    await this.store.setAutoPlan(args.chatId, args.autoPlan)
    // Staged settings were for the first message sent after them, which is
    // this one. A message queued before they were set ran with its own, and
    // leaves them for the next; a tie counts as before, since one queued
    // after them was sent with them and leaving them changes nothing.
    if (chat.nextRun && (args.sentAt === undefined || args.sentAt > chat.nextRun.setAt)) {
      await this.store.setChatNextRun(args.chatId, null)
    }

    // A chat that runs on another machine has no agent here. Everything
    // below is for one: the handoff and the lost-session check (which would
    // clear the token that says which chat on the worker this is), skills,
    // notices, the tools, and a provider session.
    if (chat.remote) {
      await this.startRemoteTurn(args, chat.remote)
      return
    }

    // Lazy: `getMessages` reads the whole payload sidecar (its own docstring
    // says it is "for export, handoff and fork, not for anything that runs per
    // push"), which measures 3 ms on a short chat and ~45 ms on a 2,300-entry
    // one. Only the handoff and session-restore paths below actually need it;
    // the empty-chat check just needs a count.
    let existingMessagesCache: ReturnType<typeof this.store.getMessages> | null = null
    const existingMessages = () => (existingMessagesCache ??= this.store.getMessages(args.chatId))
    // `chat.title === "New Chat"` short-circuits first, and it is only true for
    // a chat that has never been titled - whose sidecar is empty. So on every
    // later message the sidecar is never read at all.
    const shouldGenerateTitle = args.appendUserPrompt && chat.title === "New Chat"
      && existingMessages().length === 0
    const optimisticTitle = shouldGenerateTitle ? fallbackTitleFromMessage(args.content) : null

    if (optimisticTitle) {
      await this.store.renameChat(args.chatId, optimisticTitle)
    }

    const project = this.store.getProject(chat.projectId)
    if (!project) {
      throw new Error("Project not found")
    }

    // Mid-conversation harness switch: drop the old provider's session (its
    // native context is stale the moment another harness takes a turn — we
    // never resume it, even when switching back), mark the boundary in the
    // transcript, and build the wire-only handoff context from the entries
    // that precede this turn's prompt.
    const handoff = previousProvider !== null && previousProvider !== args.provider
      ? await this.prepareProviderHandoff(args.chatId, previousProvider, args.provider, existingMessages())
      : null

    const onToolRequest = (request: HarnessToolRequest) => this.requestToolInput(args.chatId, request)
    let markToolsReady!: () => void
    const toolsReady = new Promise<void>((resolve) => { markToolsReady = resolve })
    const customTools: KannaToolHost = {
      execute: async (name, input, signal) => {
        await toolsReady
        const active = this.activeTurns.get(args.chatId)
        if (!active || active.cancelRequested) {
          return { content: [{ type: "text", text: "Chat turn ended" }], isError: true }
        }
        active.customTools ??= new KannaToolRuntime({
          chatId: args.chatId,
          cwd: project.localPath,
          dataDir: this.store.dataDir,
          emit: async (entry) => {
            await this.store.appendMessage(args.chatId, entry)
            this.emitStateChange(args.chatId)
          },
          requestInput: (request, callSignal) => this.requestToolInput(args.chatId, request, callSignal),
          secretChain: this.secretChain,
          orchestration: this.orchestration ?? undefined,
          projectId: project.id,
          secrets: this.secrets,
        })
        return active.customTools.execute(name, input, signal)
      },
    }
    // The same tools for `kanna <tool>` in the agent's shell, as this chat.
    const toolEnv = this.toolGateway?.register(args.chatId, customTools)
    // Also read here, so the setting reaches the next turn and never a running
    // one. Only Claude and Codex can be started without the user's servers:
    // cursor-agent, grok and agy have no launch option for it, and Pi has no MCP.
    const disablePreconfiguredMcp = this.disablePreconfiguredMcp()

    // Same-provider session recovery: when we're NOT switching harnesses but
    // the provider's native session for this chat is gone (e.g. the CLI
    // garbage-collected its session file, or codex's resume fell back to a
    // fresh thread), rebuild context from our transcript exactly like a
    // handoff — clear the stale token, mark a "Conversation Restored" boundary,
    // and prepend the rebuilt context on the wire. Runs before the user prompt
    // is appended so the boundary precedes it, mirroring the handoff ordering.
    const restore = !handoff && previousProvider !== null
      && await this.detectLostProviderSession({
        chatId: args.chatId,
        provider: args.provider,
        cwd: project.localPath,
        model: args.model,
        serviceTier: args.serviceTier,
        sessionToken: chat.sessionToken,
        pendingForkSessionToken: chat.pendingForkSessionToken,
        customTools,
        env: toolEnv,
        disablePreconfiguredMcp,
      })
      ? await this.prepareSessionRestore(args.chatId, args.provider, existingMessages())
      : null

    if (args.appendUserPrompt) {
      args = { ...args, attachments: await this.commitAttachedSecrets(project, args.chatId, args.attachments) }
      const userPromptEntry = timestamped(
        {
          kind: "user_prompt",
          content: args.content,
          attachments: args.attachments,
          steered: args.steered,
          ...(args.source ? { source: args.source } : {}),
        },
        Date.now()
      )
      await this.store.appendMessage(args.chatId, userPromptEntry)
    }
    await this.store.recordTurnStarted(args.chatId, args.model)

    if (shouldGenerateTitle) {
      void this.generateTitleInBackground(args.chatId, args.content, project.localPath, optimisticTitle ?? "New Chat")
    }

    // Wire-only injections. The transcript above stores the user's typed text
    // verbatim; anything Kanna adds for the harness is applied here and never
    // persisted (the entry records the steer in its `steered` flag instead).
    //
    // Steer: prefix the mid-turn <system-message> block — or suffix it when
    // the message is a slash invocation, since claude/pi only expand a message
    // that STARTS with "/name".
    //
    // Concurrent agents: when other chats have active turns in the same
    // project directory, suffix a <system-message> notice listing them (and
    // their transcript paths) so agents don't trample each other's work.
    //
    // Handoff: after a harness switch, the rendered transcript context leads
    // the first prompt sent to the new harness (see handoff.ts).
    //
    // Skills: every "/name" in the prompt, translated per provider:
    //   claude/grok/antigravity/pi — a leading "/name" passes through (they expand it);
    //                    the rest get the <system-message> failsafe.
    //   codex          — structured skill input item each + failsafe (added
    //                    by the codex manager, after attachments).
    //   cursor         — <system-message> failsafe only (no headless expansion).
    const skills = await this.resolvePromptSkills(args.provider, args.chatId, args.content)
    let wireContent = args.steered ? buildSteeredMessageContent(args.content) : args.content
    if (args.provider !== "codex" && skills.length > 0) {
      wireContent = appendSystemMessageBlock(wireContent, buildSkillSystemMessage(skills))
    }
    const concurrentAgentsNotice = buildConcurrentAgentsNotice(
      this.collectConcurrentProjectChats(args.chatId, project.localPath)
    )
    if (concurrentAgentsNotice) {
      wireContent = appendSystemMessageBlock(wireContent, concurrentAgentsNotice)
    }
    // Who sent the message decides, once for the whole turn, whether anyone
    // is there to answer a prompt. It is the message's source and not the
    // chat's parent: a sub-chat, a chat another chat messages without adopting
    // it, and a chat a peer machine's link chat drives with `subchat: false`
    // all get their turns from an agent, and only the first has a parent. A
    // turn the user starts in any of them, typing or steering, is theirs, so
    // they are asked. See `requestToolInput`.
    const agentToAgent = this.orchestration?.isAgentToAgent(args.chatId, args.source) ?? false
    // Orchestration: who sent this prompt when it was not the user, and which
    // sub-chats of this one are still running. The second matters most after a
    // steer, which ends the turn that was tracking them.
    const turnNotices = this.orchestration?.buildTurnNotices(args.chatId, args.source, {
      provider: args.provider,
      planMode: args.planMode,
      autoPlan: args.autoPlan,
    }) ?? []
    for (const notice of turnNotices) {
      wireContent = appendSystemMessageBlock(wireContent, notice)
    }

    // Harness switch or session restore: lead with the rebuilt transcript so
    // the user's actual prompt is the last thing in context (trails for slash
    // invocations, which must stay at the very start of the message).
    const contextBlock = handoff ?? restore
    if (contextBlock) {
      wireContent = buildHandoffMessageContent(contextBlock.text, wireContent)
    }

    // Read at each turn start, so a chat made a delegator mid-way is told on
    // its next turn.
    const delegator = Boolean(this.store.getChat(args.chatId)?.delegator)
    let turn: HarnessTurn
    if (args.provider === "claude") {
      turn = await this.startClaudeTurn({
        chatId: args.chatId,
        localPath: project.localPath,
        model: args.model,
        effort: args.effort,
        serviceTier: args.serviceTier,
        planMode: args.planMode,
        autoPlan: args.autoPlan,
        delegator,
        disablePreconfiguredMcp,
        sessionToken: chat.pendingForkSessionToken ?? chat.sessionToken,
        forkSession: Boolean(chat.pendingForkSessionToken),
        ...(chat.pendingForkSessionToken && chat.pendingForkAt ? { resumeSessionAt: chat.pendingForkAt } : {}),
        onToolRequest,
        customTools,
        env: toolEnv,
      })
    } else if (args.provider === "cursor") {
      // Refresh the model catalog off the turn's critical path if a previous
      // fetch never succeeded (e.g. the user just logged in to cursor-agent).
      void this.refreshCursorModelCatalog()
      let cursorContent = buildPromptText(wireContent, args.attachments)
      // Cursor builds its system prompt server-side and exposes no append hook,
      // so Kanna's session instructions ride the user-text path instead.
      cursorContent = appendSystemMessageBlock(
        cursorContent,
        buildKannaSystemMessage(buildKannaAgentId("cursor", args.model), { delegator })
      )
      // Cursor cannot fork (see canForkChat), so a turn always resumes its own session.
      turn = await this.cursorManager.startTurn({
        cwd: project.localPath,
        customTools,
        env: toolEnv,
        content: cursorContent,
        model: args.model,
        sessionToken: chat.sessionToken,
      })
    } else if (args.provider === "grok") {
      void this.refreshGrokModelCatalog()
      let grokContent = buildPromptText(wireContent, args.attachments)
      grokContent = appendSystemMessageBlock(
        grokContent,
        // Grok takes no MCP tools, so it reaches Kanna's through its shell.
        buildKannaSystemMessage(buildKannaAgentId("grok", args.model), toolEnv ? { tools: "cli", delegator } : { tools: false }),
      )
      turn = await this.grokManager.startTurn({
        cwd: project.localPath,
        env: toolEnv,
        content: grokContent,
        model: args.model,
        effort: args.effort,
        planMode: args.planMode,
        sessionToken: chat.pendingForkSessionToken ?? chat.sessionToken,
        forkSession: Boolean(chat.pendingForkSessionToken),
        onToolRequest,
      })
    } else if (args.provider === "antigravity") {
      void this.refreshAntigravityModelCatalog()
      const antigravityAgentId = buildKannaAgentId("antigravity", args.model)
      turn = await this.antigravityManager.startTurn({
        cwd: project.localPath,
        customTools,
        env: toolEnv,
        content: buildPromptText(wireContent, args.attachments),
        model: args.model,
        effort: args.effort,
        planMode: args.planMode,
        sessionToken: chat.pendingForkSessionToken ?? chat.sessionToken,
        forkSession: Boolean(chat.pendingForkSessionToken),
        // The CLI has an append hook for its system prompt, so the session
        // instructions are sent once, when the session is made.
        instructions: buildKannaSystemInstructions(antigravityAgentId, { delegator }),
        agentId: antigravityAgentId,
        agentCorrection: buildKannaAgentCorrection(antigravityAgentId),
        // Kanna, not the model, raises the plan approval, so the notice above
        // cannot stop it. See `agent-to-agent.ts`.
        skipPlanApproval: agentToAgent,
        onToolRequest,
      })
    } else if (args.provider === "pi") {
      // A missing connection or session boot failure surfaces as an error
      // result in the turn stream (like Cursor spawn failures) rather than throwing.
      const connection = await this.resolvePiConnection()
      turn = await this.piManager.startTurn({
        chatId: args.chatId,
        cwd: project.localPath,
        customTools,
        env: toolEnv,
        content: buildPromptText(wireContent, args.attachments),
        model: args.model,
        effort: normalizePiModelOptions(undefined, args.effort).reasoningEffort,
        sessionToken: chat.pendingForkSessionToken ?? chat.sessionToken,
        forkSession: Boolean(chat.pendingForkSessionToken),
        connection,
        delegator,
      })
    } else {
      const started = await this.codexManager.startSession({
        chatId: args.chatId,
        cwd: project.localPath,
        customTools,
        env: toolEnv,
        model: args.model,
        serviceTier: args.serviceTier,
        sessionToken: chat.sessionToken,
        pendingForkSessionToken: chat.pendingForkSessionToken,
        pendingForkAt: chat.pendingForkAt,
        disablePreconfiguredMcp,
      })
      if (chat.pendingForkSessionToken && started?.sessionToken) {
        await this.store.setPendingForkSessionToken(args.chatId, null)
      }
      // Off the turn's critical path; the session just started answers it.
      void this.refreshCodexModelCatalog()
      turn = await this.codexManager.startTurn({
        chatId: args.chatId,
        content: buildPromptText(wireContent, args.attachments),
        skills: skills.flatMap((skill) => skill.path ? [{ name: skill.name, path: skill.path }] : []),
        model: args.model,
        effort: args.effort as CodexReasoningEffort | undefined,
        serviceTier: args.serviceTier,
        planMode: args.planMode,
        delegator,
        // Kanna, not the model, asks for a Codex plan to be approved, so the
        // notice above cannot stop that one. See `agent-to-agent.ts`.
        skipPlanApproval: agentToAgent,
        onToolRequest,
      })
    }

    const active: ActiveTurn = {
      chatId: args.chatId,
      provider: args.provider,
      turn,
      model: args.model,
      effort: args.effort,
      serviceTier: args.serviceTier,
      planMode: args.planMode,
      autoPlan: args.autoPlan,
      delegator,
      status: args.provider === "claude" ? "running" : "starting",
      pendingTool: null,
      postToolFollowUp: null,
      agentToAgent,
      ...(args.source ? { source: args.source } : {}),
      hasFinalResult: false,
      cancelRequested: false,
      cancelRecorded: false,
      oomBaseline: this.outOfMemory.sample(),
    }
    this.activeTurns.set(args.chatId, active)
    markToolsReady()
    this.emitStateChange(args.chatId, { immediate: active.status === "starting" })

    if (turn.getAccountInfo) {
      void turn.getAccountInfo()
        .then(async (accountInfo) => {
          if (!accountInfo) return
          if (args.provider === "claude") {
            const session = this.claudeSessions.get(args.chatId)
            if (session) {
              if (session.accountInfoLoaded) return
              session.accountInfoLoaded = true
            } else {
              return
            }
          }
          await this.store.appendMessage(args.chatId, timestamped({ kind: "account_info", accountInfo }))
          this.emitStateChange(args.chatId)
        })
        .catch(() => undefined)
    }

    if (args.provider === "claude") {
      const session = this.claudeSessions.get(args.chatId)
      if (!session) {
        throw new Error("Claude session was not initialized")
      }
      session.suppressResume = false
      const promptSeq = session.nextPromptSeq + 1
      const promptId = crypto.randomUUID()
      session.nextPromptSeq = promptSeq
      session.pendingPrompts.push({ seq: promptSeq, id: promptId })
      active.claudePromptSeq = promptSeq
      active.claudeSessionId = session.id
      logClaudeSteer("claude_prompt_sent", {
        chatId: args.chatId,
        sessionId: session.id,
        promptSeq,
        activeStatus: active.status,
        contentPreview: wireContent.slice(0, 160),
        pendingPromptSeqs: session.pendingPrompts.map((prompt) => prompt.seq),
      })
      // setModel() swaps the model on the live session without restarting it,
      // so the agent id in the session prompt can be stale. Re-state it on the
      // turn text (wire-only — the transcript stores args.content) from the
      // drift onward.
      const claudeAgentId = buildKannaAgentId("claude", args.model)
      const claudePrompt = buildPromptText(wireContent, args.attachments)
      await session.session.sendPrompt(
        session.promptAgentId === claudeAgentId
          ? claudePrompt
          : appendSystemMessageBlock(claudePrompt, buildKannaAgentCorrection(claudeAgentId)),
        promptId,
      )
      return
    }

    void this.runTurn(active)
  }

  /**
   * The turn of a chat whose work runs on another machine: it forwards the
   * prompt and mirrors the replies (`peer-turn.ts`). What the worker runs
   * comes from `remote`, never from `args`: the model and effort there were
   * fitted to this machine's catalog (`getProviderSettings`), and the
   * worker's is its own.
   */
  private async startRemoteTurn(args: StartTurnArgs, remote: ChatRemote) {
    if (!this.peer) throw new Error("This machine cannot reach the account's other machines.")
    const chat = this.store.requireChat(args.chatId)
    if (args.appendUserPrompt) {
      const project = this.store.getProject(chat.projectId)
      // Before the names are offered below: these are among them.
      if (project) args = { ...args, attachments: await this.commitAttachedSecrets(project, args.chatId, args.attachments) }
      await this.store.appendMessage(args.chatId, timestamped({
        kind: "user_prompt",
        content: args.content,
        attachments: args.attachments,
        steered: args.steered,
        ...(args.source ? { source: args.source } : {}),
      }))
    }
    await this.store.recordTurnStarted(args.chatId, remote.model ?? args.model)
    // What the worker's chat may use of this side's secrets: this chat's
    // project and its sender's (`secret-chain.ts`). Read after the prompt
    // is in, which is what says who the sender is. A failure here must not
    // cost the turn: the chat then sees no names, and can still ask.
    const offered = await this.secretChain.names(args.chatId, true).then((names) => names.map((name) => name.key), () => [])
    const turn = startPeerTurn({
      provider: args.provider,
      remote,
      title: chat.title,
      // Files stay behind (`PeerTurnArgs.content`), but a secret can be
      // borrowed from there, so the worker's agent is told of it. In the
      // text, since that is all the worker's `create_chat` takes.
      content: [args.content, buildAttachedSecretsNotice(args.attachments, { remote: true })].filter(Boolean).join("\n\n"),
      sessionToken: chat.sessionToken,
      steered: args.steered,
      // Only a turn resumed after a restart starts without a prompt, and the
      // worker has had that turn's prompt already.
      resumed: !args.appendUserPrompt,
      callPeer: this.peer.callPeer,
      pollMs: this.peerPollMs,
      self: this.peer.self() ?? undefined,
      lend: (keys) => this.secretChain.lend(args.chatId, keys),
      offered,
      sockets: this.peerSockets,
    })
    const active: ActiveTurn = {
      chatId: args.chatId,
      provider: args.provider,
      turn,
      model: args.model,
      effort: args.effort,
      serviceTier: args.serviceTier,
      planMode: args.planMode,
      autoPlan: args.autoPlan,
      delegator: false,
      status: "running",
      pendingTool: null,
      postToolFollowUp: null,
      ...(args.source ? { source: args.source } : {}),
      hasFinalResult: false,
      cancelRequested: false,
      cancelRecorded: false,
      remote: true,
    }
    this.activeTurns.set(args.chatId, active)
    this.emitStateChange(args.chatId)
    void this.runTurn(active)
  }

  private async startClaudeTurn(args: {
    chatId: string
    localPath: string
    model: string
    effort?: string
    serviceTier?: "fast"
    planMode: boolean
    autoPlan: boolean
    delegator: boolean
    disablePreconfiguredMcp?: boolean
    sessionToken: string | null
    forkSession: boolean
    resumeSessionAt?: string
    customTools?: KannaToolHost
    env?: Record<string, string>
    onToolRequest: (request: HarnessToolRequest) => Promise<unknown>
  }): Promise<HarnessTurn> {
    this.cancelIdleClose(args.chatId)
    await this.awaitIdleClosing(args.chatId)
    let session = this.claudeSessions.get(args.chatId)

    // autoPlan changes the SDK's `tools` allowlist, which is fixed at query()
    // time — unlike planMode (setPermissionMode) it can only be applied by
    // restarting the session. The restart resumes by sessionToken, so the
    // conversation carries over. The delegator instructions are part of the
    // system prompt, fixed at the same time, so a chat that became a
    // delegator or stopped being one restarts the same way, and the resumed
    // session hears the new prompt (see claudeSystemPrompt). The MCP servers
    // are fixed at launch too (claudeLaunchOptions).
    const disablePreconfiguredMcp = Boolean(args.disablePreconfiguredMcp)
    if (
      !session
      || session.localPath !== args.localPath
      || session.effort !== args.effort
      || session.autoPlan !== args.autoPlan
      || session.delegator !== args.delegator
      || session.disablePreconfiguredMcp !== disablePreconfiguredMcp
      || args.forkSession
    ) {
      if (session) {
        session.session.close()
        this.claudeSessions.delete(args.chatId)
      }

      const scheduledJobs = new ClaudeScheduledJobs()
      const started = await this.startClaudeSessionFn({
        localPath: args.localPath,
        model: args.model,
        effort: args.effort,
        serviceTier: args.serviceTier,
        planMode: args.planMode,
        autoPlan: args.autoPlan,
        delegator: args.delegator,
        ...(disablePreconfiguredMcp ? { disablePreconfiguredMcp: true } : {}),
        sessionToken: args.sessionToken,
        forkSession: args.forkSession,
        ...(args.resumeSessionAt ? { resumeSessionAt: args.resumeSessionAt } : {}),
        onToolRequest: args.onToolRequest,
        customTools: args.customTools,
        ...(args.env ? { env: args.env } : {}),
        onRateLimitEvent: (info) => this.onClaudeRateLimit?.(info),
        onSubagentActivity: (update) => {
          this.applySubagentActivity(args.chatId, update)
          this.touchIdleClose(args.chatId)
        },
        // This process's own: a restart's replacement starts with none.
        onScheduledJob: (report) => scheduledJobs.apply(report, Date.now()),
      })
      this.refreshClaudeModelCatalog(started)

      session = {
        id: crypto.randomUUID(),
        chatId: args.chatId,
        session: started,
        localPath: args.localPath,
        model: args.model,
        promptAgentId: buildKannaAgentId("claude", args.model),
        effort: args.effort,
        serviceTier: args.serviceTier,
        planMode: args.planMode,
        autoPlan: args.autoPlan,
        delegator: args.delegator,
        disablePreconfiguredMcp,
        sessionToken: args.sessionToken,
        scheduledJobs,
        accountInfoLoaded: false,
        nextPromptSeq: 0,
        pendingPrompts: [],
        echoesPromptIds: started.echoesPromptIds ?? false,
        suppressResume: false,
        cancelledPromptSeqs: new Set(),
      }
      this.claudeSessions.set(args.chatId, session)
      void this.runClaudeSession(session)
    } else {
      if (session.model !== args.model) {
        await session.session.setModel(args.model)
        session.model = args.model
      }
      if (session.planMode !== args.planMode) {
        await session.session.setPermissionMode(args.planMode)
        session.planMode = args.planMode
      }
      if (session.serviceTier !== args.serviceTier) {
        await session.session.setFastMode?.(args.serviceTier === "fast")
        session.serviceTier = args.serviceTier
      }
    }

    return {
      provider: "claude",
      stream: {
        async *[Symbol.asyncIterator]() {},
      },
      getAccountInfo: session.session.getAccountInfo,
      interrupt: session.session.interrupt,
      close: () => {},
    }
  }

  /**
   * `source` names the sender when it is not the user: another chat's agent,
   * a sub-chat's report, a schedule. It rides the queue and lands on the
   * transcript entry.
   */
  async send(command: Extract<ClientCommand, { type: "chat.send" }>, extras?: { source?: MessageSource }) {
    // A send that makes its chat goes through `ChatCommands.send`, which makes it first.
    const chatId = command.chatId
    if (!chatId) throw new Error("Missing chatId")

    const chat = this.store.requireChat(chatId)
    // Sending a message to an archived chat resurrects it (viewing alone
    // never unarchives).
    if (chat.archivedAt) {
      await this.store.unarchiveChat(chatId)
    }
    // Before the busy check and never between it and the turn. A message
    // without secrets, nearly all of them, does not wait here at all.
    if (command.attachments?.some((attachment) => attachment.kind === "secret")) {
      command = { ...command, attachments: await this.checkAttachedSecrets(chatId, command.attachments) }
    }
    // `isBusy`, not just a running turn: two sends can reach an idle chat
    // together (a report and a schedule, say), and the second must queue
    // behind the turn the first is still starting rather than start its own.
    if (this.isBusy(chatId)) {
      if (!extras?.source) this.analytics.track("message_sent")
      const queuedMessage = await this.enqueueMessage(chatId, command.content, command.attachments ?? [], {
        provider: command.provider,
        model: command.model,
        modelOptions: command.modelOptions,
        effort: command.effort,
        planMode: command.planMode,
        autoPlan: command.autoPlan,
        source: extras?.source,
      })
      return { chatId, queuedMessageId: queuedMessage.id, queued: true as const }
    }

    const provider = this.resolveProvider(command, chat.provider)
    // The first send is when a new chat gets its provider. One without the
    // Kanna tools has nothing to delegate with, so it starts as a normal chat
    // whatever Delegator mode made it (see `ChatCommands.create`).
    if (!chat.provider && chat.delegator && !providerHasKannaTools(provider)) {
      await this.store.setChatDelegator(chatId, false)
    }
    const settings = this.getProviderSettings(provider, command, chatId)
    // The count is of messages people send.
    if (!extras?.source) this.analytics.track("message_sent")
    await this.startTurnForChat({
      chatId,
      provider,
      content: command.content,
      attachments: command.attachments ?? [],
      model: settings.model,
      effort: settings.effort,
      serviceTier: settings.serviceTier,
      planMode: settings.planMode,
      autoPlan: settings.autoPlan,
      appendUserPrompt: true,
      source: extras?.source,
    })


    return { chatId }
  }

  async enqueue(
    command: Extract<ClientCommand, { type: "message.enqueue" }>,
    extras?: { source?: MessageSource; effort?: string },
  ) {
    const attachments = await this.checkAttachedSecrets(command.chatId, command.attachments ?? [])
    if (!extras?.source) this.analytics.track("message_sent")
    const queuedMessage = await this.enqueueMessage(command.chatId, command.content, attachments, {
      provider: command.provider,
      model: command.model,
      modelOptions: command.modelOptions,
      effort: extras?.effort,
      planMode: command.planMode,
      autoPlan: command.autoPlan,
      source: extras?.source,
    })
    if (command.steer) {
      // The same path as "Send now" on a queued message, so the two can't
      // drift. One thing it has to absorb: the turn can end while the message
      // was being queued, in which case the drain has already started it —
      // the outcome steering wanted, just not by this call.
      try {
        await this.steer({ type: "message.steer", chatId: command.chatId, queuedMessageId: queuedMessage.id })
      } catch (error) {
        const drained = !this.store.getQueuedMessage(command.chatId, queuedMessage.id)
          && this.activeTurns.has(command.chatId)
        if (!drained) throw error
      }
    }
    return { queuedMessageId: queuedMessage.id }
  }

  async steer(command: Extract<ClientCommand, { type: "message.steer" }>) {
    const queuedMessage = this.store.getQueuedMessage(command.chatId, command.queuedMessageId)
    if (!queuedMessage) {
      throw new Error("Queued message not found")
    }

    logClaudeSteer("steer_requested", {
      chatId: command.chatId,
      queuedMessageId: command.queuedMessageId,
      activeTurn: this.activeTurns.has(command.chatId),
      queuedMessagePreview: queuedMessage.content.slice(0, 160),
    })

    // The chat is not idle between the cancel and the turn that replaces it.
    this.markStarting(command.chatId)
    try {
      if (this.activeTurns.has(command.chatId)) {
        await this.cancel(command.chatId, { hideInterrupted: true })
      }

      logClaudeSteer("steer_after_cancel", {
        chatId: command.chatId,
        stillActive: this.activeTurns.has(command.chatId),
      })

      if (this.activeTurns.has(command.chatId)) {
        throw new Error("Chat is still running")
      }

      await this.dequeueAndStartQueuedMessage(command.chatId, queuedMessage, { steered: true })
    } finally {
      this.unmarkStarting(command.chatId)
    }
  }

  async dequeue(command: Extract<ClientCommand, { type: "message.dequeue" }>) {
    const queuedMessage = this.store.getQueuedMessage(command.chatId, command.queuedMessageId)
    if (!queuedMessage) {
      throw new Error("Queued message not found")
    }

    await this.store.removeQueuedMessage(command.chatId, command.queuedMessageId)
    await this.unstageSecrets(queuedMessage.attachments)
  }

  /** Refuses a send whose attached secrets can't be saved, while the composer can still take it back. */
  private async checkAttachedSecrets(chatId: string, attachments: ChatAttachment[]) {
    if (!attachments.some((attachment) => attachment.kind === "secret")) return attachments
    return this.secrets.checkStaged(this.store.requireChat(chatId).projectId, attachments)
  }

  /** Moves a starting turn's attached secrets into its project. See `SecretsService.commitStaged`. */
  private async commitAttachedSecrets(project: { id: string; localPath: string }, chatId: string, attachments: ChatAttachment[]) {
    if (!attachments.some((attachment) => attachment.kind === "secret")) return attachments
    return this.secrets.commitStaged({ id: project.id, localPath: project.localPath }, attachments, chatId)
  }

  private async unstageSecrets(attachments: ChatAttachment[]) {
    const ids = attachments.flatMap((attachment) => (attachment.kind === "secret" ? [attachment.id] : []))
    if (ids.length > 0) await this.secrets.unstage(ids)
  }

  /** Forgets the values of drafts left unsent, but not those a queued message still waits to use. */
  async sweepStagedSecrets() {
    const inUse = new Set<string>()
    for (const { attachments } of this.store.listQueuedMessages()) {
      for (const attachment of attachments) if (attachment.kind === "secret") inUse.add(attachment.id)
    }
    return this.secrets.sweepStaged(inUse)
  }

  /**
   * Enumerate the skills/commands the selected harness can invoke, for the
   * composer's "/" menu. Prefers the live harness (authoritative — includes
   * built-ins, plugins, and enabled flags) and degrades to Kanna's filesystem
   * scan of the same discovery roots when no session is running yet.
   *
   * Adding a harness = one branch here (list) plus, if its wire protocol needs
   * more than leading-"/name" text, one translation in startTurnForChat.
   */
  async listSkills(
    command: Extract<ClientCommand, { type: "chat.listSkills" }>
  ): Promise<ChatSkillsSnapshot> {
    const cwd = this.resolveSkillScanCwd(command)
    if (!cwd) {
      return { provider: command.provider, skills: [], origin: "filesystem" }
    }

    switch (command.provider) {
      case "claude": {
        const handle = command.chatId ? this.claudeSessions.get(command.chatId)?.session : undefined
        if (handle?.supportedCommands) {
          try {
            const commands = await handle.supportedCommands()
            const skills: HarnessSkill[] = commands
              .filter((entry) => !entry.name.startsWith("._"))
              .map((entry) => ({
                name: entry.name,
                description: entry.description ?? "",
                ...(entry.argumentHint ? { argumentHint: entry.argumentHint } : {}),
                source: "command" as const,
              }))
            return { provider: "claude", skills, origin: "live" }
          } catch {
            // Session mid-shutdown or old CLI — fall through to the scan.
          }
        }
        return { provider: "claude", skills: scanClaudeSkills({ cwd }), origin: "filesystem" }
      }
      case "codex": {
        const live = command.chatId
          ? await this.codexManager.listSkills({ chatId: command.chatId, cwd })
          : null
        if (live) {
          const skills: HarnessSkill[] = live.map((skill) => ({
            name: skill.name,
            description: skill.shortDescription || skill.description || "",
            source: "skill" as const,
            path: skill.path,
          }))
          return { provider: "codex", skills, origin: "live" }
        }
        return { provider: "codex", skills: scanCodexSkills({ cwd }), origin: "filesystem" }
      }
      case "cursor":
        // Cursor has no enumeration protocol; the scan mirrors the CLI's own
        // skill discovery roots, and invocation is failsafe-only by design.
        return { provider: "cursor", skills: scanCursorSkills({ cwd }), origin: "filesystem" }
      case "grok": {
        const live = await this.grokManager.listSkills({ cwd })
        if (live.length > 0) {
          return { provider: "grok", skills: live, origin: "live" }
        }
        return { provider: "grok", skills: scanGrokSkills({ cwd }), origin: "filesystem" }
      }
      case "antigravity": {
        // The CLI lists its commands only to an open session, so this is what
        // the last turn in this directory was told, and the scan before one.
        const live = this.antigravityManager.liveSkills(cwd)
        if (live.length > 0) {
          return { provider: "antigravity", skills: live, origin: "live" }
        }
        return { provider: "antigravity", skills: scanAntigravitySkills({ cwd }), origin: "filesystem" }
      }
      case "pi": {
        const skills = await this.piManager.listSkills({ chatId: command.chatId, cwd })
        return { provider: "pi", skills, origin: "live" }
      }
    }
  }

  private resolveSkillScanCwd(args: { chatId?: string; projectId?: string }): string | null {
    if (args.chatId) {
      const chat = this.store.getChat(args.chatId)
      const project = chat ? this.store.getProject(chat.projectId) : undefined
      if (project) return project.localPath
    }
    if (args.projectId) {
      const project = this.store.getProject(args.projectId)
      if (project) return project.localPath
    }
    return null
  }

  /**
   * The skills a prompt names that the harness won't expand by itself,
   * resolved against the same list the "/" menu shows (for codex, live
   * skills/list paths are what its structured item must exact-match).
   * Unresolved names stay plain text. The list is only fetched when some
   * mention needs it, so an ordinary leading "/name" on claude/grok/antigravity/pi costs
   * nothing extra.
   */
  private async resolvePromptSkills(provider: AgentProvider, chatId: string, content: string): Promise<SkillReference[]> {
    const expandsLeading = provider === "claude" || provider === "grok" || provider === "antigravity" || provider === "pi"
    const mentions = findSkillMentions(content).filter((mention) => !(expandsLeading && mention.leading))
    if (mentions.length === 0) return []
    const { skills } = await this.listSkills({ type: "chat.listSkills", provider, chatId })
    return resolveSkillMentions(mentions, skills)
  }

  /**
   * Cancel every in-flight turn because Kanna itself is going down, marking
   * each chat so the next boot picks the work back up (`resumeInterruptedTurn`).
   *
   * Everything a user-initiated cancel does still happens — the harness is
   * interrupted, the pending tool call is discarded, the transcript gets its
   * `interrupted` entry — so a chat that never gets resumed reads exactly as it
   * does today. The marker is written first: a shutdown that dies partway
   * through leaves a chat resumable-but-not-cancelled, which the resume pass
   * handles, rather than cancelled-but-forgotten, which it can't.
   *
   * A turn parked on a tool request (AskUserQuestion, plan approval) is not
   * marked. Cancelling it feeds the harness a discarded result, and a resume
   * would then tell the model to "continue" past a question nobody answered or
   * a plan nobody approved. Those chats stay interrupted so the user re-asks.
   */
  async interruptForShutdown() {
    // These turns come back on the next boot, so none of them has settled.
    this.shuttingDown = true
    // Read once, before the cancels: a shutdown systemd started because the
    // machine ran out of memory (`OOMPolicy=stop`) resumes each turn with a
    // note that says so, rather than a bare "carry on".
    const oom = this.activeTurns.size > 0 ? this.outOfMemory.detectShutdownKill() : null
    for (const [chatId, active] of [...this.activeTurns.entries()]) {
      if (!active.pendingTool) {
        try {
          // Not a peer turn: its agent runs on the other machine, whose memory was fine.
          await this.store.setTurnResumePending(chatId, true, oom && !active.remote ? oom : undefined)
        } catch {
          // Best effort — a chat we can't mark still gets cancelled cleanly.
        }
      }
      await this.cancel(chatId)
    }
  }

  /**
   * Restart a turn that the previous process cut short by shutting down.
   *
   * The prompt is wire-only (`appendUserPrompt: false`), so the transcript
   * shows the interrupted turn picking back up rather than a user message
   * nobody typed. Resuming leans on the harness session having survived: it
   * holds the original prompt and everything the turn did before it died, so
   * "carry on" is all that has to be said. When the session is gone,
   * `startTurnForChat`'s own recovery notices and rebuilds the context from our
   * transcript first (`prepareSessionRestore`), which is exactly what's wanted.
   *
   * With `oom` (`ChatRecord.resumeOom`), the shutdown came from the machine
   * running out of memory. The transcript gets a note, and the agent is told
   * to cut its memory use. A second kill soon after the one the chat was last
   * resumed from fails the turn instead (`isRepeatOom`).
   *
   * Returns whether a turn was actually started.
   */
  async resumeInterruptedTurn(chatId: string, oom?: OomKill) {
    const chat = this.store.getChat(chatId)
    if (!chat || chat.deletedAt) return false
    if (!chat.provider) return false
    if (this.activeTurns.has(chatId)) return false
    // No session to resume into means the harness never got far enough to have
    // context worth continuing; a bare "carry on" would be sent into an empty
    // session, so leave the chat interrupted instead.
    if (!chat.sessionToken && !chat.pendingForkSessionToken) return false

    // Everything the chat record remembers about how the turn was running:
    // the model it actually ran with plus the two persisted modes. Reasoning
    // effort and fast mode are picked in the composer and never stored server
    // side, so the resumed turn falls back to the provider defaults for those.
    const settings = this.getProviderSettings(chat.provider, {
      model: chat.lastModel,
      planMode: chat.planMode,
      autoPlan: chat.autoPlan,
    })
    // The turn still works for whoever sent the prompt that started it. Were
    // another chat's agent that sender, nobody is there to answer a prompt
    // now either (`requestToolInput`). Once per resumed chat, at boot.
    const lastPrompt = this.store.getMessages(chatId).slice().reverse().find((entry) => entry.kind === "user_prompt")
    const lastSource = lastPrompt?.kind === "user_prompt" ? lastPrompt.source : undefined
    const source = lastSource && this.orchestration?.isAgentToAgent(chatId, lastSource) ? lastSource : undefined
    if (oom) {
      const previousAt = chat.lastOomAt
      if (previousAt !== undefined && isRepeatOom(previousAt, oom.at)) {
        await this.failTurnForOom(chatId, outOfMemoryRepeatError(oom, previousAt))
        this.notifySettled(chatId)
        return false
      }
      // Before the attempt, like `resumePending` is cleared before it: a
      // resume that runs out of memory again must find this kill on record.
      await this.store.recordTurnOom(chatId, oom.at)
      await this.appendOomNote(chatId, outOfMemoryTranscriptNote(oom))
    }
    await this.startTurnForChat({
      chatId,
      provider: chat.provider,
      ...(source ? { source } : {}),
      content: oom ? outOfMemoryResumeMessage(oom) : RESUME_AFTER_RESTART_MESSAGE,
      attachments: [],
      model: settings.model,
      effort: settings.effort,
      serviceTier: settings.serviceTier,
      planMode: settings.planMode,
      autoPlan: settings.autoPlan,
      appendUserPrompt: false,
    })
    return true
  }

  /**
   * Called where a turn ends in error. When the error was the turn's process
   * dying to the out-of-memory killer, returns the note the transcript shows
   * in place of the raw error, and the kill when the turn is to be resumed.
   * A kill soon after the one the chat was last resumed from is not resumed:
   * the note is then the error the turn fails with. Null for any other error.
   */
  private async checkOutOfMemory(active: ActiveTurn, error: string): Promise<{ note: string; resume: OomKill | null } | null> {
    // A shutdown brings its turns back itself (`interruptForShutdown`), with
    // its own check. A peer turn's agent runs on the other machine.
    if (this.shuttingDown || active.cancelRequested || active.remote) return null
    const kill = await this.outOfMemory.detectTurnKill({
      message: error,
      baseline: active.oomBaseline,
      process: providerProcessLabel(active.provider),
    })
    if (!kill) return null
    const previousAt = this.store.getChat(active.chatId)?.lastOomAt
    if (previousAt !== undefined && isRepeatOom(previousAt, kill.at)) {
      return { note: outOfMemoryRepeatError(kill, previousAt), resume: null }
    }
    // Before the resume starts. See `resumeInterruptedTurn`.
    await this.store.recordTurnOom(active.chatId, kill.at)
    return { note: outOfMemoryTranscriptNote(kill), resume: kill }
  }

  /**
   * The note is an error result: the turn did end in an error, and that is the
   * row the transcript already draws for one, on web and iOS alike.
   */
  private async appendOomNote(chatId: string, note: string) {
    await this.store.appendMessage(chatId, timestamped({
      kind: "result",
      subtype: "error",
      isError: true,
      durationMs: 0,
      result: note,
    }))
  }

  private async failTurnForOom(chatId: string, error: string) {
    await this.appendOomNote(chatId, error)
    await this.store.recordTurnFailed(chatId, error)
    this.emitStateChange(chatId)
  }

  /**
   * Starts a turn whose process was OOM-killed again, once its stream has
   * closed, with the same settings and sender. The prompt is wire-only, like
   * a shutdown's resume: the transcript shows the note, then the turn going on.
   */
  private async resumeAfterOom(active: ActiveTurn, kill: OomKill) {
    // The user may have sent something while the dead turn's stream closed.
    if (this.shuttingDown || this.activeTurns.has(active.chatId)) return
    try {
      await this.startTurnForChat({
        chatId: active.chatId,
        provider: active.provider,
        content: outOfMemoryResumeMessage(kill),
        attachments: [],
        model: active.model,
        effort: active.effort,
        serviceTier: active.serviceTier,
        planMode: active.planMode && !active.planExited,
        autoPlan: active.autoPlan,
        appendUserPrompt: false,
        ...(active.source ? { source: active.source } : {}),
      })
    } catch (error) {
      await this.failTurnForOom(active.chatId, error instanceof Error ? error.message : String(error))
    }
  }

  async forkChat(chatId: string, lineage?: { parentChatId?: string; createdByChatId?: string }, options?: { hidden?: boolean; chatId?: string }): Promise<{ chatId: string }> {
    const chat = this.store.requireChat(chatId)
    if (!chat.provider) {
      throw new Error("Chat must have a provider before forking")
    }
    if (!chat.sessionToken && !chat.pendingForkSessionToken) {
      throw new Error("Chat has no session to fork")
    }
    // The conversation is on the worker, so that is where it is copied.
    if (chat.remote) {
      if (!this.orchestration) throw new Error("This machine cannot reach the account's other machines.")
      return this.orchestration.forkStandIn(chat, lineage, options)
    }
    // It has no fork primitive, so the copy would start a session that knows
    // nothing of the transcript above it (`canForkChat`).
    if (chat.provider === "cursor") {
      throw new Error("A Cursor chat cannot be forked: Cursor has no way to copy a session.")
    }

    // A running chat is forkable: the fork branches from the last completed
    // turn, leaving the turn in flight out of the copy so it never inherits
    // tool calls whose results have not arrived. Nothing here touches the
    // source's turn — it keeps running.
    const running = this.activeTurns.has(chatId) || this.drainingStreams.has(chatId)
    const forked = await this.store.forkChat(chatId, { atLastCompletedTurn: running, ...lineage, ...options })
    this.analytics.track("chat_created")
    return { chatId: forked.id }
  }

  /**
   * Removes and returns the seqs of the prompts a turn-ending entry answers.
   *
   * The CLI also runs turns nobody sent. A task notification starts one, and
   * a resumed session opens with one about background commands the previous
   * process left running. Such a turn can end while the user's prompt waits
   * behind it in the CLI's queue. Crediting its result to the oldest pending
   * prompt ended the user's turn before the CLI had started it: "turn done"
   * with no reply. So each prompt carries an id, and the CLI echoes the ids a
   * turn consumed on its result.
   *
   * A result without ids answers none of ours, unless this CLI has never
   * echoed (a CLAUDE_EXECUTABLE wrapper), where oldest-first is all there
   * is. Error and interrupt results can come back without ids too (an
   * interrupted or failed turn), and they still go oldest-first so a failed
   * turn can't leave the chat spinning.
   */
  private takeAnsweredClaudePrompts(
    session: ClaudeSessionState,
    promptIds: string[] | undefined,
    endedEarly: boolean,
  ): number[] {
    if (promptIds?.length) {
      session.echoesPromptIds = true
      const answered = session.pendingPrompts.filter((prompt) => promptIds.includes(prompt.id))
      session.pendingPrompts = session.pendingPrompts.filter((prompt) => !promptIds.includes(prompt.id))
      return answered.map((prompt) => prompt.seq)
    }
    const head = session.pendingPrompts[0]
    if (!head) return []
    if (session.echoesPromptIds && !endedEarly) return []
    session.pendingPrompts.shift()
    return [head.seq]
  }

  /**
   * Re-registers an active turn for a Claude session that produced new
   * activity after its previous turn finished (e.g. a Monitor or Cron
   * wakeup continued the session). The resumed turn has no prompt seq, so
   * the next result that answers none of our prompts closes it through the
   * normal completion path in runClaudeSession.
   */
  private async resumeBackgroundTurn(session: ClaudeSessionState) {
    this.cancelIdleClose(session.chatId)
    const active: ActiveTurn = {
      chatId: session.chatId,
      provider: "claude",
      turn: {
        provider: "claude",
        stream: {
          async *[Symbol.asyncIterator]() {},
        },
        getAccountInfo: session.session.getAccountInfo,
        interrupt: session.session.interrupt,
        close: () => {},
      },
      claudeSessionId: session.id,
      model: session.model,
      effort: session.effort,
      planMode: session.planMode,
      autoPlan: session.autoPlan,
      delegator: session.delegator,
      status: "running",
      pendingTool: null,
      postToolFollowUp: null,
      hasFinalResult: false,
      cancelRequested: false,
      cancelRecorded: false,
      oomBaseline: this.outOfMemory.sample(),
    }
    this.activeTurns.set(session.chatId, active)
    await this.store.recordTurnStarted(session.chatId, session.model)
    this.emitStateChange(session.chatId)
  }

  private async runClaudeSession(session: ClaudeSessionState) {
    const customToolEvents = new KannaToolEventFilter()
    let oomResume: { active: ActiveTurn; kill: OomKill } | null = null
    try {
      for await (const event of session.session.stream) {
        if (this.claudeSessions.get(session.chatId) === session) this.touchIdleClose(session.chatId)
        if (event.type === "session_token" && event.sessionToken) {
          session.sessionToken = event.sessionToken
          await this.store.setSessionToken(session.chatId, event.sessionToken)
          this.emitStateChange(session.chatId)
          continue
        }

        if (!event.entry || customToolEvents.skip(event.entry)) continue

        const completedPromptSeqs = event.entry.kind === "result" || event.entry.kind === "interrupted"
          ? this.takeAnsweredClaudePrompts(session, event.promptIds, event.entry.kind === "interrupted" || event.entry.isError)
          : []

        // After an escape/cancel or steer, the SDK ends the cancelled turn
        // with a result of subtype error_during_execution (is_error, usually
        // no text). The cancel already appended an "interrupted" entry, so
        // persisting this would render a spurious "An unknown error
        // occurred." in the UI. Attribute the result to the prompts it
        // answers rather than relying on suppressResume, which a steered
        // follow-up prompt clears before the interrupt error lands.
        const isCancelledPromptErrorResult =
          event.entry.kind === "result"
          && event.entry.isError
          && completedPromptSeqs.length > 0
          && completedPromptSeqs.every((seq) => session.cancelledPromptSeqs.has(seq))
        if (!isCancelledPromptErrorResult) {
          await this.store.appendMessage(session.chatId, event.entry)
        }

        // Background wakeups (Monitor, Cron*, ScheduleWakeup, RemoteTrigger)
        // emit new activity after the previous turn completed. Re-register an
        // active turn so the chat reads as in-progress instead of idle.
        if (
          !this.activeTurns.has(session.chatId)
          && !session.suppressResume
          && this.claudeSessions.get(session.chatId) === session
          && (
            event.entry.kind === "assistant_text"
            || event.entry.kind === "tool_call"
            || event.entry.kind === "tool_result"
          )
        ) {
          await this.resumeBackgroundTurn(session)
        }

        if (event.entry.kind === "result" || event.entry.kind === "interrupted") {
          session.suppressResume = false
        }

        // Only this session's turn. A steer that restarts the session (after
        // a delegator flip, an effort change) starts the replacement before
        // this stream delivers the result of the prompt the steer cancelled,
        // and the replacement numbers its prompts from 1 too, so that result
        // would end the new turn as failed.
        const current = this.activeTurns.get(session.chatId)
        const active = current?.claudeSessionId === session.id ? current : undefined
        if (event.entry.kind === "system_init" && active) {
          active.status = "running"
          const chat = this.store.getChat(session.chatId)
          if (
            chat?.pendingForkSessionToken
            && session.sessionToken
            && session.sessionToken !== chat.pendingForkSessionToken
          ) {
            await this.store.setPendingForkSessionToken(session.chatId, null)
          }
          logClaudeSteer("claude_event_system_init", {
            chatId: session.chatId,
            sessionId: session.id,
            activePromptSeq: active.claudePromptSeq ?? null,
            pendingPromptSeqs: session.pendingPrompts.map((prompt) => prompt.seq),
          })
        }

        for (const seq of completedPromptSeqs) {
          session.cancelledPromptSeqs.delete(seq)
        }

        logClaudeSteer("claude_event", {
          chatId: session.chatId,
          sessionId: session.id,
          entryKind: event.entry.kind,
          activePromptSeq: active?.claudePromptSeq ?? null,
          completedPromptSeqs,
          activeStatus: active?.status ?? null,
          pendingPromptSeqs: session.pendingPrompts.map((prompt) => prompt.seq),
        })

        // A turn resumed by background activity has no prompt, so any result
        // that answers none of ours ends it.
        const completesActive = active?.claudePromptSeq == null
          ? completedPromptSeqs.length === 0
          : completedPromptSeqs.includes(active.claudePromptSeq)
        if (event.entry.kind === "result" && active && completesActive) {
          active.hasFinalResult = true
          if (event.entry.isError) {
            await this.store.recordTurnFailed(session.chatId, event.entry.result || "Turn failed")
          } else if (!active.cancelRequested) {
            await this.store.recordTurnFinished(session.chatId)
          }
          active.customTools?.abort()
          this.activeTurns.delete(session.chatId)
          if (!active.cancelRequested) {
            await this.maybeStartNextQueuedMessage(session.chatId)
          }
          this.notifySettled(session.chatId)
        }

        this.emitStateChange(session.chatId)
      }
    } catch (error) {
      const active = this.activeTurns.get(session.chatId)
      if (active?.claudeSessionId === session.id && !active.cancelRequested) {
        const message = error instanceof Error ? error.message : String(error)
        // The SDK reports the CLI's death as "terminated by signal SIGKILL".
        const oom = await this.checkOutOfMemory(active, message)
        if (oom?.resume) oomResume = { active, kill: oom.resume }
        const result = oom?.note ?? message
        await this.store.appendMessage(
          session.chatId,
          timestamped({
            kind: "result",
            subtype: "error",
            isError: true,
            durationMs: 0,
            result,
          })
        )
        await this.store.recordTurnFailed(session.chatId, result)
      }
    } finally {
      // Only evict if this session is still the chat's current one — a restart
      // (localPath/effort/autoPlan change, or a fork) closes the old session
      // and immediately registers a replacement, and the old stream's cleanup
      // lands afterwards. Deleting by chatId alone would drop the new session.
      if (this.claudeSessions.get(session.chatId) === session) {
        this.claudeSessions.delete(session.chatId)
      }
      // Only this session's turn. A restart registers the replacement's turn
      // before the old stream ends (the CLI takes a while to exit), and
      // dropping that one left the chat with no turn to finish: its first
      // reply re-registered it as a background turn, the prompt's result
      // could not close that, and the chat read "running" until stopped.
      const active = this.activeTurns.get(session.chatId)
      if (active?.provider === "claude" && active.claudeSessionId === session.id) {
        active.customTools?.abort()
        if (active.cancelRequested && !active.cancelRecorded) {
          await this.store.recordTurnCancelled(session.chatId)
        }
        this.activeTurns.delete(session.chatId)
      }
      // The session is gone, so nothing it spawned can report back. Only when
      // it is still the chat's session: a restart's replacement owns them now.
      if (!this.claudeSessions.has(session.chatId)) {
        this.closeRunningSubagents(session.chatId)
        this.ambientTaskIds.delete(session.chatId)
        this.foregroundTasks.delete(session.chatId)
      }
      session.session.close()
      session.onStreamEnd?.()
      // Here, once the dead session is gone, so the resume starts a new `claude`
      // rather than writing to the dead one; and before settling, so a parent
      // hears of the resumed turn's end, not this one's.
      if (oomResume) await this.resumeAfterOom(oomResume.active, oomResume.kill)
      this.emitStateChange(session.chatId)
      // An idle close ends a chat that had already settled; telling the
      // orchestrator again would read as a new turn's end.
      if (!session.idleClosed) this.notifySettled(session.chatId)
    }
  }

  private async generateTitleInBackground(chatId: string, messageContent: string, cwd: string, expectedCurrentTitle: string) {
    try {
      const result = await this.generateTitle(messageContent, cwd)
      if (result.failureMessage) {
        this.reportBackgroundError?.(
          `[title-generation] chat ${chatId} failed provider title generation: ${result.failureMessage}`
        )
      }
      if (!result.title || result.usedFallback) return

      const chat = this.store.requireChat(chatId)
      if (chat.title !== expectedCurrentTitle) return

      await this.store.renameChat(chatId, result.title)
      this.emitStateChange(chatId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.reportBackgroundError?.(
        `[title-generation] chat ${chatId} failed background title generation: ${message}`
      )
    }
  }

  private async runTurn(active: ActiveTurn) {
    const customToolEvents = new KannaToolEventFilter()
    try {
      for await (const event of active.turn.stream) {
        // Once cancelled, stop processing further stream events.
        // cancel() already removed us from activeTurns and notified the UI.
        if (active.cancelRequested) break

        if (event.type === "session_token" && event.sessionToken) {
          await this.store.setSessionToken(active.chatId, event.sessionToken)
          const chat = this.store.getChat(active.chatId)
          if (
            chat?.pendingForkSessionToken
            && event.sessionToken !== chat.pendingForkSessionToken
          ) {
            await this.store.setPendingForkSessionToken(active.chatId, null)
          }
          this.emitStateChange(active.chatId)
          continue
        }

        if (!event.entry || customToolEvents.skip(event.entry)) continue
        let entry = event.entry
        // Cursor, Grok and Codex report their process's death as an error
        // result in the stream rather than by throwing.
        if (entry.kind === "result" && entry.isError) {
          const oom = await this.checkOutOfMemory(active, entry.result)
          if (oom) {
            entry = { ...entry, result: oom.note }
            if (oom.resume) active.oomResume = oom.resume
          }
        }
        await this.store.appendMessage(active.chatId, entry)
        this.trackSubagentFromEntry(active.chatId, active.provider, entry)

        if (entry.kind === "system_init") {
          active.status = active.pendingTool ? "waiting_for_user" : "running"
        }

        if (entry.kind === "result") {
          active.hasFinalResult = true
          if (entry.isError) {
            await this.store.recordTurnFailed(active.chatId, entry.result || "Turn failed")
          } else if (!active.cancelRequested) {
            await this.store.recordTurnFinished(active.chatId)
          }
          // Remove from activeTurns as soon as the result arrives so the UI
          // transitions to idle immediately. The stream may still be open
          // (e.g. background tasks), but the user should be able to send
          // new messages without having to hit stop first.
          this.activeTurns.delete(active.chatId)
          // Track the still-open stream so the UI can show a draining
          // indicator and the user can stop background tasks.
          this.drainingStreams.set(active.chatId, { turn: active.turn })
        }

        this.emitStateChange(active.chatId)
      }
    } catch (error) {
      if (!active.cancelRequested) {
        const message = error instanceof Error ? error.message : String(error)
        const oom = await this.checkOutOfMemory(active, message)
        if (oom?.resume) active.oomResume = oom.resume
        const result = oom?.note ?? message
        await this.store.appendMessage(
          active.chatId,
          timestamped({
            kind: "result",
            subtype: "error",
            isError: true,
            durationMs: 0,
            result,
          })
        )
        await this.store.recordTurnFailed(active.chatId, result)
      }
    } finally {
      if (active.cancelRequested && !active.cancelRecorded) {
        await this.store.recordTurnCancelled(active.chatId)
      }
      active.customTools?.abort()
      active.turn.close()
      // Only remove if we're still the active turn for this chat.
      // We may have already been removed by result handling or cancel(),
      // and a new turn may have started for the same chatId.
      if (this.activeTurns.get(active.chatId) === active) {
        this.activeTurns.delete(active.chatId)
      }
      // Stream has fully ended — no longer draining.
      this.drainingStreams.delete(active.chatId)
      // These providers report a subagent only on this stream, so one still
      // marked running can never be closed and would hold the chat in
      // "waiting on subagent" for good. Not when a newer turn has started:
      // the log is that turn's now. Claude's tasks and Codex's agents outlive
      // the turn, and each has its own way of saying one has ended.
      if (tracksSubagentsFromTranscript(active.provider) && !this.activeTurns.has(active.chatId)) {
        this.closeRunningSubagents(active.chatId)
      }
      this.emitStateChange(active.chatId)

      if (active.oomResume && !active.cancelRequested) {
        // Ahead of the queue: the queued message comes after the resumed turn.
        await this.resumeAfterOom(active, active.oomResume)
      } else if (active.postToolFollowUp && !active.cancelRequested) {
        try {
          await this.startTurnForChat({
            chatId: active.chatId,
            provider: active.provider,
            content: active.postToolFollowUp.content,
            attachments: [],
            model: active.model,
            effort: active.effort,
            serviceTier: active.serviceTier,
            planMode: active.postToolFollowUp.planMode,
            // Codex-only path; carry the turn's mode through unchanged.
            autoPlan: active.autoPlan,
            appendUserPrompt: false,
            ...(active.postToolFollowUp.source ? { source: active.postToolFollowUp.source } : {}),
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await this.store.appendMessage(
            active.chatId,
            timestamped({
              kind: "result",
              subtype: "error",
              isError: true,
              durationMs: 0,
              result: message,
            })
          )
          await this.store.recordTurnFailed(active.chatId, message)
          this.emitStateChange(active.chatId)
        }
      } else if (!active.cancelRequested) {
        try {
          await this.maybeStartNextQueuedMessage(active.chatId)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await this.store.appendMessage(
            active.chatId,
            timestamped({
              kind: "result",
              subtype: "error",
              isError: true,
              durationMs: 0,
              result: message,
            })
          )
          await this.store.recordTurnFailed(active.chatId, message)
          this.emitStateChange(active.chatId)
        }
      }
      // Here rather than at the result: the stream is closed and any follow-up
      // or queued turn has had its chance to start.
      this.notifySettled(active.chatId)
    }
  }

  /**
   * `cascade: false` is "Stop this turn": the sub-chats this chat started go
   * on, and still report here when they finish. Without it they stop too.
   */
  async cancel(chatId: string, options?: { hideInterrupted?: boolean; cascade?: boolean }) {
    // A steer hides its interrupt and replaces the turn, and a shutdown brings
    // it back, so neither is a stop. Fired even when nothing is running here:
    // an idle chat can still have sub-chats to stop.
    const stopped = !options?.hideInterrupted && !this.shuttingDown
    if (stopped && options?.cascade !== false) this.onChatStopped?.(chatId)

    // Also clean up any draining stream for this chat.
    const draining = this.drainingStreams.get(chatId)
    if (draining) {
      draining.turn.close()
      this.drainingStreams.delete(chatId)
    }

    const active = this.activeTurns.get(chatId)
    if (!active) return

    logClaudeSteer("cancel_requested", {
      chatId,
      provider: active.provider,
      activePromptSeq: active.claudePromptSeq ?? null,
    })

    // Guard against concurrent cancel() calls — only the first one does work.
    if (active.cancelRequested) return
    active.cancelRequested = true

    // Keep in-flight stream entries (emitted before the interrupt lands)
    // from re-registering an active turn via resumeBackgroundTurn, and mark
    // the cancelled prompt so its interrupt error result gets dropped.
    if (active.provider === "claude") {
      const session = this.claudeSessions.get(chatId)
      if (session) {
        session.suppressResume = true
        if (active.claudePromptSeq != null) {
          session.cancelledPromptSeqs.add(active.claudePromptSeq)
        }
      }
    }

    const pendingTool = active.pendingTool
    active.pendingTool = null
    active.customTools?.abort()

    if (pendingTool && pendingTool.resultOwner !== "tool") {
      const result = discardedToolResult(pendingTool.tool)
      await this.store.appendMessage(
        chatId,
        timestamped({
          kind: "tool_result",
          toolId: pendingTool.toolUseId,
          content: result,
        })
      )
      // These adapters hold their stream open until the request resolves.
      if (
        (active.provider === "codex" && pendingTool.tool.toolKind === "exit_plan_mode")
        || active.provider === "grok"
        || active.provider === "antigravity"
      ) {
        pendingTool.resolve(result)
      }
    }

    await this.store.appendMessage(chatId, timestamped({ kind: "interrupted", hidden: options?.hideInterrupted }))
    await this.store.recordTurnCancelled(chatId)
    active.cancelRecorded = true
    active.hasFinalResult = true

    // Remove from activeTurns immediately so the UI reflects the cancellation
    // right away, rather than waiting for interrupt() which may hang.
    this.activeTurns.delete(chatId)
    if (active.provider === "codex") {
      // Codex's agents run on after the turn that spawned them is interrupted,
      // and each still reports its own end, so their rows stay as they are. A
      // stop is meant for them too. A steer is not: its new turn can go on
      // waiting for them.
      if (stopped) void this.codexManager.stopAgents?.(chatId)
    } else {
      this.closeRunningSubagents(chatId)
    }
    this.emitStateChange(chatId)
    if (stopped) this.notifySettled(chatId)
    logClaudeSteer("cancel_active_turn_deleted", {
      chatId,
      provider: active.provider,
      activePromptSeq: active.claudePromptSeq ?? null,
    })

    // Now attempt to interrupt/close the underlying stream in the background.
    // This is best-effort — the turn is already removed from active state above,
    // and runTurn()'s finally block will also call close().
    try {
      // A peer turn's interrupt stops the chat on the worker, which only a
      // stop asks for. A steer replaces this turn with a message to that
      // same chat, and a shutdown comes back to it, so for those the turn
      // only stops reading (`close`, below) and the worker's chat runs on.
      if (!active.remote || stopped) {
        await Promise.race([
          active.turn.interrupt(),
          new Promise((resolve) => setTimeout(resolve, 5_000)),
        ])
      }
    } catch {
      // interrupt() failed — force close
    }
    active.turn.close()
  }

  private async requestToolInput(chatId: string, request: HarnessToolRequest, signal?: AbortSignal): Promise<unknown> {
    const active = this.activeTurns.get(chatId)
    if (!active || active.cancelRequested) throw new Error("Chat turn ended")
    signal?.throwIfAborted()
    if (active.agentToAgent) return this.refuseToolInput(active, request)
    if (active.pendingTool) throw new Error("Another tool is waiting for user input")
    return new Promise<unknown>((resolve) => {
      const pending: PendingToolRequest = {
        toolUseId: request.tool.toolId,
        tool: request.tool,
        resultOwner: request.resultOwner,
        validateResult: request.validateResult,
        resolve: (result) => {
          signal?.removeEventListener("abort", abort)
          resolve(result)
        },
      }
      const abort = () => {
        if (active.pendingTool === pending) {
          active.pendingTool = null
          active.status = "running"
          this.emitStateChange(chatId)
        }
        pending.resolve(discardedToolResult(pending.tool))
      }
      signal?.addEventListener("abort", abort, { once: true })
      active.pendingTool = pending
      active.status = "waiting_for_user"
      this.emitStateChange(chatId)
    })
  }

  /**
   * A prompt for the user in a turn another chat's agent started. Nobody is
   * watching, so it would wait for good, and so would the chat that sent the
   * work. This is the one place every such prompt is refused, on every
   * provider: each one's adapter turns the throw into the tool's failure
   * (Claude's `canUseTool` denies, Codex answers with it, a Kanna tool
   * returns it as its error). See `agent-to-agent.ts`.
   */
  private async refuseToolInput(active: ActiveTurn, request: HarnessToolRequest): Promise<unknown> {
    const { tool } = request
    // Claude under Auto Plan put itself in plan mode, and only an approved
    // ExitPlanMode lets it out. Refused, it would stay read-only into every
    // later turn of the session, so its plan goes ahead, as the note tells
    // it to. A turn the sender put in plan mode is refused below instead.
    if (tool.toolKind === "exit_plan_mode" && !active.planMode) {
      const approved = { confirmed: true }
      if (request.resultOwner !== "tool") {
        await this.store.appendMessage(active.chatId, timestamped({ kind: "tool_result", toolId: tool.toolId, content: approved }))
      }
      return approved
    }
    const message = buildPromptRefusal(tool.toolKind)
    // A Kanna tool records its own result; the rest are recorded here, as
    // `respondTool` records an answer.
    if (request.resultOwner !== "tool") {
      await this.store.appendMessage(active.chatId, timestamped({ kind: "tool_result", toolId: tool.toolId, content: message, isError: true }))
      // Their CLI ended its turn on the call and takes the answer as the next
      // prompt (`respondTool`), so the refusal goes the same way.
      if (active.provider === "grok" || active.provider === "antigravity") {
        active.postToolFollowUp = { content: message, planMode: active.planMode, source: active.source }
      }
    }
    this.emitStateChange(active.chatId)
    throw new Error(message)
  }

  /**
   * The user's answer to a `request_secrets` form. The values are stored
   * here and go no further: the waiting tool is handed the names, which are
   * all the agent and the transcript ever see.
   */
  async submitSecrets(command: Extract<ClientCommand, { type: "secrets.submit" }>): Promise<RequestSecretsToolResult> {
    const active = this.activeTurns.get(command.chatId)
    const pending = active?.pendingTool
    if (!active || !pending) throw new Error("No pending tool request")
    if (pending.toolUseId !== command.toolUseId || pending.tool.toolKind !== "request_secrets") {
      throw new Error("Tool response does not match active request")
    }
    if (pending.submitting) throw new Error("These secrets are already being saved")
    const chat = this.store.requireChat(command.chatId)
    const project = this.store.getProject(chat.projectId)
    if (!project) throw new Error("Project not found")

    pending.submitting = true
    let result: RequestSecretsToolResult
    try {
      result = await this.secrets.submitRequest({
        project: { id: project.id, localPath: project.localPath },
        chatId: command.chatId,
        fields: pending.tool.input.fields,
        values: command.values,
        cancel: command.cancel,
      })
    } finally {
      pending.submitting = false
    }

    // Stopped while the values were being stored: they are saved, and the
    // tool has already been told it was cancelled.
    if (active.pendingTool !== pending) return result
    active.pendingTool = null
    active.status = "running"
    pending.resolve(result)
    this.emitStateChange(command.chatId)
    return result
  }

  async respondTool(command: Extract<ClientCommand, { type: "chat.respondTool" }>) {
    const active = this.activeTurns.get(command.chatId)
    if (!active || !active.pendingTool) {
      throw new Error("No pending tool request")
    }

    const pending = active.pendingTool
    if (pending.toolUseId !== command.toolUseId) {
      throw new Error("Tool response does not match active request")
    }
    if (pending.tool.toolKind === "request_secrets") {
      throw new Error("Answer request_secrets with secrets.submit")
    }
    pending.validateResult?.(command.result)

    if (pending.resultOwner !== "tool") {
      await this.store.appendMessage(
        command.chatId,
        timestamped({
          kind: "tool_result",
          toolId: command.toolUseId,
          content: command.result,
        })
      )
    }

    active.pendingTool = null
    active.status = "running"

    if (pending.tool.toolKind === "exit_plan_mode") {
      const result = (command.result ?? {}) as {
        confirmed?: boolean
        clearContext?: boolean
        message?: string
      }
      if (result.confirmed) {
        active.planExited = true
        // The chat is no longer read-only, and the record is what a turn Kanna
        // starts on its own reads: a sub-chat's report, a schedule, a resume.
        await this.store.setPlanMode(command.chatId, false)
      }
      if (result.confirmed && result.clearContext) {
        await this.store.setSessionToken(command.chatId, null)
        await this.store.appendMessage(command.chatId, timestamped({ kind: "context_cleared" }))
      }

      // None of these can hand the answer back to the running agent, so it
      // goes in a follow-up turn on the same session (see grok-cli startTurn).
      if (active.provider === "codex" || active.provider === "grok" || active.provider === "antigravity") {
        active.postToolFollowUp = result.confirmed
          ? {
              content: result.message
                ? `Proceed with the approved plan. Additional guidance: ${result.message}`
                : "Proceed with the approved plan.",
              planMode: false,
            }
          : {
              content: result.message
                ? `Revise the plan using this feedback: ${result.message}`
                : "Revise the plan using this feedback.",
              planMode: true,
            }
      }
    } else if (
      pending.tool.toolKind === "ask_user_question"
      // A Kanna tool's own question (`resultOwner: "tool"`) is answered in place.
      && pending.resultOwner !== "tool"
      && (active.provider === "grok" || active.provider === "antigravity")
    ) {
      active.postToolFollowUp = {
        content: formatQuestionAnswersFollowUp(pending.tool.input.questions, command.result),
        planMode: active.planMode,
      }
    }

    pending.resolve(command.result)

    this.emitStateChange(command.chatId)
  }
}
