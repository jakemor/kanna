import { TurnFoldCache } from "./turn-folds"
import type { PerformanceLog } from "./performance-log"
import type { OomKill } from "./out-of-memory"
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { existsSync, readFileSync as readFileSyncImmediate } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { getDataDir, LOG_PREFIX } from "../shared/branding"
import { toMessagePreview } from "../shared/message-preview"
import { buildTranscriptOutline, findTranscriptWindowStart } from "../shared/transcript-window"
import type { KannaStatus, TranscriptOutlineEntry } from "../shared/types"
import type { AgentProvider, ChatNextRun, ChatSchedule, QueuedChatMessage, ResolvedChatReadAnchor, TranscriptEntry } from "../shared/types"
import { STORE_VERSION } from "../shared/types"
import {
  type ChatEvent,
  type ChatRecord,
  type ChatRemote,
  type ProjectEvent,
  type QueuedMessageEvent,
  type ScheduleEvent,
  type SnapshotFile,
  type StoreEvent,
  type StoreState,
  type TouchedFile,
  type TurnEvent,
  cloneTranscriptEntries,
  cloneTranscriptEntriesForClient,
  createEmptyState,
  tracksUnread,
} from "./events"
import { resolveLocalPath } from "./paths"
import { copyReplyFiles } from "./reply-files"
// The sidebar's own quantization, imported rather than duplicated so the two
// cannot drift: if the wire resolution changes, this bump condition follows.
import { SIDEBAR_ACTIVITY_RESOLUTION_MS } from "./read-models"
import { slimTranscriptFile } from "./transcript-slim"
import {
  mergeTranscriptPayload,
  readAllTranscriptPayloads,
  serializeTranscriptPayload,
  splitTranscriptEntry,
  TranscriptPayloadIndex,
} from "./transcript-payloads"
import { INLINE_TOOL_KINDS } from "./events"
import {
  copyTranscriptMedia,
  externalizeEntryImages,
  getTranscriptMediaDir,
  parseTranscriptMediaUrl,
  removeTranscriptMedia,
  retargetEntryMediaUrls,
} from "./transcript-media"

const COMPACTION_THRESHOLD_BYTES = 2 * 1024 * 1024
const STALE_EMPTY_CHAT_MAX_AGE_MS = 5 * 60 * 1000
/** Chats this much older than the user's latest activity are auto-archived (kept, not deleted). */
const STALE_CHAT_AUTO_ARCHIVE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** Chats this much older than the user's latest activity are hard-deleted (archived or not). */
const STALE_CHAT_DELETE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000
const SIDEBAR_PROJECT_ORDER_FILE = "sidebar-order.json"
/** What `crypto.randomUUID` makes, and all a client may name a chat (`createChat`). */
const CLIENT_CHAT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CHAT_MESSAGE_PREVIEW_MAX_LENGTH = 160
/**
 * Ceiling on a chat's remembered touched paths. A long-running chat that
 * rewrites half a repo shouldn't grow an unbounded array in every snapshot;
 * once a chat has touched this many distinct files it is going to intersect
 * whatever is dirty anyway, so the tail adds nothing.
 */
const TOUCHED_PATHS_LIMIT = 500

/**
 * What a `chat_files_touched` event says, in the current shape. Events written
 * before base blobs existed carry bare `paths`; those become entries with no
 * `baseBlob`, i.e. claims that no commit can expire — the behaviour they were
 * recorded under.
 */
function readTouchedFiles(event: { files?: TouchedFile[]; paths?: string[] }): TouchedFile[] {
  if (event.files) return event.files
  return (event.paths ?? []).map((filePath) => ({ path: filePath }))
}

/**
 * Unions touched files: newest base blob wins per path, line counts accumulate.
 *
 * The two halves answer different questions and so merge differently. A base
 * blob is a *position* — the commit this chat's claim stands on — and a path
 * this chat touched, had committed, then touched again must be measured
 * against the newer commit, or the chat would read as settled while it still
 * has live uncommitted work there. Line counts are a *quantity*: each event
 * carries one turn's numstat, so a chat that edits a file across five turns
 * has written the sum of them.
 *
 * The cap only gates *new* paths — updating a path already in the set is free,
 * so a chat at the ceiling keeps its existing claims accurate.
 */
function mergeTouchedFiles(existing: TouchedFile[] | undefined, incoming: TouchedFile[]): TouchedFile[] {
  const merged = new Map((existing ?? []).map((file) => [file.path, file]))
  for (const file of incoming) {
    const previous = merged.get(file.path)
    if (!previous && merged.size >= TOUCHED_PATHS_LIMIT) continue
    merged.set(file.path, {
      ...file,
      ...addCounts("additions", previous, file),
      ...addCounts("deletions", previous, file),
    })
  }
  return [...merged.values()]
}

/**
 * One count, carried forward and added to. Stays absent when neither side has
 * a number, so a binary file (or anything recorded before counts) reads as
 * "unknown" rather than as zero lines changed.
 */
function addCounts(
  key: "additions" | "deletions",
  previous: TouchedFile | undefined,
  incoming: TouchedFile
): Partial<TouchedFile> {
  const total = (previous?.[key] ?? 0) + (incoming[key] ?? 0)
  if (previous?.[key] === undefined && incoming[key] === undefined) return {}
  return { [key]: total }
}
// How much of each transcript tail is scanned at boot to rebuild chat metadata
// (lastMessageAt, previews) that only lives in snapshots between compactions.
const TRANSCRIPT_METADATA_TAIL_BYTES = 256 * 1024
/**
 * A message reduced to the one line the sidebar's hover card shows.
 *
 * The markdown has to come off *here*, not where it's rendered: half of what
 * `toMessagePreview` strips — headings, list markers, quotes, rules — is
 * anchored to the start of a line, and this is the last place the lines still
 * exist. A preview that has already been flattened to one string carries its
 * `##` and `- ` into the middle of the text, where no line-start rule can see
 * them and no client-side pass can recover.
 *
 * Stripping before the truncation also means the 160 characters are spent on
 * words rather than syntax.
 */
function buildChatMessagePreview(text: string) {
  const preview = toMessagePreview(text)
  if (!preview) return undefined
  return preview.length > CHAT_MESSAGE_PREVIEW_MAX_LENGTH
    ? `${preview.slice(0, CHAT_MESSAGE_PREVIEW_MAX_LENGTH)}…`
    : preview
}

/**
 * Entries the agent itself produced, as opposed to the user's prompts or the
 * bookkeeping entries a session emits around them (system_init, account_info,
 * context_window_updated, compaction/handoff boundaries…). Only these advance
 * `lastAgentMessageAt`, so idle session housekeeping can't make a chat look
 * freshly active.
 *
 * `tool_call`/`tool_result` count alongside `assistant_text`: a plan lands as
 * an ExitPlanMode tool call, and a permission prompt may arrive with no text
 * at all, so text alone would miss exactly the mid-turn stops this timestamp
 * exists to catch. `result` counts too — it's the agent's closing entry.
 */
function isAgentAuthoredEntry(entry: TranscriptEntry) {
  return entry.kind === "assistant_text"
    || entry.kind === "tool_call"
    || entry.kind === "tool_result"
    || entry.kind === "result"
}

/**
 * Index just past the last completed turn in a transcript, or 0 when no turn
 * has finished yet. A turn closes with a `result` entry, or with `interrupted`
 * when it was cancelled (Claude emits that instead of a result), so everything
 * after the last of those belongs to a turn still in flight.
 *
 * Used to fork a chat mid-turn: the fork branches from the last settled point
 * rather than inheriting a turn whose tool calls have no results yet.
 */
export function findLastCompletedTurnEnd(entries: TranscriptEntry[]) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const kind = entries[index]!.kind
    if (kind === "result" || kind === "interrupted") return index + 1
  }
  return 0
}

/**
 * Where a fork branches off its source's provider session: the provider's id
 * for the last thing the fork's copied transcript keeps. Null when it has no
 * such id (a provider without one, or turns recorded before they were kept).
 *
 * The fork's transcript stops at the source's last completed turn, but the
 * provider forks its own copy of the session as it stands when the fork
 * first runs. A source that ran more turns by then would hand those to the
 * fork too, unseen in its transcript, unless the fork is cut here.
 *
 * - Claude: the uuid of the last message on the session's main chain, its
 *   assistant text, tool call or tool result (`resumeSessionAt`). Not a
 *   subagent's (their messages live in their own files), and not the turn's
 *   `result`, which the session file does not hold.
 * - Codex: the id of the last completed turn (`lastTurnId`), which its
 *   `result` entry carries.
 */
export function forkPointOf(provider: AgentProvider, entries: readonly TranscriptEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (!entry.messageId) continue
    if (provider === "claude") {
      if (entry.parentToolUseId) continue
      if (entry.kind === "assistant_text" || entry.kind === "tool_call" || entry.kind === "tool_result") return entry.messageId
    } else if (provider === "codex") {
      if (entry.kind === "result") return entry.messageId
    } else {
      return null
    }
  }
  return null
}

/**
 * Re-derive the sidebar preview fields from a fork's copied transcript. Forks
 * of an idle chat inherit these from the source record instead (it is the same
 * conversation), but a fork taken mid-turn drops the running turn, so the
 * source's fields would advertise a prompt the fork does not contain.
 *
 * Mirrors `applyMessageMetadata`, which derives the same fields on append.
 */
function summarizeForkedTranscript(entries: TranscriptEntry[]) {
  const summary: {
    lastUserMessagePreview?: string
    lastAgentMessagePreview?: string
    lastAgentMessagePreviewAt?: number
    lastAgentMessageAt?: number
  } = {}
  for (const entry of entries) {
    if (entry.kind === "user_prompt" && !entry.hidden) {
      const preview = buildChatMessagePreview(entry.content)
      if (preview) summary.lastUserMessagePreview = preview
    } else if (entry.kind === "assistant_text" && !entry.hidden) {
      const preview = buildChatMessagePreview(entry.text)
      if (preview) {
        summary.lastAgentMessagePreview = preview
        summary.lastAgentMessagePreviewAt = entry.createdAt
      }
    }
    if (isAgentAuthoredEntry(entry)) {
      summary.lastAgentMessageAt = Math.max(summary.lastAgentMessageAt ?? 0, entry.createdAt)
    }
  }
  return summary
}

function normalizeSidebarProjectOrder(value: unknown) {
  if (!Array.isArray(value)) {
    return []
  }

  const seen = new Set<string>()
  const projectIds: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const projectId = entry.trim()
    if (!projectId || seen.has(projectId)) continue
    seen.add(projectId)
    projectIds.push(projectId)
  }

  return projectIds
}



interface LegacyTranscriptStats {
  hasLegacyData: boolean
  sources: Array<"snapshot" | "messages_log">
  chatCount: number
  entryCount: number
}

interface ParsedReplayEvent {
  event: StoreEvent
  sourceIndex: number
  lineIndex: number
}

function getReplayEventPriority(event: StoreEvent) {
  switch (event.type) {
    case "project_opened":
    case "project_pin_set":
    case "project_sidebar_renamed":
    case "project_removed":
      return 0
    case "chat_created":
      return 1
    case "chat_renamed":
    case "chat_provider_set":
    case "chat_plan_mode_set":
    case "chat_auto_plan_set":
      return 2
    case "message_appended":
      return 3
    case "queued_message_enqueued":
    case "queued_message_removed":
      return 4
    case "turn_started":
      return 5
    case "session_token_set":
      return 6
    case "pending_fork_session_token_set":
      return 6
    case "turn_cancelled":
    case "turn_resume_pending_set":
    case "turn_oom_recorded":
      return 7
    case "turn_finished":
    case "turn_failed":
      return 8
    case "chat_read_state_set":
    case "chat_done_state_set":
    case "chat_read_anchor_set":
    case "chat_files_touched":
    case "chat_last_message_at_set":
    case "chat_report_owed_set":
    case "chat_parent_set":
    case "chat_hidden_set":
    case "chat_delegator_set":
    case "chat_next_run_set":
    case "chat_remote_set":
      return 9
    case "chat_pin_set":
    case "chat_deleted":
    case "chat_archived":
    case "chat_unarchived":
      return 10
    case "schedule_set":
    case "schedule_deleted":
      return 11
  }
}

/**
 * Bump when the slim sweep learns a new rewrite, so data dirs swept by an
 * older build get the new pass on their next boot.
 */
const SLIM_SWEEP_VERSION = 3

function formatMegabytes(bytes: number) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function getForkedChatTitle(title: string) {
  const trimmed = title.trim()
  if (!trimmed) return "Fork: New Chat"
  return trimmed.startsWith("Fork: ") ? trimmed : `Fork: ${trimmed}`
}

