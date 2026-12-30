import type {
  AgentProvider,
  ChatNextRun,
  ChatSchedule,
  KannaStatus,
  MessageSource,
  ScheduleTrigger,
  SubagentActivity,
  TranscriptEntry,
} from "../shared/types"
import { stripSystemMessages } from "../shared/message-preview"
import { peerViewChatId } from "../shared/peer-view"
import { getCodexReasoningOptions, providerHasKannaTools } from "../shared/types"
import { buildAgentToAgentNote, type AgentToAgentTurn } from "./agent-to-agent"
import type { ChatChange, ChatCommands } from "./chat-commands"
import { getForkedChatTitle, type EventStore } from "./event-store"
import type { ChatRecord, ChatRemote } from "./events"
import { renderToolResultContent } from "./handoff"
import { FLEET_UNAVAILABLE_ERROR, NOT_MAIN_ERROR, PEER_CALL_KEY_FIELD, PeerCallError, type PeerClient } from "./peer-client"
import { createSecretsInbox } from "./peer-secrets"
import { formatPeerSessionToken, parsePeerSessionToken } from "./peer-turn"
import type { SecretsService } from "./secrets"
import { linkChatMachine } from "./peer-link-machine"
import { getServerProviderCatalog, normalizeServerModel, SERVER_PROVIDERS } from "./provider-catalog"
import {
  computeFirstRun,
  MIN_SCHEDULE_INTERVAL_MS,
  parseTimeOfDay,
  ScheduleRunner,
  type ScheduleFireResult,
} from "./schedules"
import { timestamped } from "./transcript"

/**
 * What an agent can do to chats, and the rules that keep that safe.
 *
 * Every write here is something the user can already do from the client, and
 * it runs the same function the WebSocket router runs for the user
 * (`chat-commands.ts`). What this file adds is the actor: each method takes
 * the id of the chat whose agent is asking, and checks the rules that apply
 * to an agent before the command runs.
 *
 * A sub-chat is a chat with a parent link, not a separate kind of object. The
 * link carries three behaviours: the sub-chat's result goes back to the parent
 * as a message, the parent is not finished while the sub-chat runs, and
 * stopping the parent stops the sub-chat.
 *
 * A chat the parent adopted (`send_message` with `adopt`) was not started by
 * it and may be one the user works in. It gets the first behaviour whole. It
 * holds the parent only while it owes a report, and stopping the parent
 * leaves it running. `ChatRecord.adopted` marks it.
 *
 * A delegator (`ChatRecord.delegator`) is a chat whose job is to hand work
 * on and hear back. Its agent is asked to keep every chat it uses under it,
 * and that is not left to the asking: whatever it passes, a chat it creates
 * or forks is its sub-chat, and a chat it messages is adopted.
 *
 * Whether the sidebar lists a chat is its own field (`ChatRecord.hidden`),
 * not the parent link. A chat started under another is hidden and an adopted
 * one is listed, unless the agent passes `showInSidebar`. A delegator's
 * listed chat is still its sub-chat: the user asked to see the work, not to
 * take it from the chat that runs it.
 */

/**
 * What a chat an agent makes is: the agent has to say, as nothing in a
 * chat's message tells Kanna whether it was meant to coordinate or to work.
 * Here for `setSchedule`, which asks the same, and for the tools' schemas.
 */
export const DELEGATOR_DESCRIPTION = "Required. false for a chat that does the work itself, almost always the right choice. true for a chat that coordinates sub-chats of its own and does none of the work."
export const DELEGATOR_REQUIRED = (tool: string) => `${tool} needs delegator: false for a chat that does the work itself, true for one that coordinates sub-chats of its own and does none of the work.`

/** Where a new schedule's runs go, which `setSchedule` asks for outright. */
export const NEW_CHAT_REQUIRED = "set_schedule needs newChat to create a schedule: false sends every run to one existing chat (chatId, or this chat), which suits almost every automation; true starts a new chat on each run, only for runs that are each independent."

/** A chat with no parent is in no task log, so a list is the only place it is shown. */
const UNLISTED_ORPHAN_ERROR = "A chat that is not a sub-chat of this one has to be in the sidebar: nothing else would show it. Leave showInSidebar unset, or keep the chat a sub-chat."

/**
 * Agent-created chats nest at most this deep below a chat the user started.
 * How many run at once is deliberately not capped (T3 Code has no such cap
 * either): a delegator fanning out work kept hitting one and retrying.
 */
export const MAX_CHAT_DEPTH = 3

/** How far back a chat's final message is looked for. */
const TAIL_ENTRIES = 400
/**
 * A report carries the sub-chat's last reply whole. A parent that got part of
 * one went back to read the rest four times out of five, so this is only a
 * guard against pathological output. It matches what one `read_chat` call
 * returns, so a reply cut here is read whole in one call.
 */
const REPORT_TEXT_LIMIT = 50_000
/**
 * Characters of entry text one `read_chat` call returns. Entries come whole
 * up to it; one that does not fit is cut, marked, and read on with `next`.
 * Claude Code drops MCP results over about 25k tokens, so it stays under.
 */
const READ_TOTAL_TEXT_LIMIT = 50_000
/** Entries back from the end a `read_chat` with no `after` reads first, before reading the whole transcript. */
const READ_TAIL_WINDOW = 2_000
const SUBCHAT_TASK_PREFIX = "chat:"
/** Sub-chats listed in a parent's task log. Everything running is always listed. */
const TASK_LOG_CHATS = 20
/** Tries of a `fork_chat` on another machine, and the wait after the first. The caller is waiting for the answer. */
const REMOTE_FORK_TRIES = 3
const REMOTE_FORK_RETRY_MS = 500
const BOOT_SWEEP_MS = 60_000
/**
 * How long a sub-chat whose background work ended is given to start the turn
 * that answers it, before its parent is told it is finished. Long, because a
 * provider can think for a while before the first thing it says, and nothing
 * is lost by the parent reading "waiting" a little longer.
 */
const CLOSE_OUT_GRACE_MS = 60_000

/** The coordinator, as far as the orchestrator needs it. Narrow so tests can stand in for it. */
export interface OrchestratorAgent {
  isBusy(chatId: string): boolean
  /** Whether its running turn was told it is a delegator. Undefined with none running. */
  turnDelegator?(chatId: string): boolean | undefined
  isDraining(chatId: string): boolean
  /** Work handed to another agent of the provider's is still going. What a chat waits on. */
  hasDelegatedWork(chatId: string): boolean
  /** The kinds of task it left running that it is not waiting on: `shell`, `monitor`. */
  getLeftRunning(chatId: string): string[]
  isPlanning(chatId: string): boolean
  getActiveStatuses(): Map<string, KannaStatus>
  /** Used directly only for the cascade, which is not an action anyone asked for. */
  cancel(chatId: string): Promise<void>
}

interface OrchestratorArgs {
  store: EventStore
  agent: OrchestratorAgent
  commands: ChatCommands
  /** Push the snapshots an action changed. */
  push: (change: ChatChange) => void
  onError?: (message: string) => void
  now?: () => number
  /** Tests shorten it. See `CLOSE_OUT_GRACE_MS`. */
  closeOutGraceMs?: number
  /**
   * Reaches the account's other machines (`peer-client.ts`). Without it, as
   * in tests and on a machine that never paired, nothing here delegates.
   */
  peer?: PeerClient
  /** This machine's secrets, for `importSecret`. A getter: no keychain is touched until one is imported. */
  secrets?: () => SecretsService
}

/**
 * A chat's state as an agent should read it. `running` covers queued work.
 * The two waiting states are a chat whose own turn ended while work it handed
 * off is still going: `waiting_on_subagent` for its provider's own agents (a
 * subagent, a workflow), `waiting_on_subchats` for chats it started. A shell
 * or a monitor it left running is neither: that chat reads as its last turn
 * ended.
 *
 * They are one state to the user (`KannaStatus`), and two here because an
 * agent can act on one and not the other: a sub-chat can be read, messaged
 * and stopped with the chat tools, and a provider's task cannot. A chat with
 * both reads `waiting_on_subagent`.
 */
export type AgentChatStatus =
  | "idle"
  | "running"
  | "needs_input"
  | "waiting_on_subagent"
  | "waiting_on_subchats"
  | "completed"
  | "failed"
  | "cancelled"

/** "a shell", "a shell and a monitor": what a chat left running, as a report says it. Null for nothing. */
function describeLeftRunning(types: string[]) {
  const names = [...new Set(types.map((type) => (
    type === "shell" ? "a shell" : type === "monitor" ? "a monitor" : "a background task"
  )))]
  if (names.length <= 1) return names[0] ?? null
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
}

/** The chat, or something under it, is still working. Its result is not in yet. */
function isStillGoing(status: AgentChatStatus) {
  return status === "running" || status === "waiting_on_subagent" || status === "waiting_on_subchats"
}

export interface AgentChatSummary {
  chatId: string
  title: string
  link: string
  projectId: string
  status: AgentChatStatus
  provider: AgentProvider | null
  model?: string
  planMode: boolean
  parentChatId?: string
  /** The parent adopted it and did not start it. See `ChatRecord.adopted`. */
  adopted?: true
  /** Not in the user's sidebar: shown with its parent. See `ChatRecord.hidden`. */
  hidden?: true
  /** It hands work to the chats under it instead of doing it. See `ChatRecord.delegator`. */
  delegator?: true
  /** Its work runs on this other machine of the account. See `ChatRecord.remote`. */
  machine?: string
  /** Settings staged for its next turn (`update_chat`). See `ChatNextRun`. */
  nextRun?: { provider: AgentProvider; model?: string; effort?: string; planMode: boolean }
  forkedFromChatId?: string
  createdByChatId?: string
  lastMessageAt?: string
  turnCount: number
  queuedMessages: number
  /**
   * Its last turn was stopped and the queue is held: nothing in it starts on
   * its own. `update_queued_message` with `send_now` resumes it.
   */
  queuePaused?: true
  archived?: true
  pinned?: true
  done?: true
  unread?: true
}

export interface ChatOutcome {
  chatId: string
  title: string
  link: string
  status: AgentChatStatus
  /** The chat's last reply, or the error that ended its turn. */
  finalMessage?: string
  /** `finalMessage` is the start of a reply longer than `REPORT_TEXT_LIMIT`: where `read_chat` picks it up. */
  cut?: { index: number; textOffset: number; totalChars: number }
}

/**
 * What `read_chat` can filter on. The names are the transcript's entry kinds,
 * with two of its own: `report` is a prompt that is a report from sub-chats
 * (a `user_prompt` with a report source), and `reply` is each turn's last
 * `assistant_text`, the agent's answer without its narration.
 */
export const READ_CHAT_KINDS = ["user_prompt", "report", "assistant_text", "reply", "tool_call", "tool_result", "result", "interrupted"] as const
export type ReadChatKind = typeof READ_CHAT_KINDS[number]
/** What was said: no tool traffic. */
const DEFAULT_READ_KINDS: readonly ReadChatKind[] = ["user_prompt", "report", "assistant_text", "result", "interrupted"]

export interface ReadChatEntry {
  /** Position in the transcript, for `after` and `before`. */
  index: number
  kind: Exclude<ReadChatKind, "reply">
  text: string
  at: string
  /** Set when a prompt did not come from the user. */
  from?: MessageSource
  /** An `assistant_text` that ends its turn: the reply. */
  final?: true
  /** On `tool_call`: the tool's name. */
  tool?: string
  /** On `tool_call` and `tool_result`: pairs a result with its call. */
  toolId?: string
  error?: true
  /** `text` is part of the entry, from `textOffset` on, out of `totalChars`. */
  truncated?: true
  textOffset?: number
  totalChars?: number
}

/** The arguments that read the next or the previous page, as `read_chat` takes them. */
interface ReadChatPosition {
  after?: number
  before?: number
  textOffset?: number
  kinds?: ReadChatKind[]
  lastTurns?: number
}

interface ReadableRow {
  index: number
  kind: ReadChatEntry["kind"]
  entry: TranscriptEntry
  final: boolean
}

/** One sub-chat's part of a report: the line for the agent, and what it said. */
interface ReportSection {
  header: string
  reply?: string
}

interface RunOptions {
  provider?: AgentProvider
  model?: string
  effort?: string
  planMode?: boolean
}

/** What a run falls back to for each setting a message leaves out. */
interface RunDefaults {
  provider: AgentProvider | null
  model?: string
  effort?: string
  planMode: boolean
  autoPlan: boolean
}

/**
 * A model the provider lists. Pi's are open-ended (any OpenRouter id), so any
 * id goes there. The others' lists are the live ones their harness reported.
 */
function checkModel(provider: AgentProvider, model: string) {
  if (provider === "pi") return
  const catalog = getServerProviderCatalog(provider)
  const id = normalizeServerModel(provider, model)
  if (!catalog.models.some((option) => option.id === id || option.aliases?.includes(model))) {
    throw new Error(`${catalog.label} has no model "${model}". get_context lists each provider's models.`)
  }
}

/** An effort the provider offers, and the model takes. With no model, the provider's default model. */
function checkEffort(provider: AgentProvider, model: string | undefined, effort: string) {
  const catalog = getServerProviderCatalog(provider)
  if (catalog.efforts.length === 0) throw new Error(`${catalog.label} has no reasoning effort to set.`)
  const modelId = normalizeServerModel(provider, model)
  const option = catalog.models.find((candidate) => candidate.id === modelId)
  if (option && !option.supportsEffort) throw new Error(`${option.label} takes no reasoning effort.`)
  const offered = provider === "codex"
    ? getCodexReasoningOptions(modelId, catalog.models).map((entry) => entry.id)
    : catalog.efforts.map((entry) => entry.id).filter((id) => provider !== "claude" || id !== "max" || option?.supportsMaxReasoningEffort)
  if (!offered.includes(effort)) {
    throw new Error(`${option?.label ?? modelId} has no "${effort}" effort. It takes: ${offered.join(", ")}.`)
  }
}

function summarizeNextRun(run: ChatNextRun): NonNullable<AgentChatSummary["nextRun"]> {
  return {
    provider: run.provider,
    ...(run.model ? { model: run.model } : {}),
    ...(run.effort ? { effort: run.effort } : {}),
    planMode: run.planMode,
  }
}

function chatLink(chatId: string) {
  return `/chat/${chatId}`
}

function clip(text: string, limit: number) {
  if (text.length <= limit) return { text, truncated: false }
  return { text: `${text.slice(0, limit)}…`, truncated: true }
}

/** An entry's whole text as `read_chat` returns it. Tool entries need their payload merged back first. */
function readableText(entry: TranscriptEntry): string {
  switch (entry.kind) {
    case "user_prompt": return entry.content
    case "assistant_text": return entry.text
    case "tool_call": return `${entry.tool.toolName} ${JSON.stringify(entry.tool.input)}`
    case "tool_result": return renderToolResultContent(entry.content)
    case "result": return entry.result || "unknown error"
    case "interrupted": return "Turn stopped."
    default: return ""
  }
}

function toReadChatEntry(row: ReadableRow, text: string): ReadChatEntry {
  const { entry } = row
  return {
    index: row.index,
    kind: row.kind,
    text,
    at: iso(entry.createdAt),
    ...(entry.kind === "user_prompt" && entry.source ? { from: entry.source } : {}),
    ...(row.final ? { final: true as const } : {}),
    ...(entry.kind === "tool_call" ? { tool: entry.tool.toolName, toolId: entry.tool.toolId } : {}),
    ...(entry.kind === "tool_result" ? { toolId: entry.toolId } : {}),
    ...((entry.kind === "tool_result" || entry.kind === "result") && entry.isError ? { error: true as const } : {}),
  }
}

/**
 * Sections joined into one report, or added to one already waiting in the
 * parent's queue. A rule goes ahead of a sub-chat's words only when words
 * came before them (`splitReportSections` reads it that way).
 */
function appendReportSection(report: string, section: ReportSection) {
  const shown = stripSystemMessages(report) !== ""
  const body = section.reply ? `${section.header}\n\n${shown ? "---\n\n" : ""}${section.reply}` : section.header
  return report ? `${report}\n\n${body}` : body
}

function iso(timestamp: number) {
  return new Date(timestamp).toISOString()
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export class ChatOrchestrator {
  private readonly store: EventStore
  private readonly agent: OrchestratorAgent
  private readonly commands: ChatCommands
  private readonly push: (change: ChatChange) => void
  private readonly onError: (message: string) => void
  private readonly now: () => number
  private readonly schedules: ScheduleRunner
  /** Reports being written, so two turn ends in a row send one. */
  private readonly reporting = new Set<string>()
  /** The last report delivery under way per parent, for the next one to follow. */
  private readonly deliveries = new Map<string, Promise<void>>()
  /**
   * Sub-chats whose report is in, with a shell or a monitor of their own still
   * running. Such a chat is not waiting on anything, so it owes nothing and
   * holds nobody. But a shell can give it another turn when it ends, and a
   * monitor each time it fires, and that turn is its parent's to hear of: a
   * turn starting in one of these owes a report again. When that turn's
   * report goes with the monitor still running, the chat is watched again.
   * The value is the timer that drops the entry, set once nothing is left
   * running (see `handleChatSettled`).
   *
   * In memory only. A restart ends the provider's session and its tasks with
   * it, so there is no later turn left to watch for.
   */
  private readonly laterTurns = new Map<string, ReturnType<typeof setTimeout> | null>()
  /**
   * Sub-chats whose latest turn started while they owed their parent a
   * report, until a report covers it. The turn that starts next looks here to
   * know whether the one before it was the parent's to hear (`reportEndedTurn`).
   *
   * In memory only. A restart resumes a turn, and its start sets this again.
   */
  private readonly owedTurns = new Set<string>()
  /** Sub-chats waiting out `closeOutGraceMs` before their last report. See `closeOutDue`. */
  private readonly closeOuts = new Map<string, { ready: boolean; timer?: ReturnType<typeof setTimeout> }>()
  private readonly closeOutGraceMs: number
  private readonly peer: PeerClient | null
  private readonly secrets: (() => SecretsService) | null
  /** The keys a secret imported from another machine is encrypted to on its way here. */
  private readonly secretsInbox = createSecretsInbox()
  private childIndex: { version: number; byParent: Map<string, ChatRecord[]> } | null = null
  private bootSweep: ReturnType<typeof setTimeout> | null = null

  constructor(args: OrchestratorArgs) {
    this.store = args.store
    this.agent = args.agent
    this.commands = args.commands
    this.push = args.push
    this.onError = args.onError ?? (() => {})
    this.now = args.now ?? Date.now
    this.closeOutGraceMs = args.closeOutGraceMs ?? CLOSE_OUT_GRACE_MS
    this.peer = args.peer ?? null
    this.secrets = args.secrets ?? null
    this.schedules = new ScheduleRunner({
      store: this.store,
      fire: (schedule) => this.fireSchedule(schedule),
      onFired: (schedule, result) => {
        // A run can create a chat, which the sidebar and the project list show.
        if (result.outcome === "sent") this.push({ sidebar: true, localProjects: true, chatIds: [result.chatId] })
        // Every run, skipped ones too, is a new line in the schedule's history.
        this.pushSchedule(this.store.getSchedule(schedule.id) ?? schedule)
      },
      onError: (schedule, error) => {
        this.onError(`schedule ${schedule.id} (${schedule.name}) failed to run: ${errorMessage(error)}`)
      },
      now: this.now,
    })
  }

  /**
   * Arms the schedules and sends any report a restart interrupted: a sub-chat
   * that finished just before the process went down still owes its parent.
   */
  start() {
    this.schedules.start()
    this.sweepReports()
    // Once more after boot has resumed what it is going to resume. A sub-chat
    // whose resume was skipped has no turn end coming to send its report.
    this.bootSweep = setTimeout(() => this.sweepReports(), BOOT_SWEEP_MS)
    this.bootSweep.unref?.()
  }

  dispose() {
    this.schedules.dispose()
    if (this.bootSweep) clearTimeout(this.bootSweep)
    for (const chatId of [...this.closeOuts.keys()]) this.cancelCloseOut(chatId)
    for (const chatId of [...this.laterTurns.keys()]) this.forgetLaterTurn(chatId)
  }

  private sweepReports() {
    for (const chat of this.store.state.chatsById.values()) {
      if (chat.reportOwed && !chat.deletedAt) void this.maybeReport(chat.id)
    }
  }

  // ── State ──────────────────────────────────────────────────────────────

  private childrenOf(chatId: string): ChatRecord[] {
    const version = this.store.stateVersion
    if (this.childIndex?.version !== version) {
      const byParent = new Map<string, ChatRecord[]>()
      for (const chat of this.store.state.chatsById.values()) {
        if (!chat.parentChatId || chat.deletedAt) continue
        const siblings = byParent.get(chat.parentChatId)
        if (siblings) siblings.push(chat)
        else byParent.set(chat.parentChatId, [chat])
      }
      this.childIndex = { version, byParent }
    }
    return this.childIndex.byParent.get(chatId) ?? []
  }

  /** A turn of the chat's own is running, about to run, or still closing its stream. */
  private hasTurnInFlight(chat: ChatRecord) {
    // Cut short by a shutdown and about to be picked back up.
    if (chat.resumePending) return true
    if (this.agent.isBusy(chat.id) || this.agent.isDraining(chat.id)) return true
    // A queue normally drains as soon as the turn ends, so messages in it mean
    // a turn is about to start. The exception is a stopped chat, whose queue
    // is parked until someone sends again (`isQueuePaused`).
    const queued = this.store.getQueuedMessages(chat.id).length
    return queued > 0 && chat.lastTurnOutcome !== "cancelled"
  }

  /**
   * A stop holds the queue: the next message does not start when the turn
   * ends, so a person who stopped a chat can change what was lined up before
   * it runs. That holds for a sub-chat stopped with its parent too. Nothing
   * releases it but a send, so it is shown as paused, to the user and to
   * agents, with sending one now as the way on.
   */
  isQueuePaused(chat: ChatRecord) {
    if (chat.lastTurnOutcome !== "cancelled" || this.agent.isBusy(chat.id)) return false
    return this.store.getQueuedMessages(chat.id).length > 0
  }

  /**
   * The chat itself has nothing running and nothing about to run. Says nothing
   * of its sub-chats. A shell or a monitor it left running does not keep it
   * from this: neither is work the chat is waiting on (`laterTurns` covers
   * what they may wake).
   */
  private isSelfSettled(chat: ChatRecord) {
    return !this.hasTurnInFlight(chat) && !this.agent.hasDelegatedWork(chat.id)
  }

  /** A chat this one started is still going, or has a report on its way here. */
  private hasLiveSubchats(chatId: string) {
    return this.childrenOf(chatId).some((child) => this.holdsParent(child))
  }

  /** How many sub-chats are holding this chat in its wait: the count behind `hasLiveSubchats`. */
  countSubchatsHolding(chatId: string) {
    return this.childrenOf(chatId).filter((child) => this.holdsParent(child)).length
  }

  /**
   * Whether this sub-chat keeps its parent from being finished. One the
   * parent started does for as long as it works. An adopted one has turns its
   * parent never asked for (the user typing in it), so it holds the parent
   * only until the report it owes is in.
   *
   * Neither does while a schedule's run is what it owes (`reportScheduleId`).
   * The parent never asked for that turn, and a schedule that runs every few
   * minutes would keep it waiting for good. The report still wakes it.
   */
  private holdsParent(child: ChatRecord, seen?: Set<string>) {
    if (child.reportScheduleId) return false
    if (this.isReportDue(child)) return true
    return !child.adopted && this.isLive(child.id, seen)
  }

  /**
   * Every chat with a sub-chat still going under it, for the status the user
   * sees (`AgentCoordinator.getChatStatuses`). The same answer as asking
   * `hasLiveSubchats` of each chat. `unsettled` is the chats the coordinator
   * knows to have a turn or background work going.
   *
   * Worked out from the bottom up, because it runs on every push: nearly
   * every sub-chat there has ever been finished long ago, and going down from
   * each parent would look at all of them. Only a chat that is still going,
   * or owes a report, puts the chats above it in the set.
   */
  getChatsWaitingOnSubchats(unsettled: Iterable<string>): Set<string> {
    const candidates = new Set(unsettled)
    for (const chatId of this.reporting) candidates.add(chatId)
    for (const chatId of this.store.state.queuedMessagesByChatId.keys()) candidates.add(chatId)
    for (const chat of this.store.state.chatsById.values()) {
      if (chat.parentChatId && (chat.reportOwed || chat.resumePending)) candidates.add(chat.id)
    }
    const waiting = new Set<string>()
    for (const chatId of candidates) {
      let chat = this.store.getChat(chatId)
      if (!chat?.parentChatId) continue
      if (!this.isReportDue(chat) && this.isSelfSettled(chat)) continue
      // A chat with a live sub-chat is live itself, so the wait goes all the
      // way up. A parent already in the set has had its own walked. The walk
      // ends at an adopted chat that owes nothing, and at one on a
      // schedule's run (`holdsParent`).
      while (chat?.parentChatId && !chat.reportScheduleId && (!chat.adopted || this.isReportDue(chat)) && !waiting.has(chat.parentChatId)) {
        waiting.add(chat.parentChatId)
        chat = this.store.getChat(chat.parentChatId)
      }
    }
    return waiting
  }

  /**
   * Work is still going in this chat or under it. A sub-chat that has finished
   * but not yet reported counts: its report is about to start a turn here.
   */
  private isLive(chatId: string, seen = new Set<string>()): boolean {
    if (seen.has(chatId)) return false
    seen.add(chatId)
    const chat = this.store.getChat(chatId)
    if (!chat) return false
    if (!this.isSelfSettled(chat)) return true
    return this.childrenOf(chatId).some((child) => this.holdsParent(child, seen))
  }

  /**
   * A report from this sub-chat is owed or on its way. "On its way" matters:
   * the flag is cleared before the message is queued, and in between the
   * parent would otherwise look finished to a chat above it.
   */
  private isReportDue(child: ChatRecord) {
    return Boolean(child.reportOwed) || this.reporting.has(child.id)
  }

  /** The parent a sub-chat's report would reach. None when it is gone or put away, where `deliverReport` drops a report. */
  private reportableParent(chat: ChatRecord) {
    const parent = chat.parentChatId ? this.store.getChat(chat.parentChatId) : null
    return parent && !parent.archivedAt ? parent : null
  }

  /**
   * Where a chat's work stands, by id, for the main machine's socket on this
   * one: the status its tools report, which counts queues, draining,
   * sub-chats and a resume to come (peer-handler.ts `turnState`).
   */
  turnStatusOf(chatId: string): AgentChatStatus | null {
    const chat = this.store.getChat(chatId)
    return chat ? this.statusOf(chat) : null
  }

  private statusOf(chat: ChatRecord): AgentChatStatus {
    if (this.agent.getActiveStatuses().get(chat.id) === "waiting_for_user") return "needs_input"
    if (this.hasTurnInFlight(chat)) return "running"
    if (this.agent.hasDelegatedWork(chat.id)) return "waiting_on_subagent"
    if (this.hasLiveSubchats(chat.id)) return "waiting_on_subchats"
    if (chat.lastTurnOutcome === "success") return "completed"
    if (chat.lastTurnOutcome === "failed") return "failed"
    if (chat.lastTurnOutcome === "cancelled") return "cancelled"
    return "idle"
  }

  private summarize(chat: ChatRecord): AgentChatSummary {
    return {
      chatId: chat.id,
      title: chat.title,
      link: chatLink(chat.id),
      projectId: chat.projectId,
      status: this.statusOf(chat),
      provider: chat.provider,
      ...(chat.lastModel ? { model: chat.lastModel } : {}),
      planMode: chat.planMode,
      ...(chat.parentChatId ? { parentChatId: chat.parentChatId } : {}),
      ...(chat.adopted ? { adopted: true as const } : {}),
      ...(chat.hidden ? { hidden: true as const } : {}),
      ...(chat.delegator ? { delegator: true as const } : {}),
      ...(chat.remote ? { machine: chat.remote.machine } : {}),
      ...(chat.nextRun ? { nextRun: summarizeNextRun(chat.nextRun) } : {}),
      ...(chat.forkedFromChatId ? { forkedFromChatId: chat.forkedFromChatId } : {}),
      ...(chat.createdByChatId ? { createdByChatId: chat.createdByChatId } : {}),
      ...(chat.lastMessageAt ? { lastMessageAt: iso(chat.lastMessageAt) } : {}),
      turnCount: chat.turnCount ?? 0,
      queuedMessages: this.store.getQueuedMessages(chat.id).length,
      ...(this.isQueuePaused(chat) ? { queuePaused: true as const } : {}),
      ...(chat.archivedAt ? { archived: true as const } : {}),
      ...(chat.pinnedAt ? { pinned: true as const } : {}),
      ...(chat.doneAt ? { done: true as const } : {}),
      ...(chat.unread ? { unread: true as const } : {}),
    }
  }

  private requireChat(chatId: string) {
    const chat = this.store.getChat(chatId)
    if (!chat) throw new Error(`Chat ${chatId} not found. list_chats shows the chats that exist.`)
    return chat
  }

  private tailEntries(chatId: string, count = TAIL_ENTRIES): { entries: TranscriptEntry[]; startIndex: number } {
    const start = Math.max(0, this.store.getTranscriptLength(chatId) - count)
    const transcript = this.store.getClientTranscript(chatId, start)
    return { entries: transcript.messages, startIndex: transcript.startIndex }
  }

  /**
   * How the chat's last turn ended, in words: its final reply whole, or the
   * error. Only the main agent's own text counts, not a subagent's.
   *
   * A chat that is running went straight on into another turn
   * (`reportEndedTurn`), so its reply is the one before the entry that ended
   * the last turn, not whatever the new turn has said so far.
   */
  private outcomeOf(chat: ChatRecord): ChatOutcome {
    const status = this.statusOf(chat)
    const outcome: ChatOutcome = { chatId: chat.id, title: chat.title, link: chatLink(chat.id), status }
    // Its reply is not in yet: the turn is parked on a question.
    if (status === "needs_input") return outcome
    const { entries, startIndex } = this.tailEntries(chat.id)
    let end = entries.length
    if (status === "running") {
      while (end > 0 && entries[end - 1]!.kind !== "result" && entries[end - 1]!.kind !== "interrupted") end -= 1
    }
    const lastEnd = entries[end - 1]
    const endedInError = status === "failed" || (status === "running" && lastEnd?.kind === "result" && Boolean(lastEnd.isError))
    const take = (index: number, raw: string) => {
      // Offsets count from the entry's own text, untrimmed, which is what read_chat reads.
      const lead = raw.length - raw.trimStart().length
      const text = raw.trim()
      if (text.length <= REPORT_TEXT_LIMIT) {
        outcome.finalMessage = text
        return
      }
      outcome.finalMessage = `${text.slice(0, REPORT_TEXT_LIMIT)}…`
      outcome.cut = { index: startIndex + index, textOffset: lead + REPORT_TEXT_LIMIT, totalChars: text.length }
    }
    for (let index = end - 1; index >= 0; index -= 1) {
      const entry = entries[index]!
      if (entry.kind === "user_prompt") break
      if (entry.kind === "result" && entry.isError && entry.result && endedInError) {
        take(index, entry.result)
        break
      }
      if (entry.kind === "assistant_text" && !entry.hidden && !entry.parentToolUseId && entry.text.trim()) {
        take(index, entry.text)
        break
      }
    }
    return outcome
  }

  // ── Rules ──────────────────────────────────────────────────────────────

  /** The chat that created this one, followed up to a chat the user started. */
  private creationChain(chatId: string): ChatRecord[] {
    const chain: ChatRecord[] = []
    const seen = new Set<string>()
    let current = this.store.getChat(chatId)
    while (current && !seen.has(current.id)) {
      seen.add(current.id)
      chain.push(current)
      current = current.createdByChatId ? this.store.getChat(current.createdByChatId) : null
    }
    return chain
  }

  /**
   * Refuses a new chat that would nest too deep. Depth is counted along
   * `createdByChatId` up to the chat the user started, so a sub-chat cannot
   * get round it by starting chats of its own.
   */
  private checkDepth(actorChatId: string) {
    if (this.creationChain(actorChatId).length > MAX_CHAT_DEPTH) {
      throw new Error(`Chats started by agents can nest ${MAX_CHAT_DEPTH} deep, and this chat is already at that depth. Do the work here instead.`)
    }
  }

  private isParentOf(chatId: string, ancestorId: string) {
    const seen = new Set<string>()
    let current = this.store.getChat(chatId)
    while (current?.parentChatId && !seen.has(current.id)) {
      if (current.parentChatId === ancestorId) return true
      seen.add(current.id)
      current = this.store.getChat(current.parentChatId)
    }
    return false
  }

  /**
   * The provider, model and mode a message runs with. Unset fields fall back
   * to `defaults`, which is the receiving chat's own last turn, or the
   * sender's for a new chat.
   *
   * A chat in plan mode is read-only, and that is a ceiling: it cannot start
   * or message a chat that would do the editing for it.
   */
  private resolveRun(
    actorChatId: string,
    requested: RunOptions,
    defaults: RunDefaults,
  ) {
    const provider = requested.provider ?? defaults.provider ?? "claude"
    if (!SERVER_PROVIDERS.some((entry) => entry.id === provider)) {
      throw new Error(`Unknown provider "${provider}". get_context lists the providers.`)
    }
    const catalog = getServerProviderCatalog(provider)
    const sameProvider = provider === defaults.provider
    const planning = this.agent.isPlanning(actorChatId)
    if (planning && !catalog.supportsPlanMode) {
      throw new Error(`This chat is in plan mode, and ${catalog.label} has no read-only mode to match it. Pick a provider with plan mode.`)
    }
    if (planning && requested.planMode === false) {
      throw new Error("This chat is in plan mode, so a chat it starts or messages must be in plan mode too.")
    }
    // A model belongs to its provider, so a default is not carried across a
    // switch. Nor is an effort across a change of model: it was for that one.
    const model = requested.model ?? (sameProvider ? defaults.model : undefined)
    const effort = requested.effort ?? (sameProvider && requested.model === undefined ? defaults.effort : undefined)
    if (requested.model !== undefined) checkModel(provider, requested.model)
    if (requested.effort !== undefined) checkEffort(provider, model, requested.effort)
    return {
      provider,
      model,
      effort,
      planMode: catalog.supportsPlanMode && (planning || (requested.planMode ?? defaults.planMode)),
      autoPlan: sameProvider && catalog.supportsAutoPlanMode ? defaults.autoPlan : false,
    }
  }

  /**
   * What a chat runs with when a message to it names nothing: what an agent
   * staged for it with `update_chat`, or else what its last turn ran with.
   */
  private ownRun(chat: ChatRecord): RunDefaults {
    return chat.nextRun ?? {
      provider: chat.provider,
      model: chat.lastModel,
      planMode: chat.planMode,
      autoPlan: chat.autoPlan,
    }
  }

  // ── Reads ──────────────────────────────────────────────────────────────

  /**
   * The part of `get_context` that is about this machine and no chat: what
   * another machine is told when it asks what it can start here
   * (`peer-handler.ts`).
   */
  peerContext() {
    return {
      now: iso(this.now()),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      projects: this.store.listProjects().map((entry) => ({
        projectId: entry.id,
        title: entry.sidebarTitle ?? entry.title,
        path: entry.localPath,
      })),
      providers: SERVER_PROVIDERS.map((entry) => ({
        provider: entry.id,
        label: entry.label,
        defaultModel: entry.defaultModel,
        models: entry.models.map((model) => model.id),
        efforts: entry.efforts.map((effort) => effort.id),
        supportsPlanMode: entry.supportsPlanMode,
      })),
      limits: { maxDepth: MAX_CHAT_DEPTH },
    }
  }

  async getContext(actorChatId: string) {
    const chat = this.requireChat(actorChatId)
    const project = this.store.getProject(chat.projectId)
    const { now, timeZone, ...machineContext } = this.peerContext()
    // Offered only on the account's main machine: no other may delegate, and
    // an agent shown machines it cannot use would try them.
    const fleet = await this.peer?.fleet()
    return {
      now,
      timeZone,
      chat: { ...this.summarize(chat), projectPath: project?.localPath },
      ...machineContext,
      ...(fleet?.isMain ? {
        machines: fleet.targets.map((entry) => ({
          name: entry.subdomain,
          title: entry.name,
          online: entry.online,
          kind: entry.kind ?? "local",
        })),
      } : {}),
    }
  }

  /**
   * `get_context` with `machine`: that machine's own answer. Its projects
   * and models are what a chat started there is given, and they are not this
   * machine's.
   */
  async getMachineContext(name: string) {
    const machine = await this.requireTarget(name)
    return { machine, ...(await this.peer!.callPeer(machine, "get_context", {}) as Record<string, unknown>) }
  }

  /**
   * The machine as kanna.sh names it, when this machine may hand it work.
   * Being main is the whole rule, and so the whole guard against work passed
   * on from machine to machine: a worker is never main.
   */
  private async requireTarget(name: string) {
    return (await this.requireTargetEntry(name)).subdomain
  }

  private async requireTargetEntry(name: string) {
    const fleet = await this.peer?.fleet()
    // Not knowing is not the same as not being main, and the agent should
    // try again rather than tell the user to change main.
    if (fleet?.unavailable) throw new Error(FLEET_UNAVAILABLE_ERROR)
    if (!fleet?.isMain) throw new Error(NOT_MAIN_ERROR)
    const machine = name.trim().toLowerCase()
    const entry = fleet.targets.find((target) => target.subdomain === machine)
    if (!entry) {
      throw new Error(`"${name}" is not a machine this one can delegate to. get_context lists the machines.`)
    }
    return entry
  }

  /**
   * A target that serves reads of any of its chats (peerApi 2). An older one
   * serves only the chats this machine started there, and has no
   * `list_chats`, so it is told apart before the call rather than by a 404
   * that could as well mean the chat is gone.
   */
  private async requireReadableTarget(name: string) {
    const entry = await this.requireTargetEntry(name)
    if ((entry.peerApi ?? 0) < 2) {
      throw new Error(`${entry.subdomain} runs a Kanna from before its chats could be listed or read from another machine. Update Kanna on ${entry.subdomain}.`)
    }
    return entry.subdomain
  }

  /** `list_chats` with `machine`: that machine's chats, all of them, as it lists them. */
  async listMachineChats(name: string, input: Omit<Parameters<ChatOrchestrator["listChats"]>[0], "machine">) {
    const machine = await this.requireReadableTarget(name)
    try {
      const answer = await this.peer!.callPeer(machine, "list_chats", input) as { chats?: Array<{ chatId?: unknown }> }
      // `link` opens the chat here, read-only, relayed from that machine
      // (peer-relay.ts): the one to give the user, since the chat id alone
      // means nothing on this machine.
      const chats = Array.isArray(answer.chats)
        ? answer.chats.map((chat) => typeof chat?.chatId === "string" ? { ...chat, link: `/chat/${peerViewChatId(machine, chat.chatId)}` } : chat)
        : answer.chats
      return { machine, ...answer, chats }
    } catch (error) {
      // Reported as new enough and serving no such tool: a heartbeat from
      // before a downgrade. The same words as the check above.
      if (error instanceof PeerCallError && error.status === 404) {
        throw new Error(`${machine} runs a Kanna from before its chats could be listed from another machine. Update Kanna on ${machine}.`)
      }
      throw error
    }
  }

  /** `read_chat` with `machine`: any chat on that machine, read there. */
  async readMachineChat(name: string, input: Parameters<ChatOrchestrator["readChat"]>[0]) {
    const machine = await this.requireReadableTarget(name)
    return { ...(await this.callRead(machine, input)), link: `/chat/${peerViewChatId(machine, input.chatId)}` }
  }

  private async callRead(machine: string, input: Parameters<ChatOrchestrator["readChat"]>[0]) {
    try {
      return { machine, ...(await this.peer!.callPeer(machine, "read_chat", input) as Record<string, unknown>) }
    } catch (error) {
      if (error instanceof PeerCallError && error.status === 404) {
        throw new Error(`${machine} has no chat ${input.chatId}.`)
      }
      throw error
    }
  }

  /**
   * `read_chat` as an agent calls it. A chat whose work runs on another
   * machine holds only its replies here (`peer-turn.ts`), so its transcript
   * is read there, tool calls and all. While that machine cannot be reached,
   * what this machine kept is the answer, and says so.
   */
  async readChatForAgent(input: Parameters<ChatOrchestrator["readChat"]>[0]) {
    const chat = this.requireChat(input.chatId)
    const remoteChatId = chat.remote ? parsePeerSessionToken(chat.sessionToken)?.chatId : undefined
    if (!chat.remote || !remoteChatId) return this.readChat(input)
    try {
      // The creator scope lets any worker answer this one: this machine started the chat.
      const machine = await this.requireTarget(chat.remote.machine)
      return { ...(await this.callRead(machine, { ...input, chatId: remoteChatId })), remoteChatId }
    } catch (error) {
      if (error instanceof PeerCallError && error.final) throw error
      return {
        ...this.readChat(input),
        remoteUnavailable: `${chat.remote.machine} could not be read (${error instanceof Error ? error.message : String(error)}), so this is what this machine kept of the chat: its replies, not its tool calls.`,
      }
    }
  }

  /** `list_secrets` with `machine`: the names of that machine's secrets, by project. It sends no value. */
  async listMachineSecrets(name: string) {
    const machine = await this.requireTarget(name)
    try {
      return await this.peer!.callPeer(machine, "list_secrets", {})
    } catch (error) {
      // A machine with no such tool answers 404, like any path it does not serve.
      if (error instanceof PeerCallError && error.status === 404) {
        throw new Error(`${machine} runs a Kanna from before its secrets could be listed from another machine. Update Kanna on ${machine}.`)
      }
      throw error
    }
  }

  /**
   * Copies a secret from a chat this one handed work to into this chat's
   * project. The other half of `secret-chain.ts`: a delegate reads its
   * delegator's secrets as it works, and a delegator takes one its delegate
   * made, on purpose and by name. The agent sees neither value.
   *
   * The chat can be anywhere under this one, on this machine or another.
   * From another machine the value comes sealed to a key made here
   * (`peer-secrets.ts`), and needs no turn running there: this machine can
   * call that one whenever it likes.
   *
   * It never replaces. What a delegate hands back is less trusted than what
   * this project already runs on, and a chat on another machine must not be
   * able to swap a secret this one relies on by naming it the same.
   */
  async importSecret(actorChatId: string, input: { chatId: string; key: string; as?: string }) {
    if (!this.secrets) throw new Error("Secrets aren't available in this session.")
    const actor = this.requireChat(actorChatId)
    const target = this.requireChat(input.chatId)
    if (!this.isParentOf(target.id, actorChatId)) {
      throw new Error(`Chat ${target.id} is not under this chat. A secret can be imported only from a chat this one handed work to, or one below it.`)
    }
    const project = this.store.getProject(actor.projectId)
    if (!project) throw new Error("This chat's project is gone.")
    const secrets = this.secrets()
    const name = input.as ?? input.key
    if ((await secrets.list(project.id)).some((secret) => secret.key === name)) {
      throw new Error(`${name} is already saved for this project, and import_secret replaces nothing. Pass as with another name.`)
    }
    let value: string
    if (target.remote) {
      value = await this.readRemoteSecret(target, input.key)
    } else {
      if (!(await secrets.list(target.projectId)).some((secret) => secret.key === input.key)) {
        throw new Error(`No secret named ${input.key} is saved for chat ${target.id}'s project. list_secrets in that chat names what is.`)
      }
      value = (await secrets.read(target.projectId, [input.key]))[input.key]!
    }
    await secrets.set({ id: project.id, localPath: project.localPath }, name, value, { chatId: actorChatId })
    return {
      imported: name,
      key: input.key,
      fromChatId: target.id,
      ...(target.remote ? { machine: target.remote.machine } : {}),
    }
  }

  private async readRemoteSecret(target: ChatRecord, key: string) {
    const machine = await this.requireTarget(target.remote!.machine)
    const remoteChatId = parsePeerSessionToken(target.sessionToken)?.chatId
    if (!remoteChatId) throw new Error(`Chat ${target.id} has not started on ${machine} yet, so it has saved nothing there.`)
    // One key for this one answer: what comes back for another chat or
    // another name does not open with it.
    const owner = `${machine}\n${remoteChatId}\n${key}`
    let sealed: unknown
    try {
      sealed = await this.peer!.callPeer(machine, "get_secret", { chatId: remoteChatId, key, sealTo: this.secretsInbox.issue(owner).key })
    } catch (error) {
      // The chat is gone there, or the machine has no such tool: both are a 404.
      if (error instanceof PeerCallError && error.status === 404) {
        throw new Error(`${machine} has no such chat any more, or runs a Kanna from before a secret could be imported from it.`)
      }
      throw error
    }
    return this.secretsInbox.open(sealed, { from: machine, to: this.peer!.self() ?? "", chatId: remoteChatId, keys: [key] }, owner)[key]!
  }

  listChats(input: {
    projectId?: string
    query?: string
    status?: AgentChatStatus
    parentChatId?: string
    includeArchived?: boolean
    limit?: number
    offset?: number
  }) {
    const query = input.query?.trim().toLowerCase()
    const matches: AgentChatSummary[] = []
    const chats = [...this.store.state.chatsById.values()]
      .filter((chat) => !chat.deletedAt)
      .sort((a, b) => (b.lastMessageAt ?? b.createdAt) - (a.lastMessageAt ?? a.createdAt))
    for (const chat of chats) {
      if (chat.archivedAt && !input.includeArchived) continue
      if (input.projectId && chat.projectId !== input.projectId) continue
      if (input.parentChatId && chat.parentChatId !== input.parentChatId) continue
      if (query) {
        // Titles and the last message each way. The transcripts are not
        // searched: that is a file read per chat.
        const haystack = `${chat.title}\n${chat.lastUserMessagePreview ?? ""}\n${chat.lastAgentMessagePreview ?? ""}`.toLowerCase()
        if (!haystack.includes(query)) continue
      }
      const summary = this.summarize(chat)
      if (input.status && summary.status !== input.status) continue
      matches.push(summary)
    }
    const offset = input.offset ?? 0
    const limit = input.limit ?? 30
    return {
      total: matches.length,
      chats: matches.slice(offset, offset + limit),
      ...(offset + limit < matches.length ? { nextOffset: offset + limit } : {}),
    }
  }

  /**
   * A chat's transcript, for an agent to read on its own: whole entries,
   * filtered by kind and position, up to `READ_TOTAL_TEXT_LIMIT` characters a
   * call. `after` reads forward from an index, `before` back from one, and
   * neither reads back from the end. `lastTurns` keeps to the latest turns.
   *
   * Nothing is cut silently. An entry that does not fit in what is left of
   * the budget ends the page, unless it is the first, which is cut, marked,
   * and finished by `next` (`textOffset` resumes inside it). Tool bodies come
   * from the payload sidecar, only for the tool entries on the page.
   */
  readChat(input: {
    chatId: string
    after?: number
    before?: number
    textOffset?: number
    lastTurns?: number
    kinds?: ReadChatKind[]
    limit?: number
  }) {
    const chat = this.requireChat(input.chatId)
    const limit = input.limit ?? 40
    const kinds = new Set<ReadChatKind>(input.kinds?.length ? input.kinds : DEFAULT_READ_KINDS)
    const total = this.store.getTranscriptLength(chat.id)
    const forward = input.after !== undefined
    const lower = forward ? Math.max(0, input.after! + 1) : 0
    const upper = Math.min(total, input.before ?? total)
    const matches = (row: ReadableRow) => (
      kinds.has(row.kind) || (row.kind === "assistant_text" && row.final && kinds.has("reply"))
    )

    // Reading back, or counting turns from the end, the end is read first. The
    // whole transcript is read only when that is too short to fill the page
    // (one more than it, to know whether there is an earlier one) or to reach
    // back to the turns asked for.
    const tail = Math.max(0, (forward ? total : upper) - READ_TAIL_WINDOW)
    let rows = this.readableRows(chat, !forward ? tail : input.lastTurns ? Math.min(lower, tail) : lower)
    const select = () => {
      let from = lower
      let turnsFound = true
      if (input.lastTurns) {
        // A turn starts at a prompt: the user's, an agent's, or a report.
        const prompts = rows.rows.filter((row) => row.kind === "user_prompt" || row.kind === "report")
        const turnStart = prompts[prompts.length - input.lastTurns]
        if (turnStart) from = Math.max(from, turnStart.index)
        else turnsFound = false
      }
      const candidates = rows.rows.filter((row) => row.index >= from && row.index < upper && matches(row))
      const complete = rows.startIndex === 0
        || (turnsFound && (rows.startIndex <= from || (!forward && candidates.length > limit)))
      return { candidates, complete }
    }
    let selected = select()
    if (!selected.complete) {
      rows = this.readableRows(chat, 0)
      selected = select()
    }
    const { candidates } = selected
    const page = forward ? candidates.slice(0, limit) : candidates.slice(-limit)

    // Tool bodies live in the sidecar, read one row at a time as the budget
    // reaches it: a page can stop at its first entry, and reading every
    // body up front fetched up to `limit` of them for nothing.
    const textOf = (row: ReadableRow) => {
      if (row.kind !== "tool_call" && row.kind !== "tool_result") return readableText(row.entry)
      return readableText(this.store.getEntriesById(chat.id, [row.entry._id])[0] ?? row.entry)
    }

    let budget = READ_TOTAL_TEXT_LIMIT
    const entries: ReadChatEntry[] = []
    let cut: { index: number; textOffset: number } | null = null
    const ordered = forward ? page : [...page].reverse()
    for (const [position, row] of ordered.entries()) {
      const full = textOf(row)
      const start = forward && position === 0 && input.textOffset ? Math.min(input.textOffset, full.length) : 0
      const rest = full.length - start
      const fits = rest <= budget
      // Only the first entry may be cut. Any other that does not fit starts the next page.
      if (!fits && entries.length > 0) break
      const shown = fits ? rest : budget
      const entry = toReadChatEntry(row, full.slice(start, start + shown))
      if (start > 0 || !fits) Object.assign(entry, { truncated: true as const, textOffset: start, totalChars: full.length })
      if (forward) entries.push(entry)
      else entries.unshift(entry)
      budget -= shown
      if (!fits) {
        cut = { index: row.index, textOffset: start + shown }
        break
      }
    }

    // How to go on: the arguments for the page after this one and the one before.
    const filters: ReadChatPosition = {
      ...(input.kinds?.length ? { kinds: input.kinds } : {}),
      ...(input.lastTurns ? { lastTurns: input.lastTurns } : {}),
    }
    const first = entries[0]
    const last = entries[entries.length - 1]
    let next: ReadChatPosition | undefined
    if (cut) next = { after: cut.index - 1, textOffset: cut.textOffset, ...filters }
    else if (last && candidates.some((row) => row.index > last.index)) next = { after: last.index, ...filters }
    const earlier: ReadChatPosition | undefined = first && candidates.some((row) => row.index < first.index)
      ? { before: first.index, ...filters }
      : undefined
    // Read forward to the end with nothing left over: every entry up to here
    // was looked at, matched or not. A caller that keeps a cursor moves it
    // here, so a long run of tool rows it does not ask for is not walked
    // again on its next read. Not for "reply": whether text at the end is a
    // reply depends on what comes after it.
    const scanned = upper - 1
    const scannedThrough = forward && !next && !kinds.has("reply") && scanned > (last?.index ?? input.after!)
      ? scanned
      : undefined

    return {
      chat: this.summarize(chat),
      subchats: this.childrenOf(chat.id).map((child) => this.summarize(child)),
      queue: this.store.getQueuedMessages(chat.id).map((message) => {
        const preview = clip(message.content, 500)
        return {
          queuedMessageId: message.id,
          text: preview.text,
          ...(preview.truncated ? { truncated: true as const } : {}),
          ...(message.source ? { from: message.source } : {}),
        }
      }),
      entries,
      transcriptEntries: total,
      ...(next ? { next } : {}),
      ...(earlier ? { earlier } : {}),
      ...(scannedThrough !== undefined ? { scannedThrough } : {}),
    }
  }

  /**
   * The transcript from `fromIndex` to its end, as rows `read_chat` can
   * return. Always to the end, because whether an `assistant_text` is its
   * turn's reply depends on what follows it.
   */
  private readableRows(chat: ChatRecord, fromIndex: number) {
    const transcript = this.store.getClientTranscript(chat.id, fromIndex)
    const rows: ReadableRow[] = []
    // Walked from the end: text is final when its turn ended before more text
    // came. At the very end that is only so when no turn is running.
    let closed = !this.hasTurnInFlight(chat)
    for (let offset = transcript.messages.length - 1; offset >= 0; offset -= 1) {
      const entry = transcript.messages[offset]!
      const index = transcript.startIndex + offset
      if (entry.hidden) continue
      let kind: ReadChatEntry["kind"] | null = null
      let final = false
      if (entry.kind === "user_prompt") {
        kind = entry.source?.kind === "report" ? "report" : "user_prompt"
        closed = true
      } else if (entry.kind === "result" || entry.kind === "interrupted") {
        // A successful result says nothing the reply did not.
        if (entry.kind === "interrupted" || entry.isError) kind = entry.kind
        closed = true
      } else if (entry.kind === "assistant_text") {
        if (entry.parentToolUseId || !entry.text.trim()) continue
        kind = "assistant_text"
        final = closed
        closed = false
      } else if (entry.kind === "tool_call" || entry.kind === "tool_result") {
        kind = entry.kind
      }
      if (kind) rows.push({ index, kind, entry, final })
    }
    return { rows: rows.reverse(), startIndex: transcript.startIndex }
  }

  // ── Writes ─────────────────────────────────────────────────────────────

  async createChat(actorChatId: string, input: RunOptions & {
    message: string
    /** The work it does. Required by the tool; the user's own creations may have none. */
    title?: string
    projectId?: string
    subchat?: boolean
    /** Overrides where it is shown. By default a sub-chat is hidden and any other chat listed. */
    showInSidebar?: boolean
    /**
     * Makes it a delegator, or not. By default a sub-chat is a worker and any
     * other chat follows Delegator mode, as the user's own do (`ChatCommands.create`).
     */
    delegator?: boolean
    /** Runs it on another machine of the account, in `projectId` there. See `createRemoteChat`. */
    machine?: string
    /**
     * The id to give it. No tool takes one: the peer handler names the chat
     * a repeated call must not make twice (`peer-handler.ts`).
     */
    chatId?: string
  }) {
    const caller = this.requireChat(actorChatId)
    if (input.machine !== undefined) return this.createRemoteChat(caller, { ...input, machine: input.machine })
    // A delegator's chats are always under it. See the note at the top.
    const subchat = this.isDelegating(caller) ? true : input.subchat ?? true
    const hidden = input.showInSidebar === undefined ? subchat : !input.showInSidebar
    if (hidden && !subchat) throw new Error(UNLISTED_ORPHAN_ERROR)
    const projectId = input.projectId ?? caller.projectId
    if (!this.store.getProject(projectId)) {
      throw new Error(`Project ${projectId} not found. get_context lists the projects.`)
    }
    this.checkDepth(actorChatId)
    const run = this.resolveRun(actorChatId, input, {
      provider: caller.provider,
      model: caller.lastModel,
      planMode: false,
      autoPlan: false,
    })
    if (input.delegator) this.checkCanDelegate(run.provider)

    const created = await this.commands.create(projectId, {
      createdByChatId: actorChatId,
      ...(subchat ? { parentChatId: actorChatId } : {}),
    }, {
      hidden,
      ...(input.delegator !== undefined ? { delegator: input.delegator } : {}),
      ...(input.chatId !== undefined ? { chatId: input.chatId } : {}),
    })
    const chat = this.requireChat(created.result.chatId)
    if (input.title?.trim()) await this.commands.rename(chat.id, input.title)
    await this.send(actorChatId, chat, input.message, run, { report: subchat })
    this.push(created.changed!)
    return this.summarize(this.requireChat(chat.id))
  }

  /**
   * A chat whose work runs on another machine. Here it is an ordinary hidden
   * sub-chat, so its report, its place in the task log and the parent's wait
   * all work as for any other. What differs is its turn (`peer-turn.ts`),
   * which the coordinator picks by `ChatRecord.remote`.
   *
   * The provider, model and effort are the worker's to check: its catalog is
   * not this machine's, so they are passed on as given. The plan-mode
   * ceiling is this machine's rule, and is applied here.
   */
  private async createRemoteChat(caller: ChatRecord, input: RunOptions & {
    message: string
    title?: string
    projectId?: string
    subchat?: boolean
    showInSidebar?: boolean
    delegator?: boolean
    machine: string
  }) {
    const machine = await this.requireTarget(input.machine)
    if (!input.projectId) {
      throw new Error(`create_chat with machine needs projectId: a project on ${machine}. get_context with machine lists them.`)
    }
    // Its result has nowhere to go but back here, and stopping it from here
    // is the only handle this machine has on it.
    if (input.subchat === false) throw new Error("A chat on another machine is always a sub-chat of this one. Leave subchat unset.")
    this.checkDepth(caller.id)
    const planMode = this.remotePlanMode(caller.id, input.planMode)
    const remote: ChatRemote = {
      machine,
      projectId: input.projectId,
      delegator: Boolean(input.delegator),
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(planMode !== undefined ? { planMode } : {}),
    }
    const created = await this.commands.create(caller.projectId, {
      createdByChatId: caller.id,
      parentChatId: caller.id,
      // Never a delegator here: there is no agent on this machine to delegate.
    }, { hidden: input.showInSidebar !== true, delegator: false, remote })
    const chat = this.requireChat(created.result.chatId)
    if (input.title?.trim()) await this.commands.rename(chat.id, input.title)
    await this.send(caller.id, chat, input.message, this.localRunFor(chat, remote, caller), { report: true })
    this.push(created.changed!)
    return this.summarize(this.requireChat(chat.id))
  }

  /** The plan-mode ceiling of `resolveRun`, for a chat on another machine. Undefined leaves the worker's chat as it is. */
  private remotePlanMode(actorChatId: string, requested: boolean | undefined) {
    if (!this.agent.isPlanning(actorChatId)) return requested
    if (requested === false) {
      throw new Error("This chat is in plan mode, so a chat it starts or messages must be in plan mode too.")
    }
    return true
  }

  /**
   * What a remote chat's turn is started with on this machine. None of it
   * picks what runs: the peer turn sends `remote` and ignores these. The
   * provider is only the label the chat record carries here, so it is one
   * this machine knows.
   */
  private localRunFor(chat: ChatRecord, remote: ChatRemote, caller?: ChatRecord): ReturnType<ChatOrchestrator["resolveRun"]> {
    const named = SERVER_PROVIDERS.find((entry) => entry.id === remote.provider)?.id
    return {
      provider: named ?? chat.provider ?? caller?.provider ?? "claude",
      model: undefined,
      effort: undefined,
      planMode: remote.planMode ?? chat.planMode,
      autoPlan: false,
    }
  }

  /**
   * Run settings a message or `update_chat` names for a chat on another
   * machine. They are kept on the chat (`ChatRecord.remote`), where its next
   * turn reads them, and are not checked against this machine's catalog: a
   * model only the worker has is the worker's to accept. Returns the settings
   * to put back if what follows fails, or null when nothing changed.
   */
  private async stageRemoteRun(actorChatId: string, chat: ChatRecord, requested: RunOptions) {
    const previous = chat.remote!
    const planMode = this.remotePlanMode(actorChatId, requested.planMode)
    const next: ChatRemote = { ...previous }
    // As in `resolveRun`: a model belongs to its provider and an effort to its model.
    if (requested.provider !== undefined && requested.provider !== previous.provider) {
      next.provider = requested.provider
      delete next.model
      delete next.effort
    }
    if (requested.model !== undefined && requested.model !== previous.model) {
      next.model = requested.model
      delete next.effort
    }
    if (requested.effort !== undefined) next.effort = requested.effort
    if (planMode !== undefined) next.planMode = planMode
    if (JSON.stringify(next) === JSON.stringify(previous)) return null
    await this.store.setChatRemote(chat.id, next)
    return previous
  }

  async forkChat(actorChatId: string, input: RunOptions & {
    chatId?: string
    message?: string
    /** The new work's. A fork is how a chat's context is reused for new work, so the tool requires one. */
    title?: string
    subchat?: boolean
    /** As for `createChat`. */
    showInSidebar?: boolean
    /** Makes the fork a delegator, or not. By default it keeps the source's role. */
    delegator?: boolean
    /** Forks `chatId` on another machine of the account, whoever started it there. */
    machine?: string
    /** The id to give the fork. No tool takes one, as with `createChat`'s `chatId`. */
    newChatId?: string
  }) {
    const caller = this.requireChat(actorChatId)
    if (input.machine !== undefined) {
      if (!input.chatId) throw new Error("fork_chat with machine needs chatId: a chat on that machine. list_chats with machine lists them.")
      return this.forkRemoteChat(caller, { machine: input.machine, chatId: input.chatId }, input)
    }
    const source = this.requireChat(input.chatId ?? actorChatId)
    if (source.remote) return this.forkRemoteChat(caller, source, input)
    // A fork handed work is delegation, so it reports back unless told not to.
    // A delegator's fork is under it either way.
    const subchat = this.isDelegating(caller) ? true : input.subchat ?? Boolean(input.message)
    const hidden = input.showInSidebar === undefined ? subchat : !input.showInSidebar
    if (hidden && !subchat) throw new Error(UNLISTED_ORPHAN_ERROR)
    if (input.delegator) this.checkCanDelegate(input.provider ?? source.provider)
    this.checkDepth(actorChatId)
    const forked = await this.commands.fork(source.id, {
      createdByChatId: actorChatId,
      ...(subchat ? { parentChatId: actorChatId } : {}),
    }, { hidden, ...(input.newChatId !== undefined ? { chatId: input.newChatId } : {}) })
    const chat = this.requireChat(forked.result.chatId)
    if (input.delegator !== undefined && Boolean(chat.delegator) !== input.delegator) {
      await this.commands.setDelegator(chat.id, input.delegator)
    }
    if (input.title?.trim()) await this.commands.rename(chat.id, input.title.trim())
    if (input.message) {
      const run = this.resolveRun(actorChatId, input, {
        provider: chat.provider,
        model: source.lastModel,
        planMode: chat.planMode,
        autoPlan: chat.autoPlan,
      })
      await this.send(actorChatId, chat, input.message, run, { report: subchat })
    } else {
      // The copy has run nothing, so it has no last model of its own, and the
      // message that starts it later would get the provider's default.
      const run = this.ownRun(source)
      await this.store.setChatNextRun(chat.id, { ...run, provider: run.provider ?? chat.provider!, setAt: Date.now() })
    }
    this.push({ ...forked.changed, chatIds: [chat.id] })
    return this.summarize(this.requireChat(chat.id))
  }

  /**
   * An agent's fork of a chat that runs on another machine: a stand-in of
   * this machine's, or any chat there by its id. The rules are
   * `createRemoteChat`'s, and are checked before anything is copied.
   */
  private async forkRemoteChat(caller: ChatRecord, source: ChatRecord | { machine: string; chatId: string }, input: Parameters<ChatOrchestrator["forkChat"]>[1]) {
    if (input.subchat === false) throw new Error("A chat on another machine is always a sub-chat of this one. Leave subchat unset.")
    this.checkDepth(caller.id)
    this.remotePlanMode(caller.id, input.planMode)
    const chat = await this.forkOnMachine(source, {
      // A stand-in's fork is listed under the project its source is, as a local fork is.
      projectId: "id" in source ? source.projectId : caller.projectId,
      lineage: { createdByChatId: caller.id, parentChatId: caller.id },
      hidden: input.showInSidebar !== true,
      title: input.title?.trim(),
      delegator: input.delegator,
    })
    await this.stageRemoteRun(caller.id, chat, input)
    // The copy exists there already, so this is a follow-up like any other.
    if (input.message) {
      await this.send(caller.id, chat, input.message, this.localRunFor(chat, this.requireChat(chat.id).remote!), { report: true })
    }
    this.push({ sidebar: true, localProjects: true, chatIds: [chat.id] })
    return this.summarize(this.requireChat(chat.id))
  }

  /**
   * The user's fork of a stand-in (`AgentCoordinator.forkChat`): like their
   * fork of a local chat, a chat of their own in the sidebar, under no parent.
   */
  async forkStandIn(source: ChatRecord, lineage?: { parentChatId?: string; createdByChatId?: string }, options?: { hidden?: boolean }) {
    const chat = await this.forkOnMachine(source, { projectId: source.projectId, lineage, hidden: options?.hidden })
    return { chatId: chat.id }
  }

  /**
   * Copies a chat on the machine it runs on, then makes the stand-in for the
   * copy. In that order, so a refusal there leaves nothing here.
   */
  private async forkOnMachine(source: ChatRecord | { machine: string; chatId: string }, options: {
    projectId: string
    lineage?: { parentChatId?: string; createdByChatId?: string }
    hidden?: boolean
    title?: string
    delegator?: boolean
  }) {
    const standIn = "id" in source ? source : null
    const sourceId = "id" in source ? parsePeerSessionToken(source.sessionToken)?.chatId : source.chatId
    const machine = await this.requireTarget("id" in source ? source.remote!.machine : source.machine)
    if (!sourceId) throw new Error(`Chat ${standIn!.id} has not started on ${machine} yet, so there is nothing to fork.`)
    const forked = await this.callFork(machine, {
      chatId: sourceId,
      title: options.title || getForkedChatTitle(standIn?.title ?? ""),
      ...(options.delegator !== undefined ? { delegator: options.delegator } : {}),
    })
    const created = await this.commands.create(options.projectId, options.lineage, {
      hidden: options.hidden,
      // As in `createRemoteChat`: no agent on this machine to delegate.
      delegator: false,
      // The run settings asked for the source carry over. With none, the copy
      // keeps what its source ran with there.
      remote: { ...standIn?.remote, machine, projectId: forked.projectId, delegator: Boolean(forked.delegator) },
    })
    const { chatId } = created.result
    try {
      // At the end of the copied history: the first turn mirrors only what is
      // said after it. Silent, since the copy has answered nothing yet.
      await this.store.setSessionToken(chatId, formatPeerSessionToken({ chatId: forked.chatId, cursor: forked.copiedEntries - 1, silent: true }))
      const provider = SERVER_PROVIDERS.find((entry) => entry.id === forked.provider)?.id ?? standIn?.provider ?? "claude"
      await this.store.setChatProvider(chatId, provider)
      await this.store.renameChat(chatId, forked.title)
      await this.store.appendMessage(chatId, timestamped({ kind: "assistant_text", text: `Running on ${machine}: ${forked.appUrl}` }))
      // As a local fork does: without it the sidebar takes the chat for an empty draft.
      await this.store.recordLastMessageAt(chatId, Date.parse(forked.lastMessageAt ?? "") || this.now())
    } catch (error) {
      // Half made, it would start a new chat there on its first message.
      await this.store.deleteChat(chatId).catch(() => {})
      throw error
    }
    return this.requireChat(chatId)
  }

  /** `fork_chat` on another machine, tried again when no answer came. One key for every try, so they make one copy. */
  private async callFork(machine: string, input: { chatId: string; title: string; delegator?: boolean }) {
    const call = { ...input, [PEER_CALL_KEY_FIELD]: crypto.randomUUID() }
    for (let attempt = 1; ; attempt += 1) {
      try {
        const answer = await this.peer!.callPeer(machine, "fork_chat", call) as Partial<AgentChatSummary> & { appUrl?: string; copiedEntries?: number }
        const { chatId, projectId, copiedEntries, title = input.title } = answer
        if (typeof chatId !== "string" || typeof projectId !== "string" || !Number.isInteger(copiedEntries)) {
          throw new Error(`${machine} did not say which chat it made.`)
        }
        return { ...answer, chatId, projectId, title, copiedEntries: copiedEntries! }
      } catch (error) {
        // The tool refuses with a 400, so a 404 is a machine without it.
        if (error instanceof PeerCallError && error.status === 404) {
          throw new Error(`${machine} runs a Kanna from before its chats could be forked from another machine. Update Kanna on ${machine} to fork chats there.`)
        }
        if (!(error instanceof PeerCallError) || error.final || attempt === REMOTE_FORK_TRIES) throw error
        await Bun.sleep(REMOTE_FORK_RETRY_MS * attempt)
      }
    }
  }

  async sendMessage(actorChatId: string, input: RunOptions & {
    chatId: string
    message: string
    /**
     * What the chat works on: its title unchanged for a follow-up on its own
     * work, a new one when it is reused for new work. The tool requires it,
     * so keeping it is a choice; none keeps it too. Applied to this chat's
     * own sub-chats only; see below.
     */
    title?: string
    delivery?: "queue" | "steer"
    adopt?: boolean
    /**
     * Lists the chat in the sidebar, or takes it out. Only for a sub-chat of
     * this one: one it started, or adopts with this message. Applied once the
     * message is sent.
     */
    showInSidebar?: boolean
  }) {
    if (input.chatId === actorChatId) {
      throw new Error("A chat cannot message itself. Use set_schedule to send this chat a message later.")
    }
    const target = this.requireChat(input.chatId)
    // A chat on another machine keeps its own run settings, written just
    // before the send (`stageRemoteRun`). Only the refusal comes this early.
    if (target.remote) this.remotePlanMode(actorChatId, input.planMode)
    const localRun = target.remote ? null : this.resolveRun(actorChatId, input, this.ownRun(target))
    // Before the send: the turn it starts is told who its parent is, and the
    // report it earns is addressed by the link.
    const delegating = this.isDelegating(this.requireChat(actorChatId))
    // Checked before anything is done, so a refusal leaves nothing behind.
    if (input.showInSidebar !== undefined && target.parentChatId !== actorChatId && !input.adopt && !delegating) {
      throw new Error("showInSidebar is only for a sub-chat of this chat. Pass adopt: true to make it one with this message.")
    }
    const adoption = input.adopt || delegating ? await this.adopt(actorChatId, target, { forced: delegating && !input.adopt }) : null
    // Named for the work it is given, before the message lands, so the
    // sidebar says what it is doing from the start. Only a chat of this
    // one's: one it started, or adopts here. A message to anyone else's chat,
    // the user's own among them, leaves its name alone. One adopted is
    // renamed even while the user has it open: the server cannot tell.
    const title = input.title?.trim() || target.title
    const ownChat = this.requireChat(target.id).parentChatId === actorChatId
    const previousTitle = ownChat && title !== target.title ? target.title : null
    if (previousTitle !== null) {
      await this.commands.rename(target.id, title)
      this.push({ sidebar: true, chatIds: [target.id] })
    }
    const formerRemote = target.remote ? await this.stageRemoteRun(actorChatId, target, input) : null
    const run = localRun ?? this.localRunFor(target, this.requireChat(target.id).remote!)
    let sent: { queuedMessageId?: string }
    try {
      sent = await this.send(actorChatId, target, input.message, run, {
        // Only its own parent is owed a sub-chat's result.
        report: this.requireChat(target.id).parentChatId === actorChatId,
        steer: input.delivery === "steer",
      })
    } catch (error) {
      // The caller is told the send failed, so nothing of it may remain.
      if (previousTitle !== null) await this.commands.rename(target.id, previousTitle).catch(() => {})
      if (formerRemote) await this.store.setChatRemote(target.id, formerRemote).catch(() => {})
      await adoption?.undo().catch(() => {})
      throw error
    }
    if (input.showInSidebar !== undefined) await this.store.setChatHidden(target.id, !input.showInSidebar)
    if (!adoption) {
      this.push({ sidebar: true, chatIds: [target.id] })
    } else {
      if (adoption.formerParentChatId) {
        await this.tellFormerParent(adoption.formerParentChatId, target.id, adoption.owedFormerParent)
      }
      // Both task logs changed: the new parent's gained a row, the old one's lost it.
      this.push({
        sidebar: true,
        chatIds: [target.id, actorChatId, ...(adoption.formerParentChatId ? [adoption.formerParentChatId] : [])],
      })
    }
    return {
      ...this.summarize(this.requireChat(target.id)),
      started: sent.queuedMessageId === undefined,
      ...(sent.queuedMessageId === undefined ? {} : { queuedMessageId: sent.queuedMessageId }),
      // What it did with the title, so the agent sees whether it kept or changed it.
      titleChanged: previousTitle !== null,
      ...(!ownChat && title !== target.title ? { note: "Not renamed: it is not a sub-chat of this chat. Pass adopt: true to hand it work as yours, and title it." } : {}),
    }
  }

  /**
   * Whether the parent rule applies to what this chat does. Its running turn
   * decides: the agent hears of a flip on its next turn, and enforcing the
   * new flag sooner would hold it to what it was never told, or drop the
   * adoption its instructions promised it.
   */
  private isDelegating(chat: ChatRecord) {
    return this.agent.turnDelegator?.(chat.id) ?? Boolean(chat.delegator)
  }

  /**
   * Makes the actor the parent of a chat it did not start, ahead of the
   * message that hands it work. Null when it already is the parent.
   *
   * Any chat can be adopted, mid-turn or idle, in any project, the user's own
   * included: what an adopted chat keeps of its own life is in
   * `ChatRecord.adopted`. The one refusal is a chat above the actor, which
   * would close the parent chain into a loop.
   *
   * The depth limit is not checked. It counts chats an agent created, and
   * this creates none: the adopted chat, and every chat under it, keeps the
   * depth it has under whichever conversation created it.
   */
  private async adopt(actorChatId: string, target: ChatRecord, options?: { forced?: boolean }) {
    if (target.parentChatId === actorChatId) return null
    if (this.isParentOf(actorChatId, target.id)) {
      throw new Error(`Chat ${target.id} is above this chat in the chain of chats that started it, so adopting it would make a loop. ${options?.forced
        ? "This chat is a delegator, which adopts every chat it messages, so it cannot message that one. What this chat says when its turn ends is reported to it."
        : "Send the message without adopt."}`)
    }
    const former = {
      parent: target.parentChatId ? { parentChatId: target.parentChatId, adopted: Boolean(target.adopted) } : null,
      reportOwed: Boolean(target.reportOwed),
      reportedThrough: target.reportedThrough,
      reportScheduleId: target.reportScheduleId,
      hidden: Boolean(target.hidden),
    }
    await this.store.setChatParent(target.id, { parentChatId: actorChatId, adopted: true })
    // An adopted chat is listed, as it was when visibility followed the parent
    // link: one hidden under the parent that started it comes out from there.
    // `showInSidebar` on the same message can still hide it.
    await this.store.setChatHidden(target.id, false)
    // What it owed, and what it had already told, were the former parent's.
    // The new one starts with nothing heard, and a turn in flight was not its.
    await this.store.setReportOwed(target.id, false)
    this.owedTurns.delete(target.id)
    return {
      formerParentChatId: former.parent?.parentChatId,
      /** The former parent was still waiting for a result from this chat. */
      owedFormerParent: former.parent !== null && former.reportOwed,
      undo: async () => {
        await this.store.setChatParent(target.id, former.parent)
        await this.store.setChatHidden(target.id, former.hidden)
        if (!former.reportOwed) {
          await this.store.setReportOwed(target.id, false)
          return
        }
        await this.store.setReportOwed(target.id, true, { scheduleId: former.reportScheduleId })
        if (former.reportedThrough !== undefined) await this.store.setReportedThrough(target.id, former.reportedThrough)
      },
    }
  }

  /**
   * The chat a sub-chat was adopted away from. A result it was still owed is
   * not coming, so it hears that now, as the report the result would have
   * been (`buildSection` writes the line). Then it is looked at again as a
   * chat that ran out of turns: it may have been waiting on this chat alone,
   * with a report of its own held back.
   */
  private async tellFormerParent(parentChatId: string, chatId: string, owed: boolean) {
    const chat = this.store.getChat(chatId)
    if (owed && chat) {
      await this.deliverInTurn(parentChatId, chatId, this.buildSection(parentChatId, chat)).catch((error) => {
        this.onError(`could not tell chat ${parentChatId} that sub-chat ${chatId} was adopted: ${errorMessage(error)}`)
      })
    }
    this.handleChatSettled(parentChatId)
  }

  /**
   * One chat's agent sending another a message. Returns the queue id when the
   * message is waiting behind a turn, and none when its own turn has started.
   */
  private async send(
    actorChatId: string,
    target: ChatRecord,
    content: string,
    run: ReturnType<ChatOrchestrator["resolveRun"]>,
    options: { report: boolean; steer?: boolean },
  ): Promise<{ queuedMessageId?: string }> {
    const source: MessageSource = { kind: "agent", chatId: actorChatId }
    // Marked before the turn starts: a turn that fails at once still ends, and
    // that end is what sends the report. One owed for a schedule's run becomes
    // the parent's own, which it waits on (`ChatRecord.reportScheduleId`).
    if (options.report) await this.store.setReportOwed(target.id, true)
    try {
      if (options.steer) {
        const { provider, model, effort, planMode, autoPlan } = run
        // A steer either starts the message or throws, so nothing is left queued.
        await this.commands.enqueue(
          { type: "message.enqueue", chatId: target.id, content, provider, model, planMode, autoPlan, steer: true },
          { source, effort },
        )
        return {}
      }
      const sent = await this.commands.send({ type: "chat.send", chatId: target.id, content, ...run }, { source })
      return "queued" in sent.result ? { queuedMessageId: sent.result.queuedMessageId } : {}
    } catch (error) {
      if (options.report) await this.store.setReportOwed(target.id, false).catch(() => {})
      throw new Error(`Chat ${target.id} exists, but its turn did not start: ${errorMessage(error)}`)
    }
  }

  /** `cascade: false` stops the chat's turn and leaves the sub-chats it started running. */
  async cancelChat(actorChatId: string, chatId: string, options?: { cascade?: boolean }) {
    if (chatId === actorChatId) throw new Error("This would stop your own turn. Finish your reply instead.")
    const target = this.requireChat(chatId)
    // Whoever stops a sub-chat of its own already knows it ended, so no report.
    if (this.isParentOf(target.id, actorChatId)) {
      this.forgetLaterTurn(target.id)
      await this.store.setReportOwed(target.id, false)
    }
    await this.commands.cancel(target.id, { cascade: options?.cascade })
    this.push({ sidebar: true, chatIds: [target.id] })
    return this.summarize(this.requireChat(target.id))
  }

  /**
   * A chat's settings, changed without a message. Run settings are staged for
   * its next turn (`ChatNextRun`) rather than written to the chat: the turn
   * that runs them is what switches a provider, with its handoff, and what
   * records the model it ran with.
   */
  async updateChat(actorChatId: string, input: RunOptions & {
    chatId?: string
    title?: string
    pinned?: boolean
    done?: boolean
    archived?: boolean
    /** As on `sendMessage`, for a sub-chat of this one, without the message. */
    showInSidebar?: boolean
    /** Makes the chat a delegator, or an ordinary chat again. See `ChatCommands.setDelegator`. */
    delegator?: boolean
  }) {
    const chat = this.requireChat(input.chatId ?? actorChatId)
    if (input.title !== undefined && !input.title.trim()) throw new Error("The title cannot be empty.")
    // Checked before anything is done, so a refusal leaves nothing behind.
    if (input.showInSidebar !== undefined && chat.parentChatId !== actorChatId) {
      throw new Error("showInSidebar is only for a sub-chat of this chat: one it started or adopted. Adopt it with send_message (adopt: true) first.")
    }
    const staging = input.provider !== undefined || input.model !== undefined || input.effort !== undefined || input.planMode !== undefined
    // The rules a message's settings follow, the plan-mode ceiling among them:
    // a chat in plan mode cannot stage its way out of it, its own next turn included.
    // For a chat on another machine they go on the chat itself, where its
    // next turn reads them, and there is nothing to stage here.
    if (staging && chat.remote) await this.stageRemoteRun(actorChatId, chat, input)
    const run = staging && !chat.remote ? this.resolveRun(actorChatId, input, this.ownRun(chat)) : null
    const flipsRole = input.delegator !== undefined && input.delegator !== Boolean(chat.delegator)
    if (flipsRole && input.delegator) this.checkCanDelegate(run?.provider ?? chat.provider)
    const changes: Array<ChatChange | null> = []
    // Compared with queued messages' `createdAt`, so on the store's clock.
    if (run) await this.store.setChatNextRun(chat.id, { ...run, setAt: Date.now() })
    if (input.showInSidebar !== undefined) await this.store.setChatHidden(chat.id, !input.showInSidebar)
    if (input.title !== undefined) changes.push((await this.commands.rename(chat.id, input.title)).changed)
    if (input.archived === false && chat.archivedAt) changes.push((await this.commands.unarchive(chat.id)).changed)
    if (input.pinned !== undefined) changes.push((await this.commands.setPinned(chat.id, input.pinned)).changed)
    if (input.done !== undefined) changes.push((await this.commands.setDone(chat.id, input.done)).changed)
    if (flipsRole) changes.push((await this.commands.setDelegator(chat.id, input.delegator!)).changed)
    if (input.archived && !chat.archivedAt) changes.push((await this.commands.archive(chat.id)).changed)
    this.push({
      sidebar: true,
      localProjects: changes.some((change) => change?.localProjects),
      chatIds: [chat.id],
    })
    // An empty chat is deleted by archiving, so there may be nothing left to describe.
    const updated = this.store.getChat(chat.id)
    if (!updated) return { chatId: chat.id, deleted: true as const }
    return {
      ...this.summarize(updated),
      // The role is in the system prompt, which a running turn cannot change.
      ...(flipsRole ? { roleNote: `${input.delegator ? "It delegates" : "It works directly"} from its next turn, which restarts its provider session with the conversation carried over.` } : {}),
    }
  }

  /** A delegator hands work off with the Kanna tools, which some providers are not given. */
  private checkCanDelegate(provider: AgentProvider | null | undefined) {
    if (!providerHasKannaTools(provider)) {
      throw new Error(`A ${provider} chat cannot be a delegator: it has no Kanna tools to hand work to other chats with.`)
    }
  }

  async updateQueuedMessage(input: { chatId: string; queuedMessageId: string; action: "remove" | "send_now" }) {
    const chat = this.requireChat(input.chatId)
    if (!this.store.getQueuedMessage(chat.id, input.queuedMessageId)) {
      throw new Error(`No queued message ${input.queuedMessageId} in chat ${chat.id}. read_chat lists its queue.`)
    }
    const outcome = input.action === "remove"
      ? await this.commands.dequeue({ type: "message.dequeue", chatId: chat.id, queuedMessageId: input.queuedMessageId })
      : await this.commands.steer({ type: "message.steer", chatId: chat.id, queuedMessageId: input.queuedMessageId })
    this.push(outcome.changed!)
    return this.summarize(this.requireChat(chat.id))
  }

  // ── Schedules ──────────────────────────────────────────────────────────

  async setSchedule(actorChatId: string, input: RunOptions & {
    scheduleId?: string
    name?: string
    message?: string
    chatId?: string
    /** Required to create one, unless `chatId` names the chat: false sends every run to one chat, true makes a chat per run. */
    newChat?: boolean
    /** With `newChat`: what each chat it makes is. Required when the target becomes a new chat. */
    delegator?: boolean
    projectId?: string
    inMinutes?: number
    runAt?: string
    everyMinutes?: number
    dailyAt?: string
    weekdays?: number[]
    enabled?: boolean
    maxRuns?: number
  }) {
    const caller = this.requireChat(actorChatId)
    const existing = input.scheduleId ? this.store.getSchedule(input.scheduleId) : null
    if (input.scheduleId && !existing) {
      throw new Error(`Schedule ${input.scheduleId} not found. list_schedules shows the schedules that exist.`)
    }
    const now = this.now()

    const trigger = this.parseTrigger(input, now) ?? existing?.trigger
    if (!trigger) throw new Error("Say when it runs: inMinutes, runAt, everyMinutes or dailyAt.")
    const content = input.message ?? existing?.content
    if (!content?.trim()) throw new Error("A schedule needs a message to send.")

    // Where the runs go is asked for outright, so it is a choice and not a
    // default: one chat keeps an automation's history together, and a chat
    // per run is a different thing that is easy to fall into. A chatId says
    // it too, so a caller from before the choice was required still works.
    if (!existing && input.newChat === undefined && !input.chatId) throw new Error(NEW_CHAT_REQUIRED)
    if (input.newChat && input.chatId) {
      throw new Error("chatId is for newChat: false. With newChat: true each run makes its own chat.")
    }

    let target = existing?.target
    if (input.newChat) {
      const projectId = input.projectId ?? caller.projectId
      if (!this.store.getProject(projectId)) throw new Error(`Project ${projectId} not found. get_context lists the projects.`)
      // Asked once, when the schedule starts making chats; a change to it
      // keeps the answer unless it gives a new one.
      const delegator = input.delegator ?? (target?.kind === "new_chat" ? target.delegator : undefined)
      if (delegator === undefined) throw new Error(DELEGATOR_REQUIRED("set_schedule with newChat: true"))
      if (delegator) this.checkCanDelegate(input.provider ?? existing?.provider ?? caller.provider)
      target = { kind: "new_chat", projectId, delegator }
    } else if (input.chatId || !target || (input.newChat === false && target.kind === "new_chat")) {
      target = { kind: "chat", chatId: this.requireChat(input.chatId ?? actorChatId).id }
    } else if (input.delegator !== undefined && target.kind === "new_chat") {
      if (input.delegator) this.checkCanDelegate(input.provider ?? existing?.provider ?? caller.provider)
      target = { ...target, delegator: input.delegator }
    }

    // The message runs later with nobody to hold it to this chat's mode, so
    // a read-only chat can only schedule read-only work.
    const planning = this.agent.isPlanning(actorChatId)
    if (planning && input.planMode === false) {
      throw new Error("This chat is in plan mode, so what it schedules must run in plan mode too.")
    }
    // A new chat has no history to take its provider from, so it takes the
    // scheduling chat's. A message into an existing chat follows that chat.
    const inherit = !existing && target.kind === "new_chat"
    const provider = input.provider ?? existing?.provider ?? (inherit ? caller.provider ?? undefined : undefined)
    if (provider && !SERVER_PROVIDERS.some((entry) => entry.id === provider)) {
      throw new Error(`Unknown provider "${provider}". get_context lists the providers.`)
    }
    const model = input.model ?? existing?.model ?? (inherit && provider === caller.provider ? caller.lastModel : undefined)
    const planMode = planning ? true : input.planMode ?? existing?.planMode
    const triggerChanged = this.parseTrigger(input, now) !== null
    const enabled = input.enabled ?? existing?.enabled ?? true
    // A sub-chat timing its own next step, in a turn its parent will hear
    // about: the run is more of that work, so its turn is reported as well.
    const ownFollowUp = target.kind === "chat" && target.chatId === actorChatId
    const reportsToParent = ownFollowUp && (existing ? Boolean(existing.reportsToParent) : Boolean(caller.parentChatId && caller.reportOwed))
    const schedule: ChatSchedule = {
      id: existing?.id ?? crypto.randomUUID(),
      name: input.name?.trim() || existing?.name || clip(content.trim().split("\n")[0]!, 60).text,
      content,
      target,
      trigger,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(input.effort ?? existing?.effort ? { effort: input.effort ?? existing?.effort } : {}),
      ...(planMode !== undefined ? { planMode } : {}),
      enabled,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing ? (existing.createdByChatId ? { createdByChatId: existing.createdByChatId } : {}) : { createdByChatId: actorChatId }),
      ...(reportsToParent ? { reportsToParent: true as const } : {}),
      // Turning one back on, or giving it a new time, starts its clock again.
      nextRunAt: !enabled
        ? existing?.nextRunAt ?? null
        : triggerChanged || !existing || !existing.enabled || existing.nextRunAt == null
          ? computeFirstRun(trigger, now)
          : existing.nextRunAt,
      ...(existing?.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
      ...(existing?.lastRunChatId ? { lastRunChatId: existing.lastRunChatId } : {}),
      runCount: existing?.runCount ?? 0,
      ...(input.maxRuns ?? existing?.maxRuns ? { maxRuns: input.maxRuns ?? existing?.maxRuns } : {}),
      ...(existing?.runs ? { runs: existing.runs } : {}),
    }
    if (schedule.enabled && schedule.nextRunAt == null) {
      throw new Error("That time has already passed, so the schedule would never run.")
    }
    await this.store.setSchedule(schedule)
    this.schedules.refresh()
    this.pushSchedule(schedule, existing)
    return this.describeSchedule(schedule)
  }

  private parseTrigger(
    input: { inMinutes?: number; runAt?: string; everyMinutes?: number; dailyAt?: string; weekdays?: number[] },
    now: number,
  ): ScheduleTrigger | null {
    const given = [input.inMinutes, input.runAt, input.everyMinutes, input.dailyAt].filter((value) => value !== undefined)
    if (given.length === 0) return null
    if (given.length > 1) throw new Error("Give one of inMinutes, runAt, everyMinutes or dailyAt, not several.")
    if (input.inMinutes !== undefined) return { kind: "once", at: now + input.inMinutes * 60_000 }
    if (input.runAt !== undefined) {
      const at = Date.parse(input.runAt)
      if (Number.isNaN(at)) throw new Error(`"${input.runAt}" is not a time. Use ISO 8601, such as 2026-01-31T09:00:00-08:00.`)
      return { kind: "once", at }
    }
    if (input.everyMinutes !== undefined) {
      return { kind: "interval", everyMs: Math.max(MIN_SCHEDULE_INTERVAL_MS, input.everyMinutes * 60_000) }
    }
    if (!parseTimeOfDay(input.dailyAt!)) throw new Error(`"${input.dailyAt}" is not a time of day. Use 24-hour HH:MM, such as 09:00.`)
    return { kind: "daily", timeOfDay: input.dailyAt!, ...(input.weekdays?.length ? { weekdays: input.weekdays } : {}) }
  }

  private describeSchedule(schedule: ChatSchedule) {
    return {
      scheduleId: schedule.id,
      name: schedule.name,
      message: schedule.content,
      target: schedule.target,
      trigger: schedule.trigger.kind === "once"
        ? { kind: "once", at: iso(schedule.trigger.at) }
        : schedule.trigger.kind === "interval"
          ? { kind: "interval", everyMinutes: schedule.trigger.everyMs / 60_000 }
          : schedule.trigger,
      enabled: schedule.enabled,
      nextRunAt: schedule.nextRunAt == null ? null : iso(schedule.nextRunAt),
      ...(schedule.lastRunAt ? { lastRunAt: iso(schedule.lastRunAt) } : {}),
      ...(schedule.lastRunChatId ? { lastRunChatId: schedule.lastRunChatId } : {}),
      runCount: schedule.runCount,
      ...(schedule.maxRuns ? { maxRuns: schedule.maxRuns } : {}),
      ...(schedule.provider ? { provider: schedule.provider } : {}),
      ...(schedule.model ? { model: schedule.model } : {}),
      ...(schedule.planMode !== undefined ? { planMode: schedule.planMode } : {}),
      ...(schedule.createdByChatId ? { createdByChatId: schedule.createdByChatId } : {}),
    }
  }

  listSchedules(input: { chatId?: string; includeDisabled?: boolean }) {
    return {
      now: iso(this.now()),
      schedules: this.store.listSchedules()
        .filter((schedule) => input.includeDisabled || schedule.enabled)
        .filter((schedule) => !input.chatId || (schedule.target.kind === "chat" && schedule.target.chatId === input.chatId))
        .map((schedule) => this.describeSchedule(schedule)),
    }
  }

  async deleteSchedule(scheduleId: string) {
    const schedule = this.store.getSchedule(scheduleId)
    if (!schedule) {
      throw new Error(`Schedule ${scheduleId} not found. list_schedules shows the schedules that exist.`)
    }
    await this.store.deleteSchedule(scheduleId)
    this.schedules.refresh()
    this.pushSchedule(schedule)
    // The name too: the schedule is gone, and its card has nothing else to call it.
    return { deleted: scheduleId, name: schedule.name }
  }

  /**
   * Push the chats that list a schedule. A chat's snapshot carries the
   * schedules to do with it, so a change to one is a change to those chats.
   */
  private pushSchedule(...schedules: Array<ChatSchedule | null | undefined>) {
    const chatIds = new Set<string>()
    for (const schedule of schedules) {
      if (!schedule) continue
      if (schedule.target.kind === "chat") chatIds.add(schedule.target.chatId)
      if (schedule.createdByChatId) chatIds.add(schedule.createdByChatId)
      if (schedule.lastRunChatId) chatIds.add(schedule.lastRunChatId)
    }
    if (chatIds.size > 0) this.push({ chatIds: [...chatIds] })
  }

  /** Runs whatever is due now. For tests, which have no timers to wait on. */
  async runDueSchedules() {
    await this.schedules.tick()
  }

  private async fireSchedule(schedule: ChatSchedule): Promise<ScheduleFireResult> {
    const source: MessageSource = { kind: "schedule", scheduleId: schedule.id }
    if (schedule.target.kind === "chat") {
      const chat = this.store.getChat(schedule.target.chatId)
      if (!chat) return { outcome: "gone" }
      // The last run's message has not even started. A second copy behind it
      // would only pile up.
      const pending = this.store.getQueuedMessages(chat.id)
        .some((message) => message.source?.kind === "schedule" && message.source.scheduleId === schedule.id)
      if (pending) return { outcome: "skipped" }
      const own = this.ownRun(chat)
      const provider = schedule.provider ?? own.provider ?? undefined
      const sameProvider = provider === own.provider
      // A sub-chat reports every turn a schedule starts in it, as it reports
      // the turns its parent asks for. Armed before the turn starts, like a
      // parent's own message (`send`). One already owed stays as it is: the
      // parent asked for that turn, and this one is reported with it. A run
      // its parent asked for (`reportsToParent`) holds the parent as the rest
      // of that work does; any other only wakes it (`reportScheduleId`).
      const arms = Boolean(this.reportableParent(chat) && !chat.reportOwed)
      if (arms) await this.store.setReportOwed(chat.id, true, schedule.reportsToParent ? undefined : { scheduleId: schedule.id })
      try {
        await this.commands.send({
          type: "chat.send",
          chatId: chat.id,
          content: schedule.content,
          provider,
          model: schedule.model ?? (sameProvider ? own.model : undefined),
          effort: schedule.effort ?? (sameProvider && !schedule.model ? own.effort : undefined),
          planMode: schedule.planMode ?? own.planMode,
          autoPlan: own.autoPlan,
        }, { source })
      } catch (error) {
        if (arms) await this.store.setReportOwed(chat.id, false).catch(() => {})
        throw error
      }
      return { outcome: "sent", chatId: chat.id }
    }

    if (!this.store.getProject(schedule.target.projectId)) return { outcome: "gone" }
    if (schedule.lastRunChatId && this.isLive(schedule.lastRunChatId)) return { outcome: "skipped" }
    // A sub-chat's work all goes up to its parent, so the chats its schedule
    // makes are its sub-chats and report to it. They are listed all the same,
    // as the instructions promise of a chat per run. A schedule the user or a
    // top-level chat set makes chats of the user's own.
    const creator = schedule.createdByChatId ? this.store.getChat(schedule.createdByChatId) : null
    const parent = creator?.parentChatId && !creator.archivedAt ? creator : null
    const chatId = (await this.commands.create(
      schedule.target.projectId,
      parent ? { createdByChatId: parent.id, parentChatId: parent.id } : undefined,
      {
        // A schedule from before the choice was asked follows Delegator mode, as the user's own chats do.
        ...(schedule.target.delegator === undefined ? {} : { delegator: schedule.target.delegator }),
        ...(parent ? { hidden: false } : {}),
      },
    )).result.chatId
    await this.commands.rename(chatId, schedule.name)
    if (parent) await this.store.setReportOwed(chatId, true, { scheduleId: schedule.id })
    try {
      await this.commands.send({
        type: "chat.send",
        chatId,
        content: schedule.content,
        provider: schedule.provider,
        model: schedule.model,
        effort: schedule.effort,
        planMode: schedule.planMode,
      }, { source })
    } catch (error) {
      if (parent) await this.store.setReportOwed(chatId, false).catch(() => {})
      throw error
    }
    return { outcome: "sent", chatId }
  }

  // ── Coordinator hooks ──────────────────────────────────────────────────

  /** A chat ran out of turns. Reports it, and any ancestor it was holding up. */
  handleChatSettled(chatId: string) {
    // What a reported sub-chat was watched for is over. Its end is not a
    // turn's start: a provider about to answer it has not begun to, so the
    // watch runs on for as long as a closing report would wait.
    if (this.laterTurns.get(chatId) === null && this.agent.getLeftRunning(chatId).length === 0) {
      const timer = setTimeout(() => {
        if (this.laterTurns.get(chatId) === timer) this.laterTurns.delete(chatId)
      }, this.closeOutGraceMs)
      timer.unref?.()
      this.laterTurns.set(chatId, timer)
    }
    const changed: string[] = []
    const seen = new Set<string>()
    let current = this.store.getChat(chatId)
    while (current && !seen.has(current.id)) {
      seen.add(current.id)
      void this.maybeReport(current.id)
      if (!current.parentChatId) break
      // The parent's task log lists this chat, so its status there just changed.
      changed.push(current.parentChatId)
      current = this.store.getChat(current.parentChatId)
    }
    if (changed.length > 0) this.push({ sidebar: true, chatIds: changed })
  }

  /**
   * A sub-chat's turn began. Its parent's task log shows that, and every chat
   * above it that was at rest is waiting on it from now. A turn that ended
   * just before it, owed and not yet reported, is reported now
   * (`reportEndedTurn`).
   */
  handleTurnStarted(chatId: string) {
    const endedTurnOwed = this.owedTurns.delete(chatId)
    const chat = this.store.getChat(chatId)
    let owed = Boolean(chat?.reportOwed)
    if (this.laterTurns.has(chatId)) {
      // The turn a sub-chat's shell was watched for, or one someone gave it
      // meanwhile. Either way its parent has not heard what it says.
      this.forgetLaterTurn(chatId)
      if (chat?.parentChatId) {
        owed = true
        void this.store.setReportOwed(chatId, true).catch((error) => {
          this.onError(`could not mark sub-chat ${chatId} as owing a report: ${errorMessage(error)}`)
        })
      }
    }
    if (owed && chat?.parentChatId) this.owedTurns.add(chatId)
    // The turn that ended is the one before this one.
    if (endedTurnOwed) void this.reportEndedTurn(chatId)
    this.pushChatsAbove(chatId)
  }

  /**
   * A queued message is about to start a turn. One its parent sent owes the
   * parent the result, as the send that queued it said (`send` arms the
   * report then), but a stop releases that report while the message waits:
   * stopping the parent, or the parent stopping this chat. The stop also
   * holds the queue (`isQueuePaused`), so the message starts only when
   * someone sends it on, and then the parent's work goes on and the parent
   * hears how it ends.
   *
   * Only out of a held queue. One that drains on its own after a turn that
   * was not stopped (an adopted chat's, under a parent that was) keeps the
   * stop's word: the parent asked to hear nothing.
   */
  async armReportForQueuedMessage(chatId: string, source: MessageSource | undefined) {
    const chat = this.store.getChat(chatId)
    if (!chat?.parentChatId || chat.reportOwed || chat.lastTurnOutcome !== "cancelled") return
    if (source?.kind !== "agent" || source.chatId !== chat.parentChatId) return
    await this.store.setReportOwed(chatId, true)
  }

  /**
   * A task of the provider's began in a chat with no turn running, which puts
   * the chats above it in the same wait a turn starting would.
   */
  handleBackgroundWorkStarted(chatId: string) {
    this.pushChatsAbove(chatId)
  }

  private pushChatsAbove(chatId: string) {
    const above: string[] = []
    const seen = new Set<string>()
    let current = this.store.getChat(chatId)
    while (current?.parentChatId && !seen.has(current.id)) {
      seen.add(current.id)
      above.push(current.parentChatId)
      current = this.store.getChat(current.parentChatId)
    }
    if (above.length > 0) this.push({ sidebar: true, chatIds: above })
  }

  /**
   * Someone stopped this chat, so the chats it started stop too. They report
   * nothing: the parent that would read the report is the one being stopped.
   * Each cancel fires this again for the next level down.
   */
  handleChatStopped(chatId: string) {
    for (const child of this.childrenOf(chatId)) {
      this.forgetLaterTurn(child.id)
      if (child.adopted) {
        // Not this chat's to stop: its turn may be the user's. It only stops
        // owing a report, for the reason the others report nothing.
        this.owedTurns.delete(child.id)
        void this.store.setReportOwed(child.id, false).catch((error) => {
          this.onError(`could not release adopted chat ${child.id} from its report: ${errorMessage(error)}`)
        })
        continue
      }
      if (!this.isReportDue(child) && !this.isLive(child.id)) continue
      void (async () => {
        await this.store.setReportOwed(child.id, false)
        await this.agent.cancel(child.id)
      })().catch((error) => {
        this.onError(`could not stop sub-chat ${child.id}: ${errorMessage(error)}`)
      })
    }
  }

  /**
   * Sub-chats as rows in their parent's task log, next to the provider's own
   * subagents. Read from the store each time, so a restart loses nothing.
   */
  getChildActivities(chatId: string): SubagentActivity[] {
    const children = this.childrenOf(chatId)
    if (children.length === 0) return []
    const activities = children.map((child): SubagentActivity => {
      const status = this.statusOf(child)
      const running = isStillGoing(status) || status === "needs_input"
      return {
        id: `${SUBCHAT_TASK_PREFIX}${child.id}`,
        type: "chat",
        label: child.title,
        status: running ? "running" : status === "failed" ? "failed" : status === "completed" ? "completed" : "stopped",
        // Its latest turn, so a sub-chat sent a second message times that work
        // and not everything since it was created.
        startedAt: child.lastTurnStartedAt ?? child.createdAt,
        ...(running || child.lastTurnEndedAt == null ? {} : { endedAt: child.lastTurnEndedAt }),
        ...(status === "needs_input" ? { summary: "Waiting for your answer" } : {}),
        ...(running ? { stoppable: true } : {}),
        chatId: child.id,
        // A stop of this chat leaves it running, so the stop button's count leaves it out.
        ...(child.adopted ? { adopted: true as const } : {}),
      }
    })
    const running = activities.filter((activity) => activity.status === "running")
    const finished = activities
      .filter((activity) => activity.status !== "running")
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, Math.max(0, TASK_LOG_CHATS - running.length))
    return [...running, ...finished]
  }

  /** Stops a sub-chat from its row in the parent's task log. False when the id is not one of ours. */
  async stopChildTask(chatId: string, taskId: string) {
    if (!taskId.startsWith(SUBCHAT_TASK_PREFIX)) return false
    const child = this.store.getChat(taskId.slice(SUBCHAT_TASK_PREFIX.length))
    if (!child || child.parentChatId !== chatId) return false
    await this.commands.cancel(child.id)
    return true
  }

  /**
   * Whether the message that starts this turn is one agent talking to
   * another, with no person there to answer a prompt.
   *
   * A message another chat's agent sent is. A report is not: it arrives in
   * the chat that handed the work out, where the user is. A schedule is when
   * an agent wrote it for another chat, or a sub-chat set it for itself as
   * more of the work its parent hears about (`reportsToParent`). One a chat
   * set for itself otherwise, or the user set, runs for the user.
   */
  isAgentToAgent(chatId: string, source?: MessageSource) {
    if (source?.kind === "agent") return true
    if (source?.kind !== "schedule") return false
    const schedule = this.store.getSchedule(source.scheduleId)
    if (!schedule) return false
    return Boolean(schedule.reportsToParent || (schedule.createdByChatId && schedule.createdByChatId !== chatId))
  }

  /**
   * Wire-only notes for the harness at the start of a turn: who sent the
   * prompt when it was not the user, and which sub-chats are still running.
   */
  buildTurnNotices(chatId: string, source?: MessageSource, turn?: AgentToAgentTurn): string[] {
    const notices: string[] = []
    // No person to answer a prompt in this turn. See `agent-to-agent.ts`.
    const agentNote = turn && this.isAgentToAgent(chatId, source) ? ` ${buildAgentToAgentNote(turn)}` : ""
    if (source?.kind === "agent") {
      const sender = this.store.getChat(source.chatId)
      const chat = this.store.getChat(chatId)
      const parentNote = chat?.parentChatId !== source.chatId
        ? ""
        : ` It ${chat.adopted ? "adopted" : "started"} this chat, and your final reply is sent back to it when you finish.`
      // A link chat stands for another machine (`peer-handler.ts`), and its
      // title is only that machine's name, so the notice says what it is.
      const senderMachine = sender ? linkChatMachine(sender) : undefined
      const sentBy = senderMachine
        ? `an agent on ${senderMachine}, another of this account's machines, through Kanna chat "${sender!.title}"`
        : `the agent in Kanna chat "${sender?.title ?? "unknown"}"`
      notices.push(`<system-message>This message was sent by ${sentBy} (chat id ${source.chatId}), not typed by the user.${parentNote}${agentNote}</system-message>`)
    } else if (source?.kind === "report") {
      notices.push("<system-message>This is Kanna reporting on chats you started, not a message from the user. Carry on with what you were doing for the user.</system-message>")
    } else if (source?.kind === "schedule") {
      const schedule = this.store.getSchedule(source.scheduleId)
      // The agent writes its last reply for whoever reads it, so it is told who does.
      const chat = this.store.getChat(chatId)
      const parent = chat?.reportOwed && chat.parentChatId ? this.store.getChat(chat.parentChatId) : null
      const parentNote = parent ? ` Your final reply is sent to the Kanna chat "${parent.title}" (chat id ${parent.id}), the parent of this chat, when you finish.` : ""
      notices.push(`<system-message>This message was sent by the schedule "${schedule?.name ?? "unknown"}" (schedule id ${source.scheduleId}), not typed by the user just now.${parentNote}${agentNote}</system-message>`)
    }
    // An adopted chat is listed only while a result from it is still to come.
    const running = this.childrenOf(chatId).filter((child) => this.isLive(child.id) && (!child.adopted || this.isReportDue(child)))
    if (running.length > 0) {
      notices.push([
        "<system-message>Chats you started that are still running:",
        ...running.map((child) => `${child.title} (chat id ${child.id})`),
        "Each one's result arrives here as a message when it finishes. Stop any you no longer need with cancel_chat.</system-message>",
      ].join("\n"))
    }
    // Stopped, most often with this chat, with its messages from here still
    // waiting. Nothing will come of them unless someone sends one on.
    const paused = this.childrenOf(chatId).filter((child) => !child.adopted && this.isQueuePaused(child))
    if (paused.length > 0) {
      notices.push([
        "<system-message>Chats you started that were stopped with messages still queued. Their queues are paused: nothing in them runs, and no result comes here, until one is sent with update_queued_message (send_now):",
        ...paused.map((child) => `${child.title} (chat id ${child.id})`),
        "</system-message>",
      ].join("\n"))
    }
    return notices
  }

  // ── Reports ────────────────────────────────────────────────────────────

  /**
   * The message a parent gets about finished sub-chats.
   *
   * Two readers, so two layers. The line saying which chat and how it ended
   * is for the agent: it goes in a `<system-message>` block, which every place
   * that shows a message leaves out (`stripSystemMessages`). What the sub-chat
   * said is for both, and is the only part the user sees. A rule separates
   * one sub-chat's words from the next, and only where both have some.
   *
   * Clients take the message apart again to draw one line per sub-chat
   * (`splitReportSections`). They rely on the block, on `(chat id …)` inside
   * it, and on the rule. They also read the word after `Sub-chat` (the line
   * says "replied", "failed", "needs input", or "still working" for a status
   * that is still going, and `adopted` draws a line of its own) and, for an adoption, the adopter's `(/chat/…)` link
   * followed by `, which adopted it`. A change to any of those is a change
   * there too.
   *
   * One section per report, written when the report is decided on, so it
   * holds the reply of the turn that earned it. A report that finds another
   * still waiting in the parent's queue is added to it (`deliverReport`), and
   * one sub-chat can then have a section for each turn, in order.
   *
   * The reply goes whole, up to `REPORT_TEXT_LIMIT`. `replyReported` is a
   * close-out after an interim report that already carried the same reply.
   */
  private buildSection(parentChatId: string, chat: ChatRecord, options?: { replyReported?: boolean }): ReportSection {
    // Adopted by another chat since this report was owed. The result goes
    // there now, so this parent gets the news instead, in the same shape.
    const adopter = chat.parentChatId && chat.parentChatId !== parentChatId ? this.store.getChat(chat.parentChatId) : null
    if (adopter) {
      return { header: `<system-message>\nSub-chat adopted: [${chat.title}](${chatLink(chat.id)}) (chat id ${chat.id}) now reports to the chat "${adopter.title}" (${chatLink(adopter.id)}), which adopted it. Its result will not arrive here. read_chat still reads it.\n</system-message>` }
    }
    const outcome = this.outcomeOf(chat)
    const lines = [`Sub-chat ${outcome.status}: [${chat.title}](${chatLink(chat.id)}) (chat id ${chat.id})`]
    const interim = this.interimNote(chat, outcome.status)
    if (interim) lines.push(interim)
    // Not waiting on anything, so this is its answer. What it left running
    // may still give it something to add (`laterTurns`).
    else {
      if (options?.replyReported && outcome.finalMessage) {
        lines.push("The work it was waiting on ended without giving it another turn, so the reply already reported here is its result.")
      }
      const left = describeLeftRunning(this.agent.getLeftRunning(chat.id))
      if (left) lines.push(`It left ${left} running in the background, which it is not waiting on. If that gives it another turn, that turn is reported here too.`)
    }
    for (const schedule of this.followUpSchedules(chat.id)) {
      lines.push(`It set itself the schedule "${schedule.name}", which next runs at ${iso(schedule.nextRunAt!)}. The turn each run starts is reported here too.`)
    }
    // A report the parent did not ask for. Without this it reads as an answer to its last message.
    if (chat.reportScheduleId) {
      const schedule = this.store.getSchedule(chat.reportScheduleId)
      lines.push(`The schedule "${schedule?.name ?? "unknown"}" (schedule id ${chat.reportScheduleId}) started this turn, not a message from you. A later run's report is left out while one from this chat still waits here unread. read_chat reads every run.`)
    }
    if (outcome.cut && !options?.replyReported) {
      const { index, textOffset, totalChars } = outcome.cut
      lines.push(`Its reply is ${totalChars.toLocaleString("en-US")} characters, more than a report carries, so only the first ${REPORT_TEXT_LIMIT.toLocaleString("en-US")} are below. read_chat reads the rest: ${JSON.stringify({ chatId: chat.id, after: index - 1, textOffset })}.`)
    }
    const header = `<system-message>\n${lines.join("\n")}\n</system-message>`
    if (!outcome.finalMessage || options?.replyReported) return { header }
    return { header, reply: outcome.finalMessage }
  }

  /**
   * What a report says, past the status, when it is not the sub-chat's last
   * word. The parent's agent reads the reply under it as a result otherwise.
   */
  private interimNote(chat: ChatRecord, status: AgentChatStatus) {
    if (status === "running") return "It went straight on into another turn, so what follows is the whole reply of the turn before. The new turn's report follows when it ends."
    if (!isStillGoing(status)) return null
    const waitingOn = status === "waiting_on_subagent"
      ? "work it handed to agents of its own (a subagent or a workflow)"
      : `chats under it: ${this.childrenOf(chat.id).filter((child) => this.holdsParent(child)).map((child) => `"${child.title}"`).join(", ")}`
    return `Not its last word. Its turn ended, and it is still waiting on ${waitingOn}. What follows is its reply so far. It reports again when its next turn ends.`
  }

  /** Schedules still to run whose turns this chat reports to its parent. See `ChatSchedule.reportsToParent`. */
  private followUpSchedules(chatId: string) {
    return [...this.store.state.schedulesById.values()].filter((schedule) => (
      schedule.reportsToParent
      && schedule.enabled
      && schedule.nextRunAt != null
      && schedule.target.kind === "chat"
      && schedule.target.chatId === chatId
    ))
  }

  /**
   * Sends a sub-chat's result to its parent when a turn of its own has ended
   * and no other is about to start.
   *
   * That is when the sub-chat has something to say, whether or not work it
   * handed off is still going. If it is, the report says so, and the flag
   * stays set: the turn that work wakes ends in a report too, and so on until
   * a turn ends with nothing left under it. `reportedThrough` marks the turn
   * the parent has, so the same reply is not sent twice in between.
   *
   * It travels as an ordinary message: the parent's turn starts if it is
   * idle, and it waits its turn in the queue otherwise. A report already
   * waiting there takes this one in, so five sub-chats finishing do not cost
   * the parent five turns.
   *
   * A turn that another starts straight after never settles the chat, so it
   * is not reported here but by `reportEndedTurn`.
   */
  private async maybeReport(chatId: string) {
    const chat = this.store.getChat(chatId)
    if (!chat?.reportOwed || !chat.parentChatId) {
      this.cancelCloseOut(chatId)
      return
    }
    if (this.reporting.has(chatId)) return
    const status = this.statusOf(chat)
    if (status === "running" || status === "needs_input") {
      this.cancelCloseOut(chatId)
      return
    }
    // A report from one of its own sub-chats is being written. It starts a
    // turn here, whose start reports this one (`reportEndedTurn`).
    if (this.childrenOf(chatId).some((child) => this.reporting.has(child.id))) return
    const waiting = isStillGoing(status)
    const through = chat.lastTurnEndedAt ?? 0
    if (chat.reportedThrough !== through) {
      this.cancelCloseOut(chatId)
    } else {
      // The parent has this reply, and more is coming.
      if (waiting) {
        this.cancelCloseOut(chatId)
        return
      }
      // The work it waited on ended without giving it another turn.
      if (!this.closeOutDue(chatId)) return
      this.cancelCloseOut(chatId)
    }
    const parentChatId = chat.parentChatId
    // Written now, from the turn that earned it, before anything can change.
    const section = this.buildSection(parentChatId, chat, { replyReported: chat.reportedThrough === through })
    const scheduled = Boolean(chat.reportScheduleId)
    // This report covers the turn that ended last. See `owedTurns`.
    this.owedTurns.delete(chatId)
    this.reporting.add(chatId)
    try {
      // Written before the send, so a failure cannot leave it to be sent twice.
      if (waiting) {
        await this.store.setReportedThrough(chatId, through)
      } else {
        await this.store.setReportOwed(chatId, false)
        this.watchForLaterTurn(chatId)
      }
      await this.deliverInTurn(parentChatId, chatId, section, { scheduled })
    } catch (error) {
      this.onError(`could not report sub-chat ${chatId} to its parent: ${errorMessage(error)}`)
    } finally {
      this.reporting.delete(chatId)
      // The parent's own report held back while this one was being written.
      void this.maybeReport(parentChatId)
    }
  }

  /**
   * Reports the turn that just ended when the next one started at once.
   *
   * A message waiting in a sub-chat's queue (most often its parent's
   * follow-up, sent while it was busy) starts the next turn the moment one
   * ends. The chat never settles in between, so `maybeReport` finds it
   * running, and the reply of the turn that ended would be lost: the next
   * report carries only the newer turn. So it goes up now, marked as one the
   * chat has gone on from, and `reportedThrough` keeps it from going twice.
   *
   * Only a turn that was owed when it started (`owedTurns`), so a parent
   * that queued a message behind someone else's turn does not get that
   * turn's reply. A turn that was stopped is not reported: whoever stopped
   * it knows, and a steer's new turn carries the same work on.
   */
  private async reportEndedTurn(chatId: string) {
    const chat = this.store.getChat(chatId)
    if (!chat?.reportOwed || !chat.parentChatId || this.reporting.has(chatId)) return
    if (chat.lastTurnOutcome === "cancelled") return
    const through = chat.lastTurnEndedAt ?? 0
    if (chat.reportedThrough === through) return
    const parentChatId = chat.parentChatId
    const section = this.buildSection(parentChatId, chat)
    const scheduled = Boolean(chat.reportScheduleId)
    this.reporting.add(chatId)
    try {
      await this.store.setReportedThrough(chatId, through)
      await this.deliverInTurn(parentChatId, chatId, section, { scheduled })
    } catch (error) {
      this.onError(`could not report sub-chat ${chatId} to its parent: ${errorMessage(error)}`)
    } finally {
      this.reporting.delete(chatId)
      // A turn end that came while this was being written was held back by it.
      void this.maybeReport(chatId)
      void this.maybeReport(parentChatId)
    }
  }

  /**
   * Whether a sub-chat that has nothing new to say, and nothing left to wait
   * on, has been that way long enough to tell its parent it is finished.
   *
   * Background work ending is not a turn ending. A provider that is about to
   * answer its finished task has not started that turn yet, and a report sent
   * now would close the account one reply early. So the first look starts a
   * clock and the report goes when it runs out with nothing changed. Work
   * that died without a word (a killed task, a restart) ends the same way.
   */
  private closeOutDue(chatId: string) {
    const pending = this.closeOuts.get(chatId)
    if (pending) return pending.ready
    const entry: { ready: boolean; timer?: ReturnType<typeof setTimeout> } = { ready: false }
    entry.timer = setTimeout(() => {
      entry.ready = true
      void this.maybeReport(chatId)
    }, this.closeOutGraceMs)
    entry.timer.unref?.()
    this.closeOuts.set(chatId, entry)
    return false
  }

  /** See `laterTurns`. Only a chat with something of its own still running has a later turn to watch for. */
  private watchForLaterTurn(chatId: string) {
    this.forgetLaterTurn(chatId)
    if (this.agent.getLeftRunning(chatId).length > 0) this.laterTurns.set(chatId, null)
  }

  private forgetLaterTurn(chatId: string) {
    const timer = this.laterTurns.get(chatId)
    if (timer) clearTimeout(timer)
    this.laterTurns.delete(chatId)
  }

  private cancelCloseOut(chatId: string) {
    const pending = this.closeOuts.get(chatId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.closeOuts.delete(chatId)
  }

  /**
   * One delivery at a time per parent: two sub-chats finishing together would
   * each miss the other's report in the queue and send two.
   */
  private deliverInTurn(parentChatId: string, chatId: string, section: ReportSection, options?: { scheduled?: boolean }) {
    const previous = this.deliveries.get(parentChatId) ?? Promise.resolve()
    const delivery = previous.then(() => this.deliverReport(parentChatId, chatId, section, options))
    const tail = delivery.catch(() => {})
    this.deliveries.set(parentChatId, tail)
    void tail.then(() => {
      if (this.deliveries.get(parentChatId) === tail) this.deliveries.delete(parentChatId)
    })
    return delivery
  }

  /**
   * `scheduled`: the report of a turn a schedule started (`reportScheduleId`).
   * One that finds a report from the same chat still unread in the parent's
   * queue is dropped. The parent reads one result from that chat per turn of
   * its own, and a schedule that runs every few minutes against a parent
   * busy for an hour would otherwise heap a section per run into its next
   * message. The section says so, and read_chat reads the runs left out.
   */
  private async deliverReport(parentChatId: string, chatId: string, section: ReportSection, options?: { scheduled?: boolean }) {
    const parent = this.store.getChat(parentChatId)
    // A report to a chat the user put away would bring it back uninvited.
    if (!parent || parent.archivedAt) return
    let chatIds = [chatId]
    let before = ""
    const waiting = this.store.getQueuedMessages(parent.id).find((message) => message.source?.kind === "report")
    if (options?.scheduled && waiting?.source?.kind === "report" && waiting.source.chatIds.includes(chatId)) return
    if (waiting?.source?.kind === "report") {
      // Added to, not rewritten: what it already says is a reply of its own,
      // and a sub-chat that reports again before the parent reads it would
      // otherwise lose the earlier one.
      const merged = [...new Set([...waiting.source.chatIds, chatId])]
      // If it is gone by now the parent's turn ended and took it, and those
      // results are already delivered.
      await this.store.removeQueuedMessage(parent.id, waiting.id).then(() => {
        chatIds = merged
        before = waiting.content
      }, () => {})
    }
    // The parent carries on as it was running, same model and mode, unless
    // settings were staged for its next turn.
    const own = this.ownRun(parent)
    await this.commands.send({
      type: "chat.send",
      chatId: parent.id,
      content: appendReportSection(before, section),
      provider: own.provider ?? undefined,
      model: own.model,
      effort: own.effort,
      planMode: own.planMode,
      autoPlan: own.autoPlan,
    }, { source: { kind: "report", chatIds } })
    this.push({ sidebar: true, chatIds: [parent.id] })
  }
}