export class EventStore {
  readonly dataDir: string
  readonly state: StoreState = createEmptyState()
  private writeChain = Promise.resolve()
  private storageReset = false
  private readonly snapshotPath: string
  private readonly projectsLogPath: string
  private readonly chatsLogPath: string
  private readonly messagesLogPath: string
  private readonly queuedMessagesLogPath: string
  private readonly turnsLogPath: string
  private readonly schedulesLogPath: string
  private readonly transcriptsDir: string
  /** Written once `slimTranscripts` has swept this data dir. */
  private readonly slimMarkerPath: string
  /** Written once `migrateSidebarVisibility` has run on this data dir. */
  private readonly visibilityMarkerPath: string
  private readonly sidebarProjectOrderPath: string
  private legacyMessagesByChatId = new Map<string, TranscriptEntry[]>()
  private legacySidebarProjectOrder: string[] = []
  private sidebarProjectOrder: string[] = []
  private snapshotHasLegacyMessages = false
  // A byte budget avoids eviction on every read when several chats stay open.
  private readonly transcriptCache = new Map<string, TranscriptEntry[]>()
  private static readonly TRANSCRIPT_CACHE_LIMIT = 256
  private static readonly TRANSCRIPT_CACHE_BYTES = 128 * 1024 * 1024
  private readonly transcriptBytes = new Map<string, number>()
  private readonly transcriptLoads = new Map<string, Promise<void>>()
  private queuedWrites = 0
  /**
   * Offsets into each chat's payload sidecar (`transcript-payloads.ts`).
   * Built on first payload read, evicted with the transcript cache.
   */
  private readonly payloadIndexes = new Map<string, TranscriptPayloadIndex>()
  /**
   * Fired after a turn reaches a terminal state — the same three events that
   * set `lastTurnEndedAt`. Deliberately distinct from `Agent.onStateChange`,
   * which fires per streamed token.
   */
  onTurnEnded?: (chatId: string) => void
  /**
   * Fired when a turn begins, so file tracking can snapshot the worktree before
   * the agent touches it. Paired with `onTurnEnded`.
   */
  onTurnStarted?: (chatId: string) => void

  constructor(dataDir = getDataDir(homedir()), private readonly diagnostics?: PerformanceLog) {
    this.dataDir = dataDir
    this.snapshotPath = path.join(this.dataDir, "snapshot.json")
    this.projectsLogPath = path.join(this.dataDir, "projects.jsonl")
    this.chatsLogPath = path.join(this.dataDir, "chats.jsonl")
    this.messagesLogPath = path.join(this.dataDir, "messages.jsonl")
    this.queuedMessagesLogPath = path.join(this.dataDir, "queued-messages.jsonl")
    this.turnsLogPath = path.join(this.dataDir, "turns.jsonl")
    this.schedulesLogPath = path.join(this.dataDir, "schedules.jsonl")
    this.transcriptsDir = path.join(this.dataDir, "transcripts")
    this.slimMarkerPath = path.join(this.dataDir, "transcripts-slim.json")
    this.visibilityMarkerPath = path.join(this.dataDir, "sidebar-visibility.json")
    this.sidebarProjectOrderPath = path.join(this.dataDir, SIDEBAR_PROJECT_ORDER_FILE)
  }

  private transcriptsDirReady = false

  private async ensureTranscriptsDir() {
    if (this.transcriptsDirReady) return
    await mkdir(this.transcriptsDir, { recursive: true })
    this.transcriptsDirReady = true
  }

  async initialize() {
    await mkdir(this.dataDir, { recursive: true })
    await this.ensureTranscriptsDir()
    await this.ensureFile(this.projectsLogPath)
    await this.ensureFile(this.chatsLogPath)
    await this.ensureFile(this.messagesLogPath)
    await this.ensureFile(this.queuedMessagesLogPath)
    await this.ensureFile(this.turnsLogPath)
    await this.ensureFile(this.schedulesLogPath)
    await this.loadSnapshot()
    await this.replayLogs()
    await this.hydrateChatMetadataFromTranscripts()
    await this.migrateSidebarVisibility()
    await this.loadSidebarProjectOrder()
    if (!(await this.hasLegacyTranscriptData()) && await this.shouldCompact()) {
      await this.compact()
    }
  }

  /**
   * Chat metadata derived from transcript entries (lastMessageAt, hasMessages,
   * message previews) is applied in memory on append and only persisted when a
   * snapshot compaction runs. Rebuild it from the transcript files on boot so
   * restarts between compactions don't regress it.
   *
   * Only the tail of each transcript is read, which is enough for the common
   * case and bounded regardless of how large a conversation grows — but a chat
   * whose last prompt sits behind megabytes of tool output has no prompt in
   * that window at all. Those chats used to come back with no `lastMessageAt`
   * and vanish from every recency-driven sidebar section despite having a full
   * conversation; the fallback below dates them by their newest entry instead.
   * Chats messaged from now on carry the real timestamp in the log
   * (`recordLastMessageAt`) and never reach it.
   */
  private async hydrateChatMetadataFromTranscripts() {
    const chats = [...this.state.chatsById.values()].filter((chat) => !chat.deletedAt)
    await Promise.all(chats.map(async (chat) => {
      try {
        const file = Bun.file(this.transcriptPath(chat.id))
        if (!(await file.exists())) return
        const start = Math.max(0, file.size - TRANSCRIPT_METADATA_TAIL_BYTES)
        const text = await file.slice(start).text()
        const lines = text.split("\n")
        if (start > 0) {
          // The slice may begin mid-line; drop the partial first line.
          lines.shift()
        }
        let newestEntryAt: number | null = null
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const entry = JSON.parse(line) as TranscriptEntry
            this.applyMessageMetadata(chat.id, entry)
            if (typeof entry.createdAt === "number") {
              newestEntryAt = Math.max(newestEntryAt ?? 0, entry.createdAt)
            }
          } catch {
            // Skip partial or corrupt lines (e.g. an append cut off by a crash).
          }
        }
        // Approximate, and deliberately last: it dates the chat by the agent's
        // final entry rather than by the user's prompt, which is wrong by a
        // turn's length but right about when the chat was last alive. Only
        // reached when nothing better exists — a prompt in the tail or a
        // logged stamp both leave `lastMessageAt` already set.
        if (chat.lastMessageAt == null && newestEntryAt != null) {
          chat.lastMessageAt = newestEntryAt
        }
      } catch {
        // Metadata hydration is best-effort; the transcript itself is untouched.
      }
    }))
  }

  private async ensureFile(filePath: string) {
    const file = Bun.file(filePath)
    if (!(await file.exists())) {
      await Bun.write(filePath, "")
    }
  }

  private async clearStorage() {
    if (this.storageReset) return
    this.storageReset = true
    this.resetState()
    this.clearLegacyTranscriptState()
    await Promise.all([
      Bun.write(this.snapshotPath, ""),
      Bun.write(this.projectsLogPath, ""),
      Bun.write(this.chatsLogPath, ""),
      Bun.write(this.messagesLogPath, ""),
      Bun.write(this.queuedMessagesLogPath, ""),
      Bun.write(this.turnsLogPath, ""),
      Bun.write(this.schedulesLogPath, ""),
    ])
  }

  private async loadSnapshot() {
    const file = Bun.file(this.snapshotPath)
    if (!(await file.exists())) return

    try {
      const text = await file.text()
      if (!text.trim()) return
      const parsed = JSON.parse(text) as SnapshotFile
      if (parsed.v !== STORE_VERSION) {
        console.warn(`${LOG_PREFIX} Resetting local chat history for store version ${STORE_VERSION}`)
        await this.clearStorage()
        return
      }
      for (const project of parsed.projects) {
        this.state.projectsById.set(project.id, { ...project })
        this.state.projectIdsByPath.set(project.localPath, project.id)
      }
      for (const chat of parsed.chats) {
        const { touchedPaths, ...rest } = chat
        this.state.chatsById.set(chat.id, {
          ...rest,
          // A snapshot from before `tracksUnread` can hold a mark on a sub-chat.
          unread: (chat.unread ?? false) && tracksUnread(chat),
          readAnchor: chat.readAnchor ?? null,
          pendingForkSessionToken: chat.pendingForkSessionToken ?? null,
          // Snapshots written before base blobs carry bare paths; they keep
          // their old "any dirty match counts" reading rather than being
          // guessed a base that could expire them wrongly.
          ...(chat.touchedFiles ?? touchedPaths
            ? { touchedFiles: mergeTouchedFiles(
                touchedPaths?.map((filePath) => ({ path: filePath })),
                chat.touchedFiles ?? []
              ) }
            : {}),
        })
      }
      this.legacySidebarProjectOrder = normalizeSidebarProjectOrder(parsed.sidebarProjectOrder)
      if (parsed.queuedMessages?.length) {
        for (const queuedSet of parsed.queuedMessages) {
          this.state.queuedMessagesByChatId.set(queuedSet.chatId, queuedSet.entries.map((entry) => ({
            ...entry,
            attachments: [...entry.attachments],
          })))
        }
      }
      for (const schedule of parsed.schedules ?? []) {
        this.state.schedulesById.set(schedule.id, { ...schedule })
      }
      if (parsed.messages?.length) {
        this.snapshotHasLegacyMessages = true
        for (const messageSet of parsed.messages) {
          this.legacyMessagesByChatId.set(messageSet.chatId, cloneTranscriptEntries(messageSet.entries))
        }
      }
    } catch (error) {
      console.warn(`${LOG_PREFIX} Failed to load snapshot, resetting local history:`, error)
      await this.clearStorage()
    }
  }

  private resetState() {
    this.stateVersion += 1
    this.state.projectsById.clear()
    this.state.projectIdsByPath.clear()
    this.state.chatsById.clear()
    this.state.queuedMessagesByChatId.clear()
    this.state.schedulesById.clear()
    this.sidebarProjectOrder = []
    this.legacySidebarProjectOrder = []
    this.transcriptCache.clear()
    this.transcriptBytes.clear()
    this.payloadIndexes.clear()
  }

  private clearLegacyTranscriptState() {
    this.legacyMessagesByChatId.clear()
    this.snapshotHasLegacyMessages = false
  }

  private async loadSidebarProjectOrder() {
    const file = Bun.file(this.sidebarProjectOrderPath)
    if (await file.exists()) {
      try {
        const text = await file.text()
        if (!text.trim()) {
          this.sidebarProjectOrder = []
          return
        }
        this.sidebarProjectOrder = normalizeSidebarProjectOrder(JSON.parse(text))
      } catch (error) {
        console.warn(`${LOG_PREFIX} Failed to load ${SIDEBAR_PROJECT_ORDER_FILE}, ignoring saved order:`, error)
        this.sidebarProjectOrder = []
      }
      return
    }

    const legacySidebarProjectOrder = await this.loadLegacySidebarProjectOrder()
    this.sidebarProjectOrder = legacySidebarProjectOrder
    if (legacySidebarProjectOrder.length > 0) {
      await this.writeSidebarProjectOrderFile(legacySidebarProjectOrder)
    }
  }

  private async loadLegacySidebarProjectOrder() {
    const fromProjectsLog = await this.readLegacySidebarProjectOrderFromProjectsLog()
    if (fromProjectsLog.length > 0) {
      return fromProjectsLog
    }
    return [...this.legacySidebarProjectOrder]
  }

  private async readLegacySidebarProjectOrderFromProjectsLog() {
    const file = Bun.file(this.projectsLogPath)
    if (!(await file.exists())) return []

    const text = await file.text()
    if (!text.trim()) return []

    const lines = text.split("\n")
    let lastNonEmpty = -1
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (lines[index].trim()) {
        lastNonEmpty = index
        break
      }
    }

    let projectIds: string[] = []
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim()
      if (!line) continue
      try {
        const event = JSON.parse(line) as {
          v?: number
          type?: string
          projectIds?: unknown
        }
        if (event.v !== STORE_VERSION || event.type !== "sidebar_project_order_set") {
          continue
        }
        projectIds = normalizeSidebarProjectOrder(event.projectIds)
      } catch (error) {
        if (index === lastNonEmpty) {
          console.warn(`${LOG_PREFIX} Ignoring corrupt trailing line in ${path.basename(this.projectsLogPath)} while migrating sidebar order`)
          return projectIds
        }
        console.warn(`${LOG_PREFIX} Failed to migrate sidebar order from ${path.basename(this.projectsLogPath)}:`, error)
        return []
      }
    }

    return projectIds
  }

  private async writeSidebarProjectOrderFile(projectIds: string[]) {
    await mkdir(this.dataDir, { recursive: true })
    await writeFile(this.sidebarProjectOrderPath, `${JSON.stringify(projectIds, null, 2)}\n`, "utf8")
  }

  private async replayLogs() {
    if (this.storageReset) return
    const replayEvents = [
      ...await this.loadReplayEvents(this.projectsLogPath, 0),
      ...await this.loadReplayEvents(this.chatsLogPath, 1),
      ...await this.loadReplayEvents(this.messagesLogPath, 2),
      ...await this.loadReplayEvents(this.queuedMessagesLogPath, 3),
      ...await this.loadReplayEvents(this.turnsLogPath, 4),
      ...await this.loadReplayEvents(this.schedulesLogPath, 5),
    ]
    if (this.storageReset) return

    replayEvents
      .sort((left, right) => (
        left.event.timestamp - right.event.timestamp
        || getReplayEventPriority(left.event) - getReplayEventPriority(right.event)
        || left.sourceIndex - right.sourceIndex
        || left.lineIndex - right.lineIndex
      ))
      .forEach(({ event }) => {
        this.applyEvent(event)
      })
  }

  private async loadReplayEvents(filePath: string, sourceIndex: number): Promise<ParsedReplayEvent[]> {
    const file = Bun.file(filePath)
    if (!(await file.exists())) return []
    const text = await file.text()
    if (!text.trim()) return []

    const parsedEvents: ParsedReplayEvent[] = []
    const lines = text.split("\n")
    let lastNonEmpty = -1
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (lines[index].trim()) {
        lastNonEmpty = index
        break
      }
    }

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim()
      if (!line) continue
      try {
        const event = JSON.parse(line) as Partial<StoreEvent>
        if (event.v !== STORE_VERSION) {
          console.warn(`${LOG_PREFIX} Resetting local history from incompatible event log`)
          await this.clearStorage()
          return []
        }
        if ((event as { type?: unknown }).type === "sidebar_project_order_set") {
          continue
        }
        parsedEvents.push({
          event: event as StoreEvent,
          sourceIndex,
          lineIndex: index,
        })
      } catch (error) {
        if (index === lastNonEmpty) {
          console.warn(`${LOG_PREFIX} Ignoring corrupt trailing line in ${path.basename(filePath)}`)
          return parsedEvents
        }
        console.warn(`${LOG_PREFIX} Failed to replay ${path.basename(filePath)}, resetting local history:`, error)
        await this.clearStorage()
        return []
      }
    }

    return parsedEvents
  }

  /**
   * Bumped on every change that can move a sidebar row: applied events,
   * project order, a reset, and transcript appends — the last only when they
   * moved something the sidebar can actually show (`sidebarVisibleSignature`).
   * Read models memoize on it, so a broadcast that changed nothing here skips
   * the derive entirely.
   */
  stateVersion = 0

  private applyEvent(event: StoreEvent) {
    this.stateVersion += 1
    switch (event.type) {
      case "project_opened": {
        const localPath = resolveLocalPath(event.localPath)
        const project = {
          id: event.projectId,
          localPath,
          title: event.title,
          createdAt: event.timestamp,
          updatedAt: event.timestamp,
        }
        this.state.projectsById.set(project.id, project)
        this.state.projectIdsByPath.set(localPath, project.id)
        break
      }
      case "project_removed": {
        const project = this.state.projectsById.get(event.projectId)
        if (!project) break
        project.deletedAt = event.timestamp
        project.updatedAt = event.timestamp
        this.state.projectIdsByPath.delete(project.localPath)
        break
      }
      case "project_sidebar_renamed": {
        const project = this.state.projectsById.get(event.projectId)
        if (!project) break
        if (event.title) {
          project.sidebarTitle = event.title
        } else {
          delete project.sidebarTitle
        }
        project.updatedAt = event.timestamp
        break
      }
      case "project_pin_set": {
        const project = this.state.projectsById.get(event.projectId)
        if (!project) break
        if (event.pinned) project.pinnedAt = event.pinnedAt ?? event.timestamp
        else delete project.pinnedAt
        project.updatedAt = event.timestamp
        break
      }
      case "chat_created": {
      const chat = {
          id: event.chatId,
          projectId: event.projectId,
          title: event.title,
          createdAt: event.timestamp,
          updatedAt: event.timestamp,
          unread: false,
          provider: null,
          planMode: false,
          autoPlan: false,
          sessionToken: null,
          pendingForkSessionToken: null,
          hasMessages: false,
          lastTurnOutcome: null,
          // Forks carry the source's turn-end timestamp on the create event
          // (they have no turn events of their own to replay).
          ...(event.lastTurnEndedAt != null ? { lastTurnEndedAt: event.lastTurnEndedAt } : {}),
          ...(event.parentChatId ? { parentChatId: event.parentChatId } : {}),
          ...(event.forkedFromChatId ? { forkedFromChatId: event.forkedFromChatId } : {}),
          ...(event.forkedFromChatId && event.forkedEntryCount != null ? { forkedEntryCount: event.forkedEntryCount } : {}),
          ...(event.createdByChatId ? { createdByChatId: event.createdByChatId } : {}),
          ...(event.delegator ? { delegator: true as const } : {}),
          ...(event.hidden ? { hidden: true as const } : {}),
          ...(event.remote ? { remote: event.remote } : {}),
          ...(event.peerMachine ? { peerMachine: event.peerMachine } : {}),
        }
        this.state.chatsById.set(chat.id, chat)
        break
      }
      case "chat_remote_set": {
        const chat = this.state.chatsById.get(event.chatId)
        // Only a chat made remote: this never turns a local chat into one.
        if (!chat?.remote) break
        chat.remote = event.remote
        break
      }
      case "chat_hidden_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        // Where the chat is shown, not activity in it: `updatedAt` stays put.
        if (event.hidden) chat.hidden = true
        else delete chat.hidden
        if (!tracksUnread(chat)) chat.unread = false
        break
      }
      case "chat_next_run_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        // A setting, not activity: `updatedAt` stays put so the sidebar does not reorder.
        if (event.nextRun) chat.nextRun = event.nextRun
        else delete chat.nextRun
        break
      }
      case "chat_delegator_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        // A setting, not activity: `updatedAt` stays put so the sidebar does not reorder.
        if (event.delegator) chat.delegator = true
        else delete chat.delegator
        break
      }
      case "chat_report_owed_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        // Bookkeeping between two chats, not activity in this one: `updatedAt`
        // stays put so the sidebar does not reorder.
        if (event.owed) {
          chat.reportOwed = true
          if (event.reportedThrough !== undefined) chat.reportedThrough = event.reportedThrough
          else if (event.scheduleId) chat.reportScheduleId = event.scheduleId
          else delete chat.reportScheduleId
        } else {
          delete chat.reportOwed
          delete chat.reportedThrough
          delete chat.reportScheduleId
        }
        break
      }
      case "chat_parent_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        // Like the report flag, a change between two chats: `updatedAt` stays put.
        if (event.parentChatId) chat.parentChatId = event.parentChatId
        else delete chat.parentChatId
        if (event.parentChatId && event.adopted) chat.adopted = true
        else delete chat.adopted
        if (!tracksUnread(chat)) chat.unread = false
        break
      }
      case "schedule_set": {
        this.state.schedulesById.set(event.schedule.id, { ...event.schedule })
        break
      }
      case "schedule_deleted": {
        this.state.schedulesById.delete(event.scheduleId)
        break
      }
      case "chat_pin_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        if (event.pinned) chat.pinnedAt = event.timestamp
        else delete chat.pinnedAt
        chat.updatedAt = event.timestamp
        break
      }
      case "chat_renamed": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.title = event.title
        chat.updatedAt = event.timestamp
        break
      }
      case "chat_deleted": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.deletedAt = event.timestamp
        chat.updatedAt = event.timestamp
        this.state.queuedMessagesByChatId.delete(event.chatId)
        break
      }
      case "chat_archived": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        delete chat.pinnedAt
        chat.archivedAt = event.timestamp
        chat.updatedAt = event.timestamp
        break
      }
      case "chat_unarchived": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        delete chat.archivedAt
        chat.updatedAt = event.timestamp
        break
      }
      case "chat_provider_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.provider = event.provider
        chat.updatedAt = event.timestamp
        break
      }
      case "chat_plan_mode_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.planMode = event.planMode
        chat.updatedAt = event.timestamp
        break
      }
      case "chat_auto_plan_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.autoPlan = event.autoPlan
        chat.updatedAt = event.timestamp
        break
      }
      case "chat_read_state_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.unread = event.unread && tracksUnread(chat)
        chat.updatedAt = event.timestamp
        break
      }
      case "chat_read_anchor_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.readAnchor = {
          messageId: event.messageId,
          atEnd: event.atEnd,
          updatedAt: event.timestamp,
          ...(event.transcriptWidth != null ? { transcriptWidth: event.transcriptWidth } : {}),
          ...(event.offsetFromMessage != null ? { offsetFromMessage: event.offsetFromMessage } : {}),
        }
        // Intentionally does not bump `updatedAt` — a scroll is not a chat
        // mutation, and bumping it would churn sidebar ordering/signatures.
        break
      }
      case "chat_last_message_at_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        // Exactly what `applyMessageMetadata` does for the prompt this event
        // stands in for, so a restart lands on the same state the live append
        // did — including `updatedAt`, which a user message legitimately moves.
        chat.lastMessageAt = Math.max(chat.lastMessageAt ?? 0, event.at)
        chat.hasMessages = true
        chat.updatedAt = Math.max(chat.updatedAt, event.at)
        break
      }
      case "chat_files_touched": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.touchedFiles = mergeTouchedFiles(chat.touchedFiles, readTouchedFiles(event))
        // Like the read anchor, this is bookkeeping about a chat rather than a
        // change to it — bumping `updatedAt` would churn sidebar ordering.
        break
      }
      case "chat_done_state_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        if (event.done) {
          chat.doneAt = event.timestamp
        } else {
          delete chat.doneAt
        }
        chat.updatedAt = event.timestamp
        break
      }
      case "message_appended": {
        this.applyMessageMetadata(event.chatId, event.entry)
        const existing = this.legacyMessagesByChatId.get(event.chatId) ?? []
        existing.push({ ...event.entry })
        this.legacyMessagesByChatId.set(event.chatId, existing)
        break
      }
      case "queued_message_enqueued": {
        const existing = this.state.queuedMessagesByChatId.get(event.chatId) ?? []
        existing.push({
          ...event.message,
          attachments: [...event.message.attachments],
        })
        this.state.queuedMessagesByChatId.set(event.chatId, existing)
        const chat = this.state.chatsById.get(event.chatId)
        if (chat) {
          chat.updatedAt = event.timestamp
        }
        break
      }
      case "queued_message_removed": {
        const existing = this.state.queuedMessagesByChatId.get(event.chatId) ?? []
        const next = existing.filter((entry) => entry.id !== event.queuedMessageId)
        if (next.length > 0) {
          this.state.queuedMessagesByChatId.set(event.chatId, next)
        } else {
          this.state.queuedMessagesByChatId.delete(event.chatId)
        }
        const chat = this.state.chatsById.get(event.chatId)
        if (chat) {
          chat.updatedAt = event.timestamp
        }
        break
      }
      case "turn_started": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.updatedAt = event.timestamp
        chat.lastTurnStartedAt = event.timestamp
        chat.turnCount = (chat.turnCount ?? 0) + 1
        // Kept from the previous turn when this one didn't name a model, so a
        // resumed background turn doesn't blank what the chat last ran with.
        if (event.model) chat.lastModel = event.model
        // A new turn means the user re-engaged, so the chat is no longer "done".
        delete chat.doneAt
        break
      }
      case "turn_finished": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.updatedAt = event.timestamp
        chat.unread = tracksUnread(chat)
        chat.lastTurnOutcome = "success"
        chat.lastTurnEndedAt = event.timestamp
        break
      }
      case "turn_failed": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.updatedAt = event.timestamp
        chat.unread = tracksUnread(chat)
        chat.lastTurnOutcome = "failed"
        chat.lastTurnEndedAt = event.timestamp
        break
      }
      case "turn_cancelled": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.updatedAt = event.timestamp
        chat.lastTurnOutcome = "cancelled"
        chat.lastTurnEndedAt = event.timestamp
        break
      }
      case "turn_resume_pending_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        if (event.pending) {
          chat.resumePending = true
        } else {
          delete chat.resumePending
        }
        if (event.pending && event.oom) {
          chat.resumeOom = event.oom
        } else {
          delete chat.resumeOom
        }
        break
      }
      case "turn_oom_recorded": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.lastOomAt = event.at
        break
      }
      case "session_token_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.sessionToken = event.sessionToken
        chat.updatedAt = event.timestamp
        break
      }
      case "pending_fork_session_token_set": {
        const chat = this.state.chatsById.get(event.chatId)
        if (!chat) break
        chat.pendingForkSessionToken = event.pendingForkSessionToken
        chat.pendingForkAt = event.pendingForkAt ?? null
        chat.updatedAt = event.timestamp
        break
      }
    }
  }

  /**
   * The part of a chat the sidebar snapshot can actually show.
   *
   * `applyMessageMetadata` touches seven fields, but the sidebar reads only
   * three: `hasMessages` (its archived-chat filter), `lastMessageAt` (sort key,
   * row field, recent/older bucket) and `lastAgentMessageAt` — the last one
   * quantized, so sub-15s movement is invisible on the wire. The previews and
   * `updatedAt` never reach the sidebar at all; the hover card fetches previews
   * through a separate command.
   */
  private sidebarVisibleSignature(chat: ChatRecord) {
    const activityBucket = chat.lastAgentMessageAt == null
      ? ""
      : Math.floor(chat.lastAgentMessageAt / SIDEBAR_ACTIVITY_RESOLUTION_MS)
    return `${chat.hasMessages}|${chat.lastMessageAt ?? ""}|${activityBucket}`
  }

  private applyMessageMetadata(chatId: string, entry: TranscriptEntry) {
    const chat = this.state.chatsById.get(chatId)
    if (!chat) {
      // No chat to compare against; keep the unconditional bump.
      this.stateVersion += 1
      return
    }
    // `stateVersion` has exactly one consumer: the sidebar memo key in
    // ws-router. Bumping it per appended entry made a streaming turn re-derive
    // the whole sidebar and stringify the whole snapshot many times a second,
    // only for the signature compare to drop the push as byte-identical.
    const sidebarBefore = this.sidebarVisibleSignature(chat)
    chat.hasMessages = true
    if (entry.kind === "user_prompt") {
      // Monotonic, like `lastAgentMessageAt` below and like the logged stamp
      // this mirrors (`recordLastMessageAt`), which only ever moves forward.
      // Assigning outright let two things walk it backwards: an out-of-order
      // append, and boot re-reading a fork's copied transcript, where the
      // inherited timestamp would lose to the older prompt inside the copy.
      chat.lastMessageAt = Math.max(chat.lastMessageAt ?? 0, entry.createdAt)
      if (!entry.hidden) {
        const preview = buildChatMessagePreview(entry.content)
        if (preview) chat.lastUserMessagePreview = preview
      }
    } else if (entry.kind === "assistant_text" && !entry.hidden && !entry.parentToolUseId) {
      // A subagent's text is not the reply; the main agent's next text is.
      const preview = buildChatMessagePreview(entry.text)
      if (preview) {
        chat.lastAgentMessagePreview = preview
        // Stamped so a reader can tell whether the preview answers the latest
        // prompt or the one before it. `lastAgentMessageAt` can't: it advances
        // on tool calls too, so it moves while the text is still stale.
        chat.lastAgentMessagePreviewAt = entry.createdAt
      }
    }
    if (isAgentAuthoredEntry(entry)) {
      // Hidden entries count: this is "when did the agent last do something",
      // not "what can we show" — same split as lastMessageAt vs its preview.
      chat.lastAgentMessageAt = Math.max(chat.lastAgentMessageAt ?? 0, entry.createdAt)
    }
    chat.updatedAt = Math.max(chat.updatedAt, entry.createdAt)
    if (this.sidebarVisibleSignature(chat) !== sidebarBefore) {
      this.stateVersion += 1
    }
  }

  private enqueueWrite(run: () => Promise<void>) {
    const queuedAt = performance.now()
    this.queuedWrites += 1
    const write = this.writeChain.then(async () => {
      this.diagnostics?.record("store_queue_wait_ms", performance.now() - queuedAt)
      try {
        await run()
      } finally {
        this.queuedWrites -= 1
      }
    })
    // The caller receives its error. Later writes still get their own attempt.
    this.writeChain = write.catch(() => { this.diagnostics?.record("store_write_errors") })
    return write
  }

  getResourceCounts() {
    return {
      transcriptCaches: this.transcriptCache.size,
      transcriptCacheEstimatedBytes: [...this.transcriptBytes.values()].reduce((sum, size) => sum + size, 0),
      transcriptCacheEntries: [...this.transcriptCache.values()].reduce((sum, entries) => sum + entries.length, 0),
      transcriptLoads: this.transcriptLoads.size,
      payloadIndexes: this.payloadIndexes.size,
      storeQueuedWrites: this.queuedWrites,
    }
  }

  /** Reads share the write queue so a partial append cannot enter the cache. */
  prepareTranscript(chatId: string): Promise<void> {
    if (this.transcriptCache.has(chatId)) return Promise.resolve()
    const pending = this.transcriptLoads.get(chatId)
    if (pending) return pending
    const load = this.enqueueWrite(async () => { await this.loadTranscriptAsync(chatId) })
      .finally(() => { this.transcriptLoads.delete(chatId) })
    this.transcriptLoads.set(chatId, load)
    return load
  }

  private async loadTranscriptAsync(chatId: string) {
    if (this.transcriptCache.has(chatId)) return
    const started = performance.now()
    const legacy = this.legacyMessagesByChatId.get(chatId)
    if (legacy) {
      this.setCachedTranscript(chatId, cloneTranscriptEntries(legacy))
      return
    }
    let text: string
    try {
      text = await readFile(this.transcriptPath(chatId), "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      text = ""
    }
    const entries: TranscriptEntry[] = []
    let start = 0
    let sliceStarted = performance.now()
    while (start < text.length) {
      const newline = text.indexOf("\n", start)
      const end = newline === -1 ? text.length : newline
      const line = text.slice(start, end).trim()
      if (line) entries.push(JSON.parse(line) as TranscriptEntry)
      start = end + 1
      if (performance.now() - sliceStarted >= 4) {
        await new Promise<void>(resolve => setImmediate(resolve))
        sliceStarted = performance.now()
      }
    }
    this.setCachedTranscript(chatId, entries, text.length * 2 + entries.length * 512)
    this.diagnostics?.record("transcript_async_load_ms", performance.now() - started)
    this.diagnostics?.record("transcript_disk_bytes", text.length)
  }

  getRollingTranscriptWindowStart(chatId: string, currentStart: number, assistantMessages: number) {
    const entries = this.getTranscriptEntries(chatId)
    const start = findTranscriptWindowStart(entries, {
      endExclusive: entries.length,
      assistantMessages: assistantMessages * 2,
    })
    return Math.max(currentStart, start)
  }

  getTranscriptLength(chatId: string) {
    return this.getTranscriptEntries(chatId).length
  }

  private append<TEvent extends StoreEvent>(filePath: string, event: TEvent) {
    const payload = `${JSON.stringify(event)}\n`
    const write = this.enqueueWrite(async () => {
      await appendFile(filePath, payload, "utf8")
      this.applyEvent(event)
    })
    return write
  }

  private transcriptPath(chatId: string) {
    return path.join(this.transcriptsDir, `${chatId}.jsonl`)
  }

  private payloadSidecarPath(chatId: string) {
    return path.join(this.transcriptsDir, `${chatId}.payloads.jsonl`)
  }

  private getPayloadIndex(chatId: string) {
    const cached = this.payloadIndexes.get(chatId)
    if (cached) return cached
    while (this.payloadIndexes.size >= 16) {
      const oldest = this.payloadIndexes.keys().next().value
      if (oldest === undefined) break
      this.payloadIndexes.delete(oldest)
    }
    const index = new TranscriptPayloadIndex(this.payloadSidecarPath(chatId))
    this.payloadIndexes.set(chatId, index)
    return index
  }

  /**
   * Whether a result belongs to a tool that renders inline and so keeps its
   * content in the header. The call is almost always the previous entry or
   * close to it, so the backward scan ends fast.
   */
  private isInlineResult(chatId: string, toolId: string) {
    return INLINE_TOOL_KINDS.has(this.getToolKind(chatId, toolId) ?? "")
  }

  private getToolKind(chatId: string, toolId: string) {
    const entries = this.getTranscriptEntries(chatId)
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!
      if (entry.kind === "tool_call" && entry.tool.toolId === toolId) {
        return entry.tool.toolKind
      }
    }
    return undefined
  }

  private dropTranscriptCaches(chatId: string) {
    this.transcriptCache.delete(chatId)
    this.transcriptBytes.delete(chatId)
    this.payloadIndexes.delete(chatId)
  }

  /** Transcript, payload sidecar and media of a chat that is gone for good. */
  private async removeTranscriptFiles(chatId: string) {
    await rm(this.transcriptPath(chatId), { force: true })
    await rm(this.payloadSidecarPath(chatId), { force: true })
    await removeTranscriptMedia(this.dataDir, chatId)
    this.dropTranscriptCaches(chatId)
  }

  /** Absolute path of a chat's JSONL transcript (may not exist yet for a fresh chat). */
  getTranscriptPath(chatId: string) {
    return this.transcriptPath(chatId)
  }

  /**
   * Absolute path of the file behind a transcript media URL, or null when
   * the URL is not one of ours or names a chat this store does not have.
   */
  resolveTranscriptMediaPath(url: string) {
    const parsed = parseTranscriptMediaUrl(url)
    if (!parsed || !this.state.chatsById.has(parsed.chatId)) return null
    return path.join(getTranscriptMediaDir(this.dataDir, parsed.chatId), parsed.name)
  }

  private hasSlimMarker() {
    if (!existsSync(this.slimMarkerPath)) return false
    try {
      const marker = JSON.parse(readFileSyncImmediate(this.slimMarkerPath, "utf8")) as { version?: number }
      return marker.version === SLIM_SWEEP_VERSION
    } catch {
      return false
    }
  }

  /**
   * Every entry for a chat as the transcript file holds it, which is header
   * form: tool bodies live in the payload sidecar and are merged back only by
   * `getEntriesById` and `getMessages`. Loads from disk on miss. Callers must
   * not mutate.
   */
  private getTranscriptEntries(chatId: string): TranscriptEntry[] {
    const cached = this.transcriptCache.get(chatId)
    if (cached) {
      // Refresh LRU recency.
      this.transcriptCache.delete(chatId)
      this.transcriptCache.set(chatId, cached)
      return cached
    }

    const legacyEntries = this.legacyMessagesByChatId.get(chatId)
    const entries = legacyEntries ? cloneTranscriptEntries(legacyEntries) : this.loadTranscriptFromDisk(chatId)
    this.setCachedTranscript(chatId, entries)
    return entries
  }

  private setCachedTranscript(chatId: string, entries: TranscriptEntry[], estimatedBytes?: number) {
    this.transcriptCache.delete(chatId)
    this.transcriptCache.set(chatId, entries)
    this.transcriptBytes.set(chatId, estimatedBytes ?? JSON.stringify(entries).length * 2 + entries.length * 512)
    this.trimTranscriptCache(chatId)
  }

  private trimTranscriptCache(keepChatId: string) {
    let bytes = [...this.transcriptBytes.values()].reduce((sum, size) => sum + size, 0)
    for (const oldest of this.transcriptCache.keys()) {
      if (this.transcriptCache.size <= EventStore.TRANSCRIPT_CACHE_LIMIT && bytes <= EventStore.TRANSCRIPT_CACHE_BYTES) break
      // One large transcript must remain usable until its reader finishes.
      if (oldest === keepChatId) continue
      bytes -= this.transcriptBytes.get(oldest) ?? 0
      this.dropTranscriptCaches(oldest)
      this.diagnostics?.record("transcript_cache_evictions")
    }
  }

  private loadTranscriptFromDisk(chatId: string) {
    const transcriptPath = this.transcriptPath(chatId)
    if (!existsSync(transcriptPath)) {
      return []
    }

    const started = performance.now()
    const text = readFileSyncImmediate(transcriptPath, "utf8")
    if (!text.trim()) return []

    const entries: TranscriptEntry[] = []
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim()
      if (!line) continue
      entries.push(JSON.parse(line) as TranscriptEntry)
    }
    this.diagnostics?.record("transcript_sync_load_ms", performance.now() - started)
    return entries
  }

  async openProject(localPath: string, title?: string) {
    const normalized = resolveLocalPath(localPath)
    const existingId = this.state.projectIdsByPath.get(normalized)
    if (existingId) {
      const existing = this.state.projectsById.get(existingId)
      if (existing && !existing.deletedAt) {
        return existing
      }
    }

    const hiddenProject = [...this.state.projectsById.values()]
      .find((project) => project.localPath === normalized && project.deletedAt)
    const projectId = hiddenProject?.id ?? crypto.randomUUID()
    const event: ProjectEvent = {
      v: STORE_VERSION,
      type: "project_opened",
      timestamp: Date.now(),
      projectId,
      localPath: normalized,
      title: title?.trim() || path.basename(normalized) || normalized,
    }
    await this.append(this.projectsLogPath, event)
    return this.state.projectsById.get(projectId)!
  }

  async removeProject(projectId: string) {
    const project = this.getProject(projectId)
    if (!project) {
      throw new Error("Project not found")
    }

    const event: ProjectEvent = {
      v: STORE_VERSION,
      type: "project_removed",
      timestamp: Date.now(),
      projectId,
    }
    await this.append(this.projectsLogPath, event)
  }

  async renameProjectSidebarTitle(projectId: string, title: string) {
    const trimmed = title.trim()
    const project = this.getProject(projectId)
    if (!project) {
      throw new Error("Project not found")
    }
    const nextTitle = trimmed || null
    if ((project.sidebarTitle ?? null) === nextTitle) return

    const event: ProjectEvent = {
      v: STORE_VERSION,
      type: "project_sidebar_renamed",
      timestamp: Date.now(),
      projectId,
      title: nextTitle,
    }
    await this.append(this.projectsLogPath, event)
  }

  /**
   * Pins a project in the Channels view, or unpins it. `pinnedAt` back-dates
   * the pin, for one carried over from a device that kept its own.
   */
  async setProjectPinned(projectId: string, pinned: boolean, pinnedAt?: number) {
    const project = this.getProject(projectId)
    if (!project) {
      throw new Error("Project not found")
    }
    if (Boolean(project.pinnedAt) === pinned) return

    const event: ProjectEvent = {
      v: STORE_VERSION,
      type: "project_pin_set",
      timestamp: Date.now(),
      projectId,
      pinned,
      ...(pinned && pinnedAt !== undefined ? { pinnedAt } : {}),
    }
    await this.append(this.projectsLogPath, event)
  }

  async setSidebarProjectOrder(projectIds: string[]) {
    this.stateVersion += 1
    const validProjectIds = projectIds.filter((projectId) => {
      const project = this.state.projectsById.get(projectId)
      return Boolean(project && !project.deletedAt)
    })

    const uniqueProjectIds = [...new Set(validProjectIds)]
    const current = this.sidebarProjectOrder
    if (
      uniqueProjectIds.length === current.length
      && uniqueProjectIds.every((projectId, index) => current[index] === projectId)
    ) {
      return
    }

    const write = this.enqueueWrite(async () => {
      await this.writeSidebarProjectOrderFile(uniqueProjectIds)
      this.sidebarProjectOrder = [...uniqueProjectIds]
    })
    return write
  }

  async createChat(
    projectId: string,
    lineage?: { parentChatId?: string; createdByChatId?: string },
    options?: { delegator?: boolean; chatId?: string; hidden?: boolean; remote?: ChatRemote; peerMachine?: string },
  ) {
    const project = this.state.projectsById.get(projectId)
    if (!project || project.deletedAt) {
      throw new Error("Project not found")
    }
    // The web client names a chat it starts, so it can be on the chat's page
    // before this answers. The id becomes file names (the transcript, its
    // payloads, its media folder), so nothing but a UUID is taken. A deleted
    // chat still holds its id.
    if (options?.chatId !== undefined) {
      if (!CLIENT_CHAT_ID_PATTERN.test(options.chatId)) throw new Error("Invalid chat id")
      if (this.state.chatsById.has(options.chatId)) throw new Error("Chat already exists")
    }
    const chatId = options?.chatId ?? crypto.randomUUID()
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_created",
      timestamp: Date.now(),
      chatId,
      projectId,
      title: "New Chat",
      ...(lineage?.parentChatId ? { parentChatId: lineage.parentChatId } : {}),
      ...(lineage?.createdByChatId ? { createdByChatId: lineage.createdByChatId } : {}),
      ...(options?.delegator ? { delegator: true } : {}),
      // A chat started under another is shown with it unless told otherwise.
      ...((options?.hidden ?? Boolean(lineage?.parentChatId)) ? { hidden: true } : {}),
      ...(options?.remote ? { remote: options.remote } : {}),
      ...(options?.peerMachine ? { peerMachine: options.peerMachine } : {}),
    }
    await this.append(this.chatsLogPath, event)
    return this.state.chatsById.get(chatId)!
  }

  /**
   * Copy a chat into a new one that resumes the same native session.
   *
   * `atLastCompletedTurn` trims the copied transcript to the last settled turn.
   * That is how a chat with a turn in flight is forked: the fork starts from a
   * conversation whose tool calls all have their results, and the source keeps
   * running undisturbed.
   */
  async forkChat(
    sourceChatId: string,
    options?: { atLastCompletedTurn?: boolean; parentChatId?: string; createdByChatId?: string; hidden?: boolean; chatId?: string },
  ) {
    const sourceChat = this.requireChat(sourceChatId)
    const sourceSessionToken = sourceChat.sessionToken ?? sourceChat.pendingForkSessionToken ?? null
    if (!sourceChat.provider || !sourceSessionToken) {
      throw new Error("Chat cannot be forked")
    }

    // Resolved before anything is written: a mid-turn fork of a chat whose
    // first turn is still running has no settled branch point, and refusing
    // here means it leaves no half-built chat behind.
    const allEntries = this.getMessages(sourceChatId)
    const branchPoint = options?.atLastCompletedTurn
      ? findLastCompletedTurnEnd(allEntries)
      : allEntries.length
    if (branchPoint === 0 && allEntries.length > 0) {
      throw new Error("Chat has no completed turn to fork from yet")
    }
    const droppedRunningTurn = branchPoint < allEntries.length

    // A fork of an idle chat inherits these from the source record — same
    // conversation, so the same counts and previews. A fork taken mid-turn left
    // that turn behind, so its numbers come from the copied transcript instead.
    const inherited = droppedRunningTurn
      ? {
          turnCount: Math.max(0, (sourceChat.turnCount ?? 0) - 1),
          ...summarizeForkedTranscript(allEntries.slice(0, branchPoint)),
        }
      : {
          turnCount: sourceChat.turnCount,
          lastUserMessagePreview: sourceChat.lastUserMessagePreview,
          lastAgentMessagePreview: sourceChat.lastAgentMessagePreview,
          lastAgentMessagePreviewAt: sourceChat.lastAgentMessagePreviewAt,
          lastAgentMessageAt: sourceChat.lastAgentMessageAt,
        }

    const chatId = options?.chatId ?? crypto.randomUUID()
    const createdAt = Date.now()
    const createEvent: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_created",
      timestamp: createdAt,
      chatId,
      projectId: sourceChat.projectId,
      title: getForkedChatTitle(sourceChat.title),
      // A fork inherits the conversation, so it inherits its recency too: with
      // no turn events of its own it would otherwise read as brand new and sort
      // by creation time alone.
      ...(sourceChat.lastTurnEndedAt != null ? { lastTurnEndedAt: sourceChat.lastTurnEndedAt } : {}),
      forkedFromChatId: sourceChatId,
      // Where the copied history ends, for the "Forked from" line the fork's
      // transcript draws there (`forkEntryCount`).
      forkedEntryCount: branchPoint,
      // A delegator's fork is a delegator: the same conversation under the
      // same system prompt, so the fork's first turn reads the source's cache.
      ...(sourceChat.delegator ? { delegator: true as const } : {}),
      ...(options?.parentChatId ? { parentChatId: options.parentChatId } : {}),
      ...(options?.createdByChatId ? { createdByChatId: options.createdByChatId } : {}),
      // The source's visibility is not inherited: the fork is a new chat, and
      // where it is shown depends on who made it, as for `createChat`.
      ...((options?.hidden ?? Boolean(options?.parentChatId)) ? { hidden: true } : {}),
    }
    await this.append(this.chatsLogPath, createEvent)
    // The fork carries the same conversation, so it carries the same claim on
    // the files that conversation changed — it stays in Relevant alongside its
    // source rather than starting with an empty touched set.
    // Base blobs come along too, so a fork of a chat whose work is already
    // committed inherits a settled claim rather than a live one.
    if (sourceChat.touchedFiles?.length) {
      await this.recordFilesTouched(chatId, sourceChat.touchedFiles)
    }
    await this.setChatProvider(chatId, sourceChat.provider)
    await this.setPlanMode(chatId, sourceChat.planMode)
    await this.setAutoPlan(chatId, sourceChat.autoPlan)
    await this.setPendingForkSessionToken(chatId, sourceSessionToken, forkPointOf(sourceChat.provider, allEntries.slice(0, branchPoint)))

    // The fork gets its own copy of any images, and its entries point at
    // that copy, so deleting the source later does not blank its screenshots.
    const sourceEntries = allEntries
      .slice(0, branchPoint)
      .map((entry) => retargetEntryMediaUrls(entry, sourceChatId, chatId))
    if (sourceEntries.length > 0) {
      const transcriptPath = this.transcriptPath(chatId)
      const payload = sourceEntries.map((entry) => JSON.stringify(entry)).join("\n")
      const write = this.enqueueWrite(async () => {
        await this.ensureTranscriptsDir()
        await copyTranscriptMedia(this.dataDir, sourceChatId, chatId)
        // `getMessages` merged the payloads back in, so the fork's transcript
        // is whole on disk; its first slim sweep or append leaves it that way
        // until a rewrite, and every reader accepts both forms.
        await writeFile(transcriptPath, `${payload}\n`, "utf8")
        const chat = this.state.chatsById.get(chatId)
        if (chat) {
          chat.hasMessages = true
          chat.updatedAt = Math.max(chat.updatedAt, createdAt)
          // The fork's conversation *is* the source's, so it inherits its turns
          // too — a fork of a twenty-turn chat has twenty turns behind it, and
          // starting the count from zero would read as a fresh chat.
          if (inherited.turnCount) chat.turnCount = inherited.turnCount
          if (inherited.lastUserMessagePreview) chat.lastUserMessagePreview = inherited.lastUserMessagePreview
          if (inherited.lastAgentMessagePreview) {
            chat.lastAgentMessagePreview = inherited.lastAgentMessagePreview
            chat.lastAgentMessagePreviewAt = inherited.lastAgentMessagePreviewAt
          }
          // Same transcript, so the same last-agent-activity timestamp a
          // reload would derive from it.
          if (inherited.lastAgentMessageAt != null) {
            chat.lastAgentMessageAt = Math.max(chat.lastAgentMessageAt ?? 0, inherited.lastAgentMessageAt)
          }
        }
        this.setCachedTranscript(chatId, cloneTranscriptEntries(sourceEntries))
      })
      await write
      // The fork inherits the copied conversation's recency: without a
      // `lastMessageAt` it reads as an empty draft and stays hidden from every
      // recency-driven sidebar section until its first new message. Set by the
      // event rather than in the block above, so it survives the restart —
      // this transcript is a copy, so rehydrating it hits the same tail limit
      // the source's did, and would otherwise date the fork by whatever prompt
      // happens to sit inside the window.
      await this.recordLastMessageAt(chatId, sourceEntries[sourceEntries.length - 1]?.createdAt)
    }

    return this.state.chatsById.get(chatId)!
  }

  async renameChat(chatId: string, title: string) {
    const trimmed = title.trim()
    if (!trimmed) return
    const chat = this.requireChat(chatId)
    if (chat.title === trimmed) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_renamed",
      timestamp: Date.now(),
      chatId,
      title: trimmed,
    }
    await this.append(this.chatsLogPath, event)
  }

  async deleteChat(chatId: string) {
    this.requireChat(chatId)
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_deleted",
      timestamp: Date.now(),
      chatId,
    }
    await this.append(this.chatsLogPath, event)
  }

  async setChatPinned(chatId: string, pinned: boolean) {
    const chat = this.requireChat(chatId)
    if (chat.deletedAt || chat.archivedAt || Boolean(chat.pinnedAt) === pinned) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_pin_set",
      timestamp: Date.now(),
      chatId,
      pinned,
    }
    await this.append(this.chatsLogPath, event)
  }

  async archiveChat(chatId: string) {
    this.requireChat(chatId)
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_archived",
      timestamp: Date.now(),
      chatId,
    }
    await this.append(this.chatsLogPath, event)
  }

  async unarchiveChat(chatId: string) {
    this.requireChat(chatId)
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_unarchived",
      timestamp: Date.now(),
      chatId,
    }
    await this.append(this.chatsLogPath, event)
  }

  async pruneStaleEmptyChats(args?: {
    now?: number
    maxAgeMs?: number
    activeChatIds?: Iterable<string>
    protectedChatIds?: Iterable<string>
  }) {
    const now = args?.now ?? Date.now()
    const maxAgeMs = args?.maxAgeMs ?? STALE_EMPTY_CHAT_MAX_AGE_MS
    const protectedChatIds = new Set([
      ...(args?.activeChatIds ?? []),
      ...(args?.protectedChatIds ?? []),
    ])
    const prunedChatIds: string[] = []

    for (const chat of this.state.chatsById.values()) {
      if (chat.deletedAt || chat.archivedAt || chat.pinnedAt || protectedChatIds.has(chat.id)) continue
      if (now - chat.createdAt < maxAgeMs) continue
      if (chat.hasMessages) continue
      // Peek without inserting into the transcript cache — the prune sweep
      // must not evict actively streaming chats.
      const entries = this.transcriptCache.get(chat.id)
        ?? this.legacyMessagesByChatId.get(chat.id)
        ?? this.loadTranscriptFromDisk(chat.id)
      if (entries.length > 0) {
        chat.hasMessages = true
        continue
      }

      const event: ChatEvent = {
        v: STORE_VERSION,
        type: "chat_deleted",
        timestamp: now,
        chatId: chat.id,
      }
      await this.append(this.chatsLogPath, event)

      await this.removeTranscriptFiles(chat.id)

      prunedChatIds.push(chat.id)
    }

    return prunedChatIds
  }

  /**
   * The most recent activity across all live chats — the reference point the
   * staleness sweeps measure against. Anchoring to the user's own activity
   * (never the wall clock) means an idle month away moves nothing: chats only
   * become "stale" relative to newer work, not relative to time passing.
   */
  private latestChatActivityAt(): number | null {
    let latest: number | null = null
    for (const chat of this.state.chatsById.values()) {
      if (chat.deletedAt) continue
      const at = chat.lastMessageAt ?? chat.createdAt
      if (latest == null || at > latest) latest = at
    }
    return latest
  }

  /**
   * Garbage-collects long-idle chats by archiving (not deleting) them: any
   * chat whose last activity is more than `maxAgeMs` behind the user's latest
   * chat activity and that isn't already archived/deleted, protected, or
   * empty. Empty stale chats are left for pruneStaleEmptyChats to
   * hard-delete. Sending a message unarchives, so this is non-destructive
   * housekeeping.
   */
  async autoArchiveStaleChats(args?: {
    now?: number
    maxAgeMs?: number
    activeChatIds?: Iterable<string>
    protectedChatIds?: Iterable<string>
  }) {
    const now = args?.now ?? Date.now()
    const maxAgeMs = args?.maxAgeMs ?? STALE_CHAT_AUTO_ARCHIVE_MAX_AGE_MS
    // min() guards against clock skew pushing a chat timestamp into the future.
    const reference = Math.min(now, this.latestChatActivityAt() ?? now)
    const protectedChatIds = new Set([
      ...(args?.activeChatIds ?? []),
      ...(args?.protectedChatIds ?? []),
    ])
    const archivedChatIds: string[] = []

    for (const chat of this.state.chatsById.values()) {
      if (chat.deletedAt || chat.archivedAt || chat.pinnedAt || protectedChatIds.has(chat.id)) continue
      // Empty chats are the prune sweep's job (hard delete), not ours.
      if (!chat.hasMessages && chat.lastMessageAt == null) continue
      const lastActivityAt = chat.lastMessageAt ?? chat.createdAt
      if (reference - lastActivityAt < maxAgeMs) continue

      const event: ChatEvent = {
        v: STORE_VERSION,
        type: "chat_archived",
        timestamp: now,
        chatId: chat.id,
      }
      await this.append(this.chatsLogPath, event)
      archivedChatIds.push(chat.id)
    }

    return archivedChatIds
  }

  /**
   * Hard-deletes long-idle chats — archived or not — whose last activity is
   * more than `maxAgeMs` behind the user's latest chat activity, reclaiming
   * their transcript files. The end of the lifecycle after auto-archive;
   * protected (active/draft) chats are spared.
   */
  async deleteStaleChats(args?: {
    now?: number
    maxAgeMs?: number
    activeChatIds?: Iterable<string>
    protectedChatIds?: Iterable<string>
  }) {
    const now = args?.now ?? Date.now()
    const maxAgeMs = args?.maxAgeMs ?? STALE_CHAT_DELETE_MAX_AGE_MS
    // min() guards against clock skew pushing a chat timestamp into the future.
    const reference = Math.min(now, this.latestChatActivityAt() ?? now)
    const protectedChatIds = new Set([
      ...(args?.activeChatIds ?? []),
      ...(args?.protectedChatIds ?? []),
    ])
    const deletedChatIds: string[] = []

    for (const chat of this.state.chatsById.values()) {
      if (chat.deletedAt || chat.pinnedAt || protectedChatIds.has(chat.id)) continue
      const lastActivityAt = chat.lastMessageAt ?? chat.createdAt
      if (reference - lastActivityAt < maxAgeMs) continue

      const event: ChatEvent = {
        v: STORE_VERSION,
        type: "chat_deleted",
        timestamp: now,
        chatId: chat.id,
      }
      await this.append(this.chatsLogPath, event)

      await this.removeTranscriptFiles(chat.id)

      deletedChatIds.push(chat.id)
    }

    return deletedChatIds
  }

  async setChatProvider(chatId: string, provider: AgentProvider) {
    const chat = this.requireChat(chatId)
    if (chat.provider === provider) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_provider_set",
      timestamp: Date.now(),
      chatId,
      provider,
    }
    await this.append(this.chatsLogPath, event)
  }

  async setPlanMode(chatId: string, planMode: boolean) {
    const chat = this.requireChat(chatId)
    if (chat.planMode === planMode) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_plan_mode_set",
      timestamp: Date.now(),
      chatId,
      planMode,
    }
    await this.append(this.chatsLogPath, event)
  }

  async setAutoPlan(chatId: string, autoPlan: boolean) {
    const chat = this.requireChat(chatId)
    if (chat.autoPlan === autoPlan) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_auto_plan_set",
      timestamp: Date.now(),
      chatId,
      autoPlan,
    }
    await this.append(this.chatsLogPath, event)
  }

  async setChatReadState(chatId: string, unread: boolean) {
    const chat = this.requireChat(chatId)
    if (chat.unread === unread) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_read_state_set",
      timestamp: Date.now(),
      chatId,
      unread,
    }
    await this.append(this.chatsLogPath, event)
  }

  async setChatDoneState(chatId: string, done: boolean) {
    const chat = this.requireChat(chatId)
    if (Boolean(chat.doneAt) === done) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_done_state_set",
      timestamp: Date.now(),
      chatId,
      done,
    }
    await this.append(this.chatsLogPath, event)
  }

  /**
   * Marks whether a sub-chat still owes its parent a report. See
   * `ChatRecord.reportOwed`. `scheduleId` arms it for a schedule's run
   * (`ChatRecord.reportScheduleId`); arming without it, on a chat that owes
   * one for a schedule, makes the report the parent's own.
   */
  async setReportOwed(chatId: string, owed: boolean, options?: { scheduleId?: string }) {
    const chat = this.requireChat(chatId)
    const scheduleId = owed ? options?.scheduleId : undefined
    if (Boolean(chat.reportOwed) === owed && chat.reportScheduleId === scheduleId) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_report_owed_set",
      timestamp: Date.now(),
      chatId,
      owed,
      ...(scheduleId ? { scheduleId } : {}),
    }
    await this.append(this.chatsLogPath, event)
  }

  /** Makes a chat a delegator, or an ordinary chat again. See `ChatRecord.delegator`. */
  async setChatDelegator(chatId: string, delegator: boolean) {
    const chat = this.requireChat(chatId)
    if (Boolean(chat.delegator) === delegator) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_delegator_set",
      timestamp: Date.now(),
      chatId,
      delegator,
    }
    await this.append(this.chatsLogPath, event)
  }

  /**
   * Records that the parent has this sub-chat's reply up to the turn that
   * ended at `through`, and is still owed what comes after. See
   * `ChatRecord.reportedThrough`.
   */
  async setReportedThrough(chatId: string, through: number) {
    const chat = this.requireChat(chatId)
    if (chat.reportOwed && chat.reportedThrough === through) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_report_owed_set",
      timestamp: Date.now(),
      chatId,
      owed: true,
      reportedThrough: through,
    }
    await this.append(this.chatsLogPath, event)
  }

  /**
   * Moves a chat under another parent, or under none. `adopted` says whether
   * the parent took the chat on or started it. See `ChatRecord.adopted`.
   */
  async setChatParent(chatId: string, parent: { parentChatId: string; adopted: boolean } | null) {
    const chat = this.requireChat(chatId)
    const adopted = Boolean(parent?.adopted)
    if ((chat.parentChatId ?? null) === (parent?.parentChatId ?? null) && Boolean(chat.adopted) === adopted) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_parent_set",
      timestamp: Date.now(),
      chatId,
      parentChatId: parent?.parentChatId ?? null,
      adopted,
    }
    await this.append(this.chatsLogPath, event)
  }

  /** Lists a chat, or leaves it out of the lists. See `ChatRecord.hidden`. */
  async setChatHidden(chatId: string, hidden: boolean) {
    const chat = this.requireChat(chatId)
    if (Boolean(chat.hidden) === hidden) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_hidden_set",
      timestamp: Date.now(),
      chatId,
      hidden,
    }
    await this.append(this.chatsLogPath, event)
  }

  /** New run settings for a chat on another machine, for its next turn there. See `ChatRecord.remote`. */
  async setChatRemote(chatId: string, remote: ChatRemote) {
    const chat = this.requireChat(chatId)
    if (!chat.remote) throw new Error("Chat does not run on another machine")
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_remote_set",
      timestamp: Date.now(),
      chatId,
      remote,
    }
    await this.append(this.chatsLogPath, event)
  }

  /** Stages run settings for a chat's next turn, or clears them. See `ChatNextRun`. */
  async setChatNextRun(chatId: string, nextRun: ChatNextRun | null) {
    const chat = this.requireChat(chatId)
    if (!chat.nextRun && !nextRun) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_next_run_set",
      timestamp: Date.now(),
      chatId,
      nextRun,
    }
    await this.append(this.chatsLogPath, event)
  }

  /**
   * Writes `ChatRecord.hidden` for the chats made before it was stored, from
   * the rule that decided it until then: a chat is hidden when it has a parent
   * that started it rather than adopted it. Every chat starts listed, so only
   * those get an event.
   *
   * Runs once per data dir, recorded by a marker file written after the
   * events. A boot cut short between the two runs it again, which changes
   * nothing: each event is skipped when the chat already holds its value.
   */
  private async migrateSidebarVisibility() {
    if (existsSync(this.visibilityMarkerPath)) return
    for (const chat of this.state.chatsById.values()) {
      if (chat.deletedAt || chat.parentChatId == null || chat.adopted) continue
      await this.setChatHidden(chat.id, true)
    }
    await writeFile(this.visibilityMarkerPath, `${JSON.stringify({ version: 1, completedAt: Date.now() })}\n`, "utf8")
  }

  /** Creates the schedule, or replaces the one with the same id. */
  async setSchedule(schedule: ChatSchedule) {
    const event: ScheduleEvent = {
      v: STORE_VERSION,
      type: "schedule_set",
      timestamp: Date.now(),
      schedule,
    }
    await this.append(this.schedulesLogPath, event)
    return this.state.schedulesById.get(schedule.id)!
  }

  async deleteSchedule(scheduleId: string) {
    if (!this.state.schedulesById.has(scheduleId)) {
      throw new Error("Schedule not found")
    }
    const event: ScheduleEvent = {
      v: STORE_VERSION,
      type: "schedule_deleted",
      timestamp: Date.now(),
      scheduleId,
    }
    await this.append(this.schedulesLogPath, event)
  }

  getSchedule(scheduleId: string) {
    const schedule = this.state.schedulesById.get(scheduleId)
    return schedule ? { ...schedule } : null
  }

  listSchedules() {
    return [...this.state.schedulesById.values()]
      .map((schedule) => ({ ...schedule }))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * Persist where the user left off reading. Called on a throttle from the
   * client as it scrolls, so the no-op guard below matters — it is the only
   * write rate-limit in the store.
   */
  async setChatReadAnchor(
    chatId: string,
    messageId: string,
    atEnd: boolean,
    layout?: { transcriptWidth?: number; offsetFromMessage?: number }
  ) {
    const chat = this.requireChat(chatId)
    // Scrolling within one message changes only the offset, so that has to
    // count as a change or the position would stick to wherever the message
    // first came into view.
    if (
      chat.readAnchor?.messageId === messageId
      && chat.readAnchor.atEnd === atEnd
      && chat.readAnchor.offsetFromMessage === layout?.offsetFromMessage
      && chat.readAnchor.transcriptWidth === layout?.transcriptWidth
    ) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_read_anchor_set",
      timestamp: Date.now(),
      chatId,
      messageId,
      atEnd,
      ...(layout?.transcriptWidth != null ? { transcriptWidth: layout.transcriptWidth } : {}),
      ...(layout?.offsetFromMessage != null ? { offsetFromMessage: layout.offsetFromMessage } : {}),
    }
    await this.append(this.chatsLogPath, event)
  }

  /**
   * Resolve a chat's stored read anchor against the current transcript.
   * Returns null when nothing is stored or the anchored message no longer
   * exists (deleted, or compacted away), so the client can fall back.
   *
   * `distanceFromEnd` lets the client widen its subscription window in one
   * round trip when the anchor sits outside the default recent page.
   */
  getChatReadAnchor(chatId: string): ResolvedChatReadAnchor | null {
    const chat = this.requireChat(chatId)
    const anchor = chat.readAnchor
    if (!anchor) return null

    const entries = this.getTranscriptEntries(chatId)
    if (!entries.some((entry) => entry._id === anchor.messageId)) return null

    return {
      messageId: anchor.messageId,
      atEnd: anchor.atEnd,
      ...(anchor.transcriptWidth != null ? { transcriptWidth: anchor.transcriptWidth } : {}),
      ...(anchor.offsetFromMessage != null ? { offsetFromMessage: anchor.offsetFromMessage } : {}),
    }
  }

  /**
   * Where a socket's window on this chat should start when it opens: the
   * last `assistantMessages` assistant texts, widened to reach the stored
   * read anchor so restoring a position never lands outside the window.
   */
  getInitialTranscriptWindowStart(chatId: string, assistantMessages: number): number {
    const entries = this.getTranscriptEntries(chatId)
    const anchor = this.getChatReadAnchor(chatId)
    const anchorIndex = anchor && !anchor.atEnd
      ? entries.findIndex((entry) => entry._id === anchor.messageId)
      : -1
    return findTranscriptWindowStart(entries, {
      endExclusive: entries.length,
      assistantMessages,
      ...(anchorIndex >= 0 ? { mustIncludeIndex: anchorIndex } : {}),
    })
  }

  /**
   * A window start further back than `currentStart`: one more window of
   * assistant messages, or far enough to include `untilMessageId`, or 0 for
   * everything. Never moves forward; a target already inside the window
   * leaves it alone.
   */
  widenTranscriptWindowStart(
    chatId: string,
    currentStart: number,
    options: { assistantMessages: number; untilMessageId?: string; all?: boolean }
  ): number {
    if (options.all) return 0
    const entries = this.getTranscriptEntries(chatId)
    const start = Math.max(0, Math.min(currentStart, entries.length))
    if (options.untilMessageId !== undefined) {
      const index = entries.findIndex((entry) => entry._id === options.untilMessageId)
      if (index < 0 || index >= start) return start
      return findTranscriptWindowStart(entries, {
        endExclusive: start,
        assistantMessages: options.assistantMessages,
        mustIncludeIndex: index,
      })
    }
    return findTranscriptWindowStart(entries, { endExclusive: start, assistantMessages: options.assistantMessages })
  }

  /**
   * `_id` of the entry at an absolute index, or null when the index is out of
   * range or sits before the loaded window.
   *
   * Deliberately refuses to widen the window to answer: this exists to check a
   * client's cached position, and a cache that reaches further back than the
   * server is holding is not worth a full transcript read to validate — the
   * caller just sends a full window instead.
   */
  getEntryIdAt(chatId: string, index: number): string | null {
    if (index < 0) return null
    return this.transcriptCache.get(chatId)?.[index]?._id ?? null
  }

  /**
   * Entries by id, with their payloads intact.
   *
   * Backs the tool-payload fetch: snapshots ship tool calls and results without
   * their unbounded fields, and a row that gets opened asks for the real thing.
   * Batched because expanding a tool group asks for every member at once.
   * `debugRaw` is stripped as everywhere else on the wire — the raw JSON view
   * has its own request for that.
   *
   * Ids that no longer exist are simply absent from the result.
   */
  getEntriesById(chatId: string, entryIds: string[]): TranscriptEntry[] {
    this.requireChat(chatId)
    if (entryIds.length === 0) return []
    const wanted = new Set(entryIds)
    const found: TranscriptEntry[] = []
    let index: TranscriptPayloadIndex | null = null
    for (const entry of this.getTranscriptEntries(chatId)) {
      if (!wanted.has(entry._id)) continue
      const { debugRaw, ...rest } = entry
      // Only headers marked `trimmed` have a sidecar line; anything else
      // (an inline kind, or a transcript written before the sidecar) is
      // already whole.
      const payload = rest.trimmed ? (index ??= this.getPayloadIndex(chatId)).read(rest._id) : null
      found.push(mergeTranscriptPayload(rest as TranscriptEntry, payload ?? undefined))
      if (found.length === wanted.size) break
    }
    return found
  }

  /**
   * The raw provider payload for one entry, or null if the entry is gone or
   * never carried one. Snapshots strip `debugRaw`; this backs the raw JSON
   * debug view, which is opened rarely enough that a full transcript read is
   * an acceptable cost.
   */
  getEntryDebugRaw(chatId: string, entryId: string): string | null {
    this.requireChat(chatId)
    const entries = this.getTranscriptEntries(chatId)
    return entries.find((entry) => entry._id === entryId)?.debugRaw ?? null
  }

  async appendMessage(chatId: string, entry: TranscriptEntry) {
    this.requireChat(chatId)
    // A user prompt is the only entry that moves `lastMessageAt`, so stamping
    // it here costs one log line per prompt rather than one per entry — and it
    // has to be logged, because boot only re-derives this from the transcript's
    // last 256 KB. See `recordLastMessageAt`.
    if (entry.kind === "user_prompt") {
      await this.recordLastMessageAt(chatId, entry.createdAt)
    }
    const transcriptPath = this.transcriptPath(chatId)
    const write = this.enqueueWrite(async () => {
      await this.ensureTranscriptsDir()
      // Bytes the header points at go to disk first (image files, then the
      // payload line), so a header on disk never names something missing.
      if (entry.kind === "tool_result" && !entry.trimmed) await this.loadTranscriptAsync(chatId)
      const stored = await this.withReplyFiles(chatId, await externalizeEntryImages(entry, { dataDir: this.dataDir, chatId }))
      const { header, payload } = splitTranscriptEntry(stored, (toolId) => this.isInlineResult(chatId, toolId))
      if (payload) {
        const line = serializeTranscriptPayload(payload)
        await appendFile(this.payloadSidecarPath(chatId), line, "utf8")
        this.payloadIndexes.get(chatId)?.noteAppended(payload._id, Buffer.byteLength(line, "utf8"))
      }
      const headerLine = `${JSON.stringify(header)}\n`
      await appendFile(transcriptPath, headerLine, "utf8")
      this.applyMessageMetadata(chatId, entry)
      // Deep clone via the already-serialized line: the cached entry is
      // byte-identical to what a cold disk read would produce, and callers
      // that keep mutating their entry can't alias into the cache.
      this.transcriptCache.get(chatId)?.push(JSON.parse(headerLine) as TranscriptEntry)
      if (this.transcriptCache.has(chatId)) {
        this.transcriptBytes.set(chatId, (this.transcriptBytes.get(chatId) ?? 0) + headerLine.length * 2 + 512)
        this.trimTranscriptCache(chatId)
      }
    })
    return write
  }

  /**
   * An agent's reply with copies of the local files it shows. Not for a chat
   * that runs on another machine: its paths are that machine's, and the copies
   * made there come with it.
   */
  private async withReplyFiles(chatId: string, entry: TranscriptEntry): Promise<TranscriptEntry> {
    if (entry.kind !== "assistant_text" || entry.files || entry.hidden || entry.parentToolUseId) return entry
    const chat = this.state.chatsById.get(chatId)
    const project = chat && !chat.remote ? this.state.projectsById.get(chat.projectId) : undefined
    if (!project) return entry
    const files = await copyReplyFiles(entry.text, { chatId, dataDir: this.dataDir, projectRoot: project.localPath })
    return files.length > 0 ? { ...entry, files } : entry
  }

  async enqueueMessage(chatId: string, message: Omit<QueuedChatMessage, "id" | "createdAt"> & Partial<Pick<QueuedChatMessage, "id" | "createdAt">>) {
    this.requireChat(chatId)
    const queuedMessage: QueuedChatMessage = {
      id: message.id ?? crypto.randomUUID(),
      content: message.content,
      attachments: [...(message.attachments ?? [])],
      createdAt: message.createdAt ?? Date.now(),
      provider: message.provider,
      model: message.model,
      modelOptions: message.modelOptions,
      ...(message.effort ? { effort: message.effort } : {}),
      planMode: message.planMode,
      autoPlan: message.autoPlan,
      ...(message.source ? { source: message.source } : {}),
    }
    const event: QueuedMessageEvent = {
      v: STORE_VERSION,
      type: "queued_message_enqueued",
      timestamp: queuedMessage.createdAt,
      chatId,
      message: queuedMessage,
    }
    await this.append(this.queuedMessagesLogPath, event)
    return queuedMessage
  }

  async removeQueuedMessage(chatId: string, queuedMessageId: string) {
    this.requireChat(chatId)
    const existing = this.getQueuedMessages(chatId)
    if (!existing.some((entry) => entry.id === queuedMessageId)) {
      throw new Error("Queued message not found")
    }
    const event: QueuedMessageEvent = {
      v: STORE_VERSION,
      type: "queued_message_removed",
      timestamp: Date.now(),
      chatId,
      queuedMessageId,
    }
    await this.append(this.queuedMessagesLogPath, event)
  }

  /** `model` is what this turn runs with; omitted where the caller has none to name. */
  async recordTurnStarted(chatId: string, model?: string) {
    this.requireChat(chatId)
    const event: TurnEvent = {
      v: STORE_VERSION,
      type: "turn_started",
      timestamp: Date.now(),
      chatId,
      ...(model ? { model } : {}),
    }
    await this.append(this.turnsLogPath, event)
    this.onTurnStarted?.(chatId)
  }

  /**
   * Persists when the user last messaged a chat.
   *
   * Every recency-driven sidebar section keys off `lastMessageAt` — the date
   * buckets, Relevant and the palette's recents all drop a chat that hasn't
   * got one — while the value itself used to live only in memory and in
   * whatever snapshot happened to be written since. Between compactions a
   * restart re-derived it by scanning each transcript's tail, which silently
   * fails for exactly the chats that worked hardest: one long agentic turn can
   * push the last prompt megabytes behind the tail window, and the chat comes
   * back invisible despite having a full conversation in it.
   *
   * Only ever moves forward, and only writes when it actually moves, so
   * replaying a prompt (or a fork inheriting one) adds nothing to the log.
   */
  async recordLastMessageAt(chatId: string, at: number | undefined) {
    if (at == null) return
    const chat = this.state.chatsById.get(chatId)
    if (!chat || (chat.lastMessageAt ?? 0) >= at) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_last_message_at_set",
      timestamp: Date.now(),
      chatId,
      at,
    }
    await this.append(this.chatsLogPath, event)
  }

  /** Records the files one turn changed; replay unions them into `touchedFiles`. */
  async recordFilesTouched(chatId: string, files: TouchedFile[]) {
    if (files.length === 0) return
    const chat = this.state.chatsById.get(chatId)
    if (!chat) return
    // Nothing new to learn — skip the append rather than growing the log with
    // a repeat of what we already know. A path whose base blob moved is *not* a
    // repeat: it means the path was committed between the two turns, and
    // recording the newer base is what keeps the claim honest. Neither is one
    // carrying line counts, which accumulate — dropping those would undercount
    // exactly the files a chat works on most.
    const known = new Map((chat.touchedFiles ?? []).map((file) => [file.path, file]))
    if (files.every((file) => {
      const previous = known.get(file.path)
      if (previous == null || previous.baseBlob !== file.baseBlob) return false
      return !file.additions && !file.deletions
    })) return
    const event: ChatEvent = {
      v: STORE_VERSION,
      type: "chat_files_touched",
      timestamp: Date.now(),
      chatId,
      files,
    }
    await this.append(this.chatsLogPath, event)
  }

  async recordTurnFinished(chatId: string) {
    this.requireChat(chatId)
    const event: TurnEvent = {
      v: STORE_VERSION,
      type: "turn_finished",
      timestamp: Date.now(),
      chatId,
    }
    await this.append(this.turnsLogPath, event)
    this.onTurnEnded?.(chatId)
  }

  async recordTurnFailed(chatId: string, error: string) {
    this.requireChat(chatId)
    const event: TurnEvent = {
      v: STORE_VERSION,
      type: "turn_failed",
      timestamp: Date.now(),
      chatId,
      error,
    }
    await this.append(this.turnsLogPath, event)
    this.onTurnEnded?.(chatId)
  }

  async recordTurnCancelled(chatId: string) {
    this.requireChat(chatId)
    const event: TurnEvent = {
      v: STORE_VERSION,
      type: "turn_cancelled",
      timestamp: Date.now(),
      chatId,
    }
    await this.append(this.turnsLogPath, event)
    this.onTurnEnded?.(chatId)
  }

  /**
   * Flag (or clear) a chat whose turn Kanna cut short by shutting down, so the
   * next process can pick it back up. Deliberately does not touch `updatedAt`:
   * it's bookkeeping about the process, not activity in the chat, and bumping
   * it would shuffle the sidebar on every boot.
   */
  async setTurnResumePending(chatId: string, pending: boolean, oom?: OomKill) {
    const chat = this.requireChat(chatId)
    if (Boolean(chat.resumePending) === pending && chat.resumeOom?.at === oom?.at) return
    const event: TurnEvent = {
      v: STORE_VERSION,
      type: "turn_resume_pending_set",
      timestamp: Date.now(),
      chatId,
      pending,
      ...(pending && oom ? { oom } : {}),
    }
    await this.append(this.turnsLogPath, event)
  }

  /**
   * Remember the out-of-memory kill a chat's turn is being resumed from, for
   * the repeat guard (`ChatRecord.lastOomAt`). Written before the resume
   * starts, like `resumePending` is cleared before it: a resume that dies
   * the same way must find the first kill already on record.
   */
  async recordTurnOom(chatId: string, at: number) {
    const chat = this.requireChat(chatId)
    if (chat.lastOomAt === at) return
    const event: TurnEvent = {
      v: STORE_VERSION,
      type: "turn_oom_recorded",
      timestamp: Date.now(),
      chatId,
      at,
    }
    await this.append(this.turnsLogPath, event)
  }

  async setSessionToken(chatId: string, sessionToken: string | null) {
    const chat = this.requireChat(chatId)
    if (chat.sessionToken === sessionToken) return
    const event: TurnEvent = {
      v: STORE_VERSION,
      type: "session_token_set",
      timestamp: Date.now(),
      chatId,
      sessionToken,
    }
    await this.append(this.turnsLogPath, event)
  }

  /** `pendingForkAt` is where the fork branches off that session (`ChatRecord.pendingForkAt`); cleared with the token. */
  async setPendingForkSessionToken(chatId: string, pendingForkSessionToken: string | null, pendingForkAt: string | null = null) {
    const chat = this.requireChat(chatId)
    const at = pendingForkSessionToken === null ? null : pendingForkAt
    if ((chat.pendingForkSessionToken ?? null) === pendingForkSessionToken && (chat.pendingForkAt ?? null) === at) return
    const event: TurnEvent = {
      v: STORE_VERSION,
      type: "pending_fork_session_token_set",
      timestamp: Date.now(),
      chatId,
      pendingForkSessionToken,
      ...(at !== null ? { pendingForkAt: at } : {}),
    }
    await this.append(this.turnsLogPath, event)
  }

  getProject(projectId: string) {
    const project = this.state.projectsById.get(projectId)
    if (!project || project.deletedAt) return null
    return project
  }

  requireChat(chatId: string) {
    const chat = this.state.chatsById.get(chatId)
    if (!chat || chat.deletedAt) {
      throw new Error("Chat not found")
    }
    return chat
  }

  getChat(chatId: string) {
    const chat = this.state.chatsById.get(chatId)
    if (!chat || chat.deletedAt) return null
    return chat
  }

  getSidebarProjectOrder() {
    return [...this.sidebarProjectOrder]
  }

  /**
   * The whole transcript with every tool body merged back in. This reads
   * the payload sidecar end to end, so it is for export, handoff and fork,
   * not for anything that runs per push.
   */
  getMessages(chatId: string) {
    const entries = this.getTranscriptEntries(chatId)
    if (!entries.some((entry) => entry.trimmed)) return cloneTranscriptEntries(entries)
    const payloads = readAllTranscriptPayloads(this.payloadSidecarPath(chatId))
    return entries.map((entry) => entry.trimmed
      ? mergeTranscriptPayload({ ...entry }, payloads.get(entry._id))
      : { ...entry })
  }

  /** Every chat's queue. */
  listQueuedMessages() {
    return [...this.state.queuedMessagesByChatId.values()].flat()
  }

  getQueuedMessages(chatId: string) {
    const entries = this.state.queuedMessagesByChatId.get(chatId) ?? []
    return entries.map((entry) => ({
      ...entry,
      attachments: [...entry.attachments],
    }))
  }

  getQueuedMessage(chatId: string, queuedMessageId: string) {
    return this.getQueuedMessages(chatId).find((entry) => entry.id === queuedMessageId) ?? null
  }

  /**
   * The whole transcript, reduced for the wire, plus the resolved read anchor.
   *
   * There is no window. Once consecutive tool calls collapse into single rows a
   * chat is a few hundred rows — the largest here is 1,096 — and with the tool
   * payloads trimmed the entire thing is smaller than one page of untrimmed
   * history used to be. Sending all of it means the client can render, search
   * and map the whole conversation without ever asking for more.
   *
   * The transcript file is already in header form, so the clone below only
   * has work to do on entries written before the payload sidecar existed.
   *
   * `startIndex` is always 0. It stays on the shape because streamed appends
   * are sent as slices positioned against it.
   */
  /**
   * The transcript as a client sees it, from `fromIndex` on.
   *
   * Cloning is per entry, so a push used to clone the whole chat and then
   * throw away everything before the window. Callers pass the earliest index
   * any subscriber holds. `startIndex` records where the clone begins so the
   * router can still slice per socket.
   */
  getClientTranscript(chatId: string, fromIndex = 0, options?: { status?: KannaStatus; foldsFrom?: number }) {
    const entries = this.getTranscriptEntries(chatId)
    const start = Math.max(0, Math.min(fromIndex, entries.length))
    return {
      messages: cloneTranscriptEntriesForClient(
        start === 0 ? entries : entries.slice(start),
        (toolId) => this.getToolKind(chatId, toolId),
      ),
      startIndex: start,
      readAnchor: this.getChatReadAnchor(chatId),
      outline: this.getTranscriptOutline(chatId, entries),
      ...this.forkEntryCountField(chatId, entries),
      // Only when asked with the chat's status, which says whether its
      // newest turn is over (server/turn-folds.ts). For the window the
      // client holds (`foldsFrom`), not for the slice cloned here: a streamed
      // push clones only the tail, and folds cut to the tail left out every
      // earlier turn's.
      ...(options?.status ? { turnFolds: this.turnFolds.get(entries, options.status, options.foldsFrom ?? start) } : {}),
    }
  }

  private readonly turnFolds = new TurnFoldCache()

  /**
   * On a fork, the index its own history starts at: the copied entries come
   * first, and the transcript draws "Forked from" after them.
   *
   * A fork records the count when it is made. One made before that did not,
   * and gets it from the clock instead: every copied entry was written before
   * the fork was created, and everything the fork wrote itself came after.
   */
  private forkEntryCountField(chatId: string, entries: TranscriptEntry[]): { forkEntryCount?: number } {
    const chat = this.state.chatsById.get(chatId)
    if (!chat?.forkedFromChatId) return {}
    if (chat.forkedEntryCount != null) return { forkEntryCount: Math.min(chat.forkedEntryCount, entries.length) }
    let count = 0
    while (count < entries.length && entries[count]!.createdAt < chat.createdAt) count += 1
    return { forkEntryCount: count }
  }

  /**
   * Outline per cached transcript, rebuilt only when a prompt was appended.
   * Keyed by the entries array, which appends grow in place and a reload
   * replaces, so a stale array can never serve a stale outline. Between
   * prompts only the appended tail is scanned.
   */
  private readonly outlineCache = new WeakMap<TranscriptEntry[], { length: number; outline: TranscriptOutlineEntry[] }>()

  private getTranscriptOutline(chatId: string, entries: TranscriptEntry[]): TranscriptOutlineEntry[] {
    const cached = this.outlineCache.get(entries)
    if (cached && cached.length <= entries.length) {
      let promptAppended = false
      for (let index = cached.length; index < entries.length; index += 1) {
        if (entries[index]!.kind === "user_prompt") {
          promptAppended = true
          break
        }
      }
      if (!promptAppended) {
        cached.length = entries.length
        return cached.outline
      }
    }
    const outline = buildTranscriptOutline(entries)
    this.outlineCache.set(entries, { length: entries.length, outline })
    return outline
  }

  listProjects() {
    return [...this.state.projectsById.values()].filter((project) => !project.deletedAt)
  }

  listChatsByProject(projectId: string) {
    return [...this.state.chatsById.values()]
      .filter((chat) => chat.projectId === projectId && !chat.deletedAt && !chat.archivedAt)
      .sort((a, b) => (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt))
  }

  async getLegacyTranscriptStats(): Promise<LegacyTranscriptStats> {
    const messagesLogSize = await Bun.file(this.messagesLogPath).size
    const sources: LegacyTranscriptStats["sources"] = []
    if (this.snapshotHasLegacyMessages) {
      sources.push("snapshot")
    }
    if (messagesLogSize > 0) {
      sources.push("messages_log")
    }

    let entryCount = 0
    for (const entries of this.legacyMessagesByChatId.values()) {
      entryCount += entries.length
    }

    return {
      hasLegacyData: sources.length > 0 || this.legacyMessagesByChatId.size > 0,
      sources,
      chatCount: this.legacyMessagesByChatId.size,
      entryCount,
    }
  }

  async hasLegacyTranscriptData() {
    return (await this.getLegacyTranscriptStats()).hasLegacyData
  }

  private createSnapshot(): SnapshotFile {
    return {
      v: STORE_VERSION,
      generatedAt: Date.now(),
      projects: this.listProjects().map((project) => ({ ...project })),
      chats: [...this.state.chatsById.values()]
        .filter((chat) => !chat.deletedAt)
        .map((chat) => ({ ...chat })),
      queuedMessages: [...this.state.queuedMessagesByChatId.entries()]
        .map(([chatId, entries]) => ({
          chatId,
          entries: entries.map((entry) => ({
            ...entry,
            attachments: [...entry.attachments],
          })),
        })),
      schedules: this.listSchedules(),
    }
  }

  async compact() {
    const snapshot = this.createSnapshot()
    await Bun.write(this.snapshotPath, JSON.stringify(snapshot, null, 2))
    await Promise.all([
      Bun.write(this.projectsLogPath, ""),
      Bun.write(this.chatsLogPath, ""),
      Bun.write(this.messagesLogPath, ""),
      Bun.write(this.queuedMessagesLogPath, ""),
      Bun.write(this.turnsLogPath, ""),
      Bun.write(this.schedulesLogPath, ""),
    ])
  }

  async migrateLegacyTranscripts(onProgress?: (message: string) => void) {
    const stats = await this.getLegacyTranscriptStats()
    if (!stats.hasLegacyData) return false

    const sourceSummary = stats.sources.map((source) => source === "messages_log" ? "messages.jsonl" : "snapshot.json").join(", ")
    onProgress?.(`${LOG_PREFIX} transcript migration detected: ${stats.chatCount} chats, ${stats.entryCount} entries from ${sourceSummary}`)

    const messageSets = [...this.legacyMessagesByChatId.entries()]
    onProgress?.(`${LOG_PREFIX} transcript migration: writing ${messageSets.length} per-chat transcript files`)

    await this.ensureTranscriptsDir()
    const logEveryChat = messageSets.length <= 10
    for (let index = 0; index < messageSets.length; index += 1) {
      const [chatId, entries] = messageSets[index]
      const transcriptPath = this.transcriptPath(chatId)
      const tempPath = `${transcriptPath}.tmp`
      const payload = entries.map((entry) => JSON.stringify(entry)).join("\n")
      await writeFile(tempPath, payload ? `${payload}\n` : "", "utf8")
      await rename(tempPath, transcriptPath)
      if (logEveryChat || (index + 1) % 25 === 0 || index === messageSets.length - 1) {
        onProgress?.(`${LOG_PREFIX} transcript migration: ${index + 1}/${messageSets.length} chats`)
      }
    }

    this.clearLegacyTranscriptState()
    await this.compact()
    this.transcriptCache.clear()
    this.transcriptBytes.clear()
    this.payloadIndexes.clear()
    onProgress?.(`${LOG_PREFIX} transcript migration complete`)
    return true
  }

  /**
   * Drop `debugRaw` from tool results and move inline images to disk, in
   * every transcript on disk. See `transcript-slim.ts` and
   * `transcript-media.ts` for what that buys.
   *
   * Runs once per data dir: a marker file records completion, and only
   * `force` repeats the sweep (the `slim-transcripts` CLI command). Each
   * rewrite is queued on the write chain, so an append to the same chat
   * waits for the rename rather than landing in the file being replaced.
   * A rewritten chat is dropped from the transcript cache; the next read
   * parses the slim file, which is the cheap read this exists to make.
   */
  async slimTranscripts(options?: { force?: boolean; onProgress?: (message: string) => void }) {
    const stats = { chats: 0, rewritten: 0, bytesBefore: 0, bytesAfter: 0 }
    if (!options?.force && this.hasSlimMarker()) return stats

    await this.ensureTranscriptsDir()
    const files = (await readdir(this.transcriptsDir))
      .filter((name) => name.endsWith(".jsonl") && !name.endsWith(".payloads.jsonl"))
    for (const name of files) {
      const chatId = name.slice(0, -".jsonl".length)
      const transcriptPath = path.join(this.transcriptsDir, name)
      stats.chats += 1
      const write = this.enqueueWrite(async () => {
        let result: Awaited<ReturnType<typeof slimTranscriptFile>>
        // Calls precede their results in a transcript, so this set is
        // complete by the time a result asks about its tool.
        const inlineToolIds = new Set<string>()
        const sidecarPath = this.payloadSidecarPath(chatId)
        try {
          result = await slimTranscriptFile(transcriptPath, async (entry) => {
            if (entry.kind === "tool_call" && INLINE_TOOL_KINDS.has(entry.tool.toolKind)) {
              inlineToolIds.add(entry.tool.toolId)
            }
            const stored = await externalizeEntryImages(entry, { dataDir: this.dataDir, chatId })
            const { header, payload } = splitTranscriptEntry(stored, (toolId) => inlineToolIds.has(toolId))
            // The payload line lands before the header file is renamed over,
            // same order as a live append.
            if (payload) await appendFile(sidecarPath, serializeTranscriptPayload(payload), "utf8")
            return header
          })
        } catch (error) {
          options?.onProgress?.(`${LOG_PREFIX} transcript slim: skipped ${name}: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
        stats.bytesBefore += result.bytesBefore
        stats.bytesAfter += result.bytesAfter
        if (!result.changed) return
        stats.rewritten += 1
        this.dropTranscriptCaches(chatId)
        options?.onProgress?.(
          `${LOG_PREFIX} transcript slim: ${name} ${formatMegabytes(result.bytesBefore)} → ${formatMegabytes(result.bytesAfter)}`
        )
      })
      await write
    }

    await writeFile(this.slimMarkerPath, `${JSON.stringify({ version: SLIM_SWEEP_VERSION, completedAt: Date.now() })}\n`, "utf8")
    if (stats.rewritten > 0) {
      options?.onProgress?.(
        `${LOG_PREFIX} transcript slim complete: ${stats.rewritten}/${stats.chats} chats rewritten, ${formatMegabytes(stats.bytesBefore)} → ${formatMegabytes(stats.bytesAfter)}`
      )
    }
    return stats
  }

  private async shouldCompact() {
    const sizes = await Promise.all([
      Bun.file(this.projectsLogPath).size,
      Bun.file(this.chatsLogPath).size,
      Bun.file(this.messagesLogPath).size,
      Bun.file(this.queuedMessagesLogPath).size,
      Bun.file(this.turnsLogPath).size,
      Bun.file(this.schedulesLogPath).size,
    ])
    return sizes.reduce((total, size) => total + size, 0) >= COMPACTION_THRESHOLD_BYTES
  }
}
