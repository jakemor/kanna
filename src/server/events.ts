import type { AgentProvider, ChatNextRun, ChatSchedule, ProjectSummary, QueuedChatMessage, TranscriptEntry } from "../shared/types"
import type { OomKill } from "./out-of-memory"

export interface ProjectRecord extends ProjectSummary {
  sidebarTitle?: string
  /**
   * When the project was pinned in the Channels view. Here, with the project,
   * so a pin made in one browser or in the iOS app is there in the others;
   * each used to keep its own.
   */
  pinnedAt?: number
  deletedAt?: number
}

export interface ChatReadAnchor {
  messageId: string
  atEnd: boolean
  updatedAt: number
  /**
   * Width of the transcript column when this was recorded.
   *
   * `offsetFromMessage` is only meaningful at the same width — a narrower
   * column rewraps text, so the same scroll position sits at a different
   * distance into the message. Absent on anchors written before this existed.
   */
  transcriptWidth?: number
  /**
   * How far below the anchored message's own top the reader was, in pixels.
   *
   * Deliberately relative rather than an absolute scroll position: rows that
   * have never been on screen stand in at an estimated height, so the absolute
   * coordinate space shifts as they render and an absolute offset restores to
   * the wrong place. A distance from the message survives that, and carries the
   * within-message position that pinning the message alone would lose.
   */
  offsetFromMessage?: number
}

/**
 * Where a delegated chat really runs, and what it was asked to run with: a
 * chat on another machine of the account (`peer-turn.ts`). `provider`,
 * `model` and `effort` are that machine's to check, so they are kept as the
 * agent gave them and never fitted to this machine's catalog.
 */
export interface ChatRemote {
  /** The worker's subdomain. */
  machine: string
  /** A project on the worker. */
  projectId: string
  delegator: boolean
  provider?: string
  model?: string
  effort?: string
  planMode?: boolean
}

export interface ChatRecord {
  id: string
  projectId: string
  title: string
  createdAt: number
  updatedAt: number
  deletedAt?: number
  archivedAt?: number
  pinnedAt?: number
  /** Set when the user marks the chat done (e.g. drags it to the board's Done column). Cleared when a new turn starts. */
  doneAt?: number
  /** Never set on a chat `tracksUnread` leaves out. */
  unread: boolean
  /**
   * Where the user last left off reading, anchored to a transcript entry `_id`
   * so it survives history paging and re-renders. `atEnd` means they were
   * parked at the bottom following the stream — restore should keep following
   * rather than pin to a message.
   */
  readAnchor?: ChatReadAnchor | null
  provider: AgentProvider | null
  planMode: boolean
  /** "Auto Plan": the harness keeps its EnterPlanMode tool. Claude only. */
  autoPlan: boolean
  sessionToken: string | null
  pendingForkSessionToken?: string | null
  /**
   * Where the fork branches off `pendingForkSessionToken`'s session: the
   * provider's id for the last thing it kept (a Claude message uuid, a Codex
   * turn id). Without it the provider copies the whole session as it is at the
   * fork's first turn, and turns the source ran since leak into the fork.
   */
  pendingForkAt?: string | null
  hasMessages?: boolean
  lastMessageAt?: number
  /**
   * When the most recent turn *started*. With `lastTurnEndedAt` this is how
   * long the last turn took; while a turn is running it's how long it has been
   * going. Absent on chats whose turns all predate the field.
   */
  lastTurnStartedAt?: number
  /**
   * Model id the most recent turn ran with (e.g. "opus", "gpt-5.3-codex").
   * Recorded per turn rather than per chat because the model is picked at send
   * time and can differ turn to turn — this is the one that actually ran, not
   * whatever the composer happens to be set to now.
   */
  lastModel?: string
  /** When the last turn ended (finished/failed/cancelled) — i.e. when the last agent response was received. */
  lastTurnEndedAt?: number
  /**
   * How many turns this chat has run, counted from `turn_started`.
   *
   * A running total rather than something derived on demand: the sidebar
   * snapshot is built from `StoreState` alone and never opens a transcript, and
   * counting prompts per chat per broadcast would mean reading every one.
   *
   * Safe to accumulate here precisely because these are *store* events —
   * compaction writes the total into the snapshot and truncates the log, so
   * replay only re-applies what came after it. The same counter kept in
   * `applyMessageMetadata` would double-count, since boot re-runs that over
   * each transcript's tail on top of an already-loaded snapshot.
   *
   * Absent on chats whose turns all predate the field — the card says nothing
   * rather than claiming zero.
   */
  turnCount?: number
  /**
   * When the agent last wrote to the transcript (assistant text, tool call, or
   * tool result). Advances mid-turn, unlike `lastTurnEndedAt` — the timestamp
   * a chat waiting on a plan or a permission prompt sorts by.
   */
  lastAgentMessageAt?: number
  lastUserMessagePreview?: string
  lastAgentMessagePreview?: string
  /**
   * When `lastAgentMessagePreview`'s entry was written — i.e. how old the
   * agent's last *words* are, as opposed to `lastAgentMessageAt`, which any
   * tool call advances. Compared against `lastMessageAt` to tell a reply to the
   * current prompt from one left over from the previous turn.
   */
  lastAgentMessagePreviewAt?: number
  lastTurnOutcome: "success" | "failed" | "cancelled" | null
  /**
   * Set when a turn was cut short because Kanna itself went down, and cleared
   * by the next boot's resume pass. A turn the *user* stopped never gets this,
   * which is the whole point: it's how the next process tells "this chat was
   * mid-task when we exited" from "this chat was stopped on purpose".
   *
   * Persisted rather than derived from `lastTurnStartedAt > lastTurnEndedAt`:
   * shutdown cancels the turn like any other cancel, so the timestamps alone
   * can't distinguish the two, and inferring it would make every chat killed
   * by an old `kill -9` resume out of nowhere on upgrade.
   */
  resumePending?: boolean
  /**
   * Set with `resumePending` when the shutdown came from the machine running
   * out of memory (`OutOfMemoryWatch.detectShutdownKill`), so the resume tells
   * the agent instead of only saying "carry on". Cleared with it.
   */
  resumeOom?: OomKill
  /**
   * The out-of-memory kill this chat's turn was last resumed from
   * (`OomKill.at`). Another kill soon after fails the turn instead of
   * resuming it again (`isRepeatOom`). Persisted, so the guard holds across
   * the restarts an OOM causes.
   */
  lastOomAt?: number
  /**
   * Files this chat has changed, unioned across its turns and measured by
   * diffing worktree snapshots at each turn boundary (see `TurnFileTracker`).
   * Intersected with the currently-dirty paths to decide whether a chat is
   * relevant to your uncommitted work.
   *
   * Last write wins per path: a later turn's base blob replaces an earlier
   * one's, so a chat that edits a file, has it committed, then edits it again
   * is measured against the newer commit rather than the one it started from.
   */
  touchedFiles?: TouchedFile[]
  /**
   * Legacy shape — paths with no base blob, written before commits could expire
   * a claim. Normalized into `touchedFiles` when an old snapshot loads and
   * never written again.
   */
  touchedPaths?: string[]
  /**
   * The chat whose agent started this one as a sub-chat. The link is what
   * makes it a sub-chat: its result goes back to the parent, the parent is
   * not done while it runs, and stopping the parent stops it.
   */
  parentChatId?: string
  /**
   * Set when the parent took this chat on with `send_message` (adopt) and did
   * not start it. The chat had a life of its own first, and keeps one: lists
   * of chats still show it, stopping the parent leaves it running, and it
   * holds the parent only while it owes it a report. Its result still goes to
   * the parent like any sub-chat's.
   */
  adopted?: true
  /**
   * Left out of every list of chats (the sidebar, the palette, a project's
   * page), and never unread (`tracksUnread`). Such a chat is shown with
   * its parent instead: the parent's task log and the card where it was
   * started. Never false; absent on a listed chat.
   *
   * Stored, not derived from the parent link, so an agent can list a chat it
   * still owns (`showInSidebar` on the chat tools). It is set when the chat is
   * created and when its parent changes, with defaults that keep the rule it
   * replaced: a chat an agent started under it is hidden, an adopted one is
   * not. `migrateSidebarVisibility` wrote it once for chats made before it.
   */
  hidden?: true
  /**
   * Set on a chat that coordinates work and hands it to other chats instead
   * of doing it. Its agent is told so in its session instructions
   * (`KANNA_DELEGATOR_INSTRUCTIONS`), and every chat it starts or messages
   * becomes its sub-chat (`ChatOrchestrator`). Otherwise an ordinary chat.
   */
  delegator?: true
  /** Settings an agent staged for the next turn (`update_chat`). See `ChatNextRun`. */
  nextRun?: ChatNextRun
  /**
   * Set on a chat whose work runs on another machine. It is an ordinary
   * sub-chat here, with a transcript and a report, but its turn is a peer
   * turn that forwards the prompt and mirrors the replies, not a local agent.
   * Set when the chat is made; a later message can change the run settings.
   */
  remote?: ChatRemote
  /**
   * Set on a link chat (`peer-handler.ts`): the subdomain of the machine it
   * stands for, whose chats start chats here. Kept apart from the title, which
   * the user can rename, so the client can always say which machine it is.
   */
  peerMachine?: string
  /** The chat this one was forked from. */
  forkedFromChatId?: string
  /**
   * On a fork: how many transcript entries were copied from the source, so
   * the copied history ends before this index. Absent on forks made before it
   * was recorded; `forkEntryCount` derives it for those.
   */
  forkedEntryCount?: number
  /** The chat whose agent created this one. Absent when a user did. */
  createdByChatId?: string
  /**
   * Set while the parent has not yet been told how this sub-chat's work ended.
   * Persisted so a result that lands across a restart is still delivered, and
   * cleared by the report.
   *
   * A report sent while the sub-chat still waits on work it handed off does
   * not clear it: the work has not ended, and the turn that work wakes owes
   * the parent a report too. `reportedThrough` keeps that from repeating.
   */
  reportOwed?: boolean
  /**
   * `lastTurnEndedAt` of the latest turn the parent has been told about while
   * `reportOwed` stayed set. Equal to the chat's own `lastTurnEndedAt` when
   * the parent has its latest reply and is waiting for the next.
   */
  reportedThrough?: number
  /**
   * Set with `reportOwed` when the turn owed is one a schedule started, not
   * one the parent asked for: the id of that schedule. The parent hears how
   * it ends but is not kept waiting on it (`ChatOrchestrator.holdsParent`).
   * A message from the parent while it is set makes the report its own again.
   */
  reportScheduleId?: string
}

/** One file a chat changed, and the committed content it changed it from. */
export interface TouchedFile {
  /** Repo-root-relative. */
  path: string
  /**
   * Blob sha this path held in `HEAD` when the touching turn started, or `null`
   * when it wasn't committed at all. The chat's claim on the path lives exactly
   * as long as `HEAD` still holds this blob: committing the path — by anyone,
   * including the chat itself — replaces it and retires the claim, so a chat
   * whose work has landed can't be dragged back into Relevant by someone else
   * dirtying the same file later.
   *
   * Absent means *unknown* (recorded before base blobs, or the lookup failed),
   * which keeps the old behaviour of flagging on a dirty-path match alone.
   */
  baseBlob?: string | null
  /**
   * Lines this chat wrote to this path, summed over every turn that changed it
   * — how much of the file is the chat's doing, not what the file currently
   * differs from `HEAD` by. A chat that added ten lines and then deleted them
   * reads as `+10 -10` rather than as nothing, which is the honest answer to
   * "what did this chat do here".
   *
   * Absent for binary files (numstat has no count for them) and for anything
   * recorded before turn-level counts existed.
   */
  additions?: number
  deletions?: number
}

export interface StoreState {
  projectsById: Map<string, ProjectRecord>
  projectIdsByPath: Map<string, string>
  chatsById: Map<string, ChatRecord>
  queuedMessagesByChatId: Map<string, QueuedChatMessage[]>
  schedulesById: Map<string, ChatSchedule>
}

export interface SnapshotFile {
  v: 2
  generatedAt: number
  projects: ProjectRecord[]
  chats: ChatRecord[]
  sidebarProjectOrder?: string[]
  queuedMessages?: Array<{ chatId: string; entries: QueuedChatMessage[] }>
  schedules?: ChatSchedule[]
  messages?: Array<{ chatId: string; entries: TranscriptEntry[] }>
}

export type ProjectEvent = {
  v: 2
  type: "project_opened"
  timestamp: number
  projectId: string
  localPath: string
  title: string
} | {
  v: 2
  type: "project_sidebar_renamed"
  timestamp: number
  projectId: string
  title: string | null
} | {
  v: 2
  type: "project_pin_set"
  timestamp: number
  projectId: string
  pinned: boolean
  /**
   * When it was pinned, where that is not when this was recorded: a pin
   * carried over from a device that had been keeping its own. Pinned
   * projects are listed in the order they were pinned, so the original time
   * is what puts it back in its place.
   */
  pinnedAt?: number
} | {
  v: 2
  type: "project_removed"
  timestamp: number
  projectId: string
}

export type ChatEvent =
  | {
      v: 2
      type: "chat_created"
      timestamp: number
      chatId: string
      projectId: string
      title: string
      /**
       * Forks only: the source chat's `lastTurnEndedAt`, carried over so the
       * fork inherits the conversation's recency in the sidebar. A fork has no
       * turn events of its own, so without this it would sort by creation time
       * as though the copied conversation never happened. Optional — absent on
       * every plain chat_created, including old logs.
       */
      lastTurnEndedAt?: number
      /** See the fields of the same names on `ChatRecord`. Absent on old logs. */
      parentChatId?: string
      forkedFromChatId?: string
      forkedEntryCount?: number
      createdByChatId?: string
      delegator?: boolean
      /** See `ChatRecord.hidden`. Absent on a listed chat, and on logs from before the field. */
      hidden?: boolean
      /** See `ChatRecord.remote`. */
      remote?: ChatRemote
      /** See `ChatRecord.peerMachine`. */
      peerMachine?: string
    }
  | {
      v: 2
      /** New run settings for a chat on another machine. See `ChatRecord.remote`. */
      type: "chat_remote_set"
      timestamp: number
      chatId: string
      remote: ChatRemote
    }
  | {
      v: 2
      /** Lists a chat, or leaves it out of the lists. See `ChatRecord.hidden`. */
      type: "chat_hidden_set"
      timestamp: number
      chatId: string
      hidden: boolean
    }
  | {
      v: 2
      /** Stages run settings for the chat's next turn, or clears them (`null`). See `ChatNextRun`. */
      type: "chat_next_run_set"
      timestamp: number
      chatId: string
      nextRun: ChatNextRun | null
    }
  | {
      v: 2
      /** Makes an existing chat a delegator, or an ordinary chat again. */
      type: "chat_delegator_set"
      timestamp: number
      chatId: string
      delegator: boolean
    }
  | {
      v: 2
      type: "chat_report_owed_set"
      timestamp: number
      chatId: string
      owed: boolean
      /** See `ChatRecord.reportedThrough`. Only with `owed: true`. Absent on old logs. */
      reportedThrough?: number
      /**
       * See `ChatRecord.reportScheduleId`. Read only on an `owed: true` event
       * without `reportedThrough`, which arms a report: present arms one for
       * that schedule's run, absent arms the parent's own.
       */
      scheduleId?: string
    }
  | {
      v: 2
      /**
       * The parent link changed after the chat was created. `null` leaves the
       * chat with no parent. `adopted` is false only when a failed adopt puts
       * back a parent that had started the chat.
       */
      type: "chat_parent_set"
      timestamp: number
      chatId: string
      parentChatId: string | null
      adopted: boolean
    }
  | {
      v: 2
      type: "chat_pin_set"
      timestamp: number
      chatId: string
      pinned: boolean
    }
  | {
      v: 2
      type: "chat_renamed"
      timestamp: number
      chatId: string
      title: string
    }
  | {
      v: 2
      type: "chat_deleted"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "chat_archived"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "chat_unarchived"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "chat_provider_set"
      timestamp: number
      chatId: string
      provider: AgentProvider
    }
  | {
      v: 2
      type: "chat_plan_mode_set"
      timestamp: number
      chatId: string
      planMode: boolean
    }
  | {
      v: 2
      type: "chat_auto_plan_set"
      timestamp: number
      chatId: string
      autoPlan: boolean
    }
  | {
      v: 2
      type: "chat_read_state_set"
      timestamp: number
      chatId: string
      unread: boolean
    }
  | {
      v: 2
      type: "chat_done_state_set"
      timestamp: number
      chatId: string
      done: boolean
    }
  | {
      v: 2
      type: "chat_read_anchor_set"
      timestamp: number
      chatId: string
      messageId: string
      atEnd: boolean
      /** See `ChatReadAnchor`. Optional — absent on pre-existing log lines. */
      transcriptWidth?: number
      offsetFromMessage?: number
    }
  | {
      v: 2
      type: "chat_last_message_at_set"
      timestamp: number
      chatId: string
      /**
       * When the user's newest message landed — `ChatRecord.lastMessageAt`.
       *
       * Logged rather than left to be re-derived from the transcript on boot:
       * the rehydration only reads each transcript's tail, so a chat whose last
       * prompt sits behind megabytes of tool output came back with no
       * timestamp at all and fell out of every recency-driven sidebar section.
       * One line per prompt, not per entry.
       */
      at: number
    }
  | {
      v: 2
      type: "chat_files_touched"
      timestamp: number
      chatId: string
      /** Files one turn changed; replay unions them into `ChatRecord.touchedFiles`. */
      files?: TouchedFile[]
      /** Legacy shape: paths with no base blob. Read on replay, never written. */
      paths?: string[]
    }

export type MessageEvent = {
  v: 2
  type: "message_appended"
  timestamp: number
  chatId: string
  entry: TranscriptEntry
}

export type QueuedMessageEvent =
  | {
      v: 2
      type: "queued_message_enqueued"
      timestamp: number
      chatId: string
      message: QueuedChatMessage
    }
  | {
      v: 2
      type: "queued_message_removed"
      timestamp: number
      chatId: string
      queuedMessageId: string
    }

export type TurnEvent =
  | {
      v: 2
      type: "turn_started"
      timestamp: number
      chatId: string
      /** Model this turn runs with. Optional — absent on every pre-existing log line. */
      model?: string
    }
  | {
      v: 2
      type: "turn_finished"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "turn_failed"
      timestamp: number
      chatId: string
      error: string
    }
  | {
      v: 2
      type: "turn_cancelled"
      timestamp: number
      chatId: string
    }
  | {
      v: 2
      type: "turn_resume_pending_set"
      timestamp: number
      chatId: string
      pending: boolean
      /** Absent in logs from before it existed. See `ChatRecord.resumeOom`. */
      oom?: OomKill
    }
  | {
      v: 2
      type: "turn_oom_recorded"
      timestamp: number
      chatId: string
      /** `OomKill.at`. See `ChatRecord.lastOomAt`. */
      at: number
    }
  | {
      v: 2
      type: "session_token_set"
      timestamp: number
      chatId: string
      sessionToken: string | null
    }
  | {
      v: 2
      type: "pending_fork_session_token_set"
      timestamp: number
      chatId: string
      pendingForkSessionToken: string | null
      /** Absent on events written before forks recorded where they branch. */
      pendingForkAt?: string | null
    }

export type ScheduleEvent =
  /** Create or replace. The whole record rides the event, so replay needs no merge rules. */
  | {
      v: 2
      type: "schedule_set"
      timestamp: number
      schedule: ChatSchedule
    }
  | {
      v: 2
      type: "schedule_deleted"
      timestamp: number
      scheduleId: string
    }

export type StoreEvent = ProjectEvent | ChatEvent | MessageEvent | QueuedMessageEvent | TurnEvent | ScheduleEvent

/**
 * Whether a chat can be unread at all. A sub-chat's reply goes to its parent
 * as a report, and the parent turns unread for it, so a mark on the sub-chat
 * too would tell the user the same thing twice. The exception is a chat the
 * user had before an agent adopted it: still listed, it is still theirs to
 * read. Hidden, it is shown with its parent like any sub-chat.
 *
 * Applied where `unread` is written (the store's reducer), so the mark is
 * never set rather than set and cleared: no read events, no `markRead`.
 * A chat that leaves the rule (a parent link dropped, an adopted chat listed
 * again) starts unmarked and turns unread from its next turn on.
 */
export function tracksUnread(chat: Pick<ChatRecord, "parentChatId" | "adopted" | "hidden">): boolean {
  return !chat.hidden && (!chat.parentChatId || Boolean(chat.adopted))
}

export function createEmptyState(): StoreState {
  return {
    projectsById: new Map(),
    projectIdsByPath: new Map(),
    chatsById: new Map(),
    queuedMessagesByChatId: new Map(),
    schedulesById: new Map(),
  }
}

export function cloneTranscriptEntries(entries: TranscriptEntry[]): TranscriptEntry[] {
  return entries.map((entry) => ({ ...entry }))
}

/** Tool kinds whose rendered result comes from `tool_use_result`, not `content`. */
export const STRUCTURED_RESULT_TOOL_KINDS: ReadonlySet<string> = new Set(["ask_user_question", "exit_plan_mode"])

/**
 * Tool kinds that render inline and interactively, so their payloads have to
 * travel with the transcript rather than being fetched when a row is opened —
 * there is no row to open. Superset of the structured-result kinds.
 */
export const INLINE_TOOL_KINDS: ReadonlySet<string> = new Set([...STRUCTURED_RESULT_TOOL_KINDS, "todo_write", "display", "chat", "schedule", "request_secrets"])

/**
 * Tool call input fields that can grow without bound, by kind. The other
 * kinds are already header-sized (a path, a pattern, a query) and travel
 * whole.
 */
export const UNBOUNDED_TOOL_INPUT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  write_file: ["content"],
  delete_file: ["content"],
  edit_file: ["oldString", "newString"],
  subagent_task: ["prompt"],
  mcp_generic: ["payload"],
  unknown_tool: ["payload"],
}

/** Strip the raw provider payload; it duplicates `content` and dwarfs it. */
function withoutDebugRaw<TEntry extends TranscriptEntry>(entry: TEntry) {
  const { debugRaw, ...rest } = entry
  return rest as TEntry
}

/**
 * Drop a tool call's unbounded input fields, keeping everything a collapsed
 * row draws. Returns the entry unchanged when there was nothing to drop, so
 * the `trimmed` marker always means "fetching will reveal more".
 */
export function trimToolCallEntry(entry: Extract<TranscriptEntry, { kind: "tool_call" }>) {
  const { rawInput, ...tool } = entry.tool
  let input = tool.input as Record<string, unknown>
  let dropped = rawInput !== undefined

  for (const field of UNBOUNDED_TOOL_INPUT_FIELDS[tool.toolKind] ?? []) {
    if (input[field] === undefined) continue
    if (!dropped || input === tool.input) input = { ...input }
    delete input[field]
    dropped = true
  }

  if (!dropped) return entry
  return { ...entry, tool: { ...tool, input }, trimmed: true } as TranscriptEntry
}

/**
 * Clone entries for the wire, leaving the bulky parts on the server.
 *
 * A transcript is mostly tool traffic, and a collapsed tool row draws none of
 * it — a group of a dozen calls renders as one line reading "3 reads, 1
 * command". Sending the payloads anyway is how a 6,000-entry chat became 24MB
 * on the wire to paint a few hundred headers. Dropped here, the same chat is
 * under 2MB, and the payloads are fetched by id if a row is actually opened.
 *
 * Two things are deliberately never dropped:
 *
 * - `ask_user_question` / `exit_plan_mode` / `todo_write` render inline, so
 *   there is no expansion to fetch on. The first two additionally get
 *   `tool_use_result` lifted out of `debugRaw` into `structuredResult`.
 * - `isError` and the entry ids, which is everything a collapsed row and its
 *   group label need to describe a finished call.
 *
 * This is the only place the reduction happens. Full-fidelity consumers —
 * export, handoff, fork — read through `getMessages` and never pass here.
 */
export function cloneTranscriptEntriesForClient(
  entries: TranscriptEntry[],
  getToolKind?: (toolId: string) => string | undefined,
): TranscriptEntry[] {
  const toolKinds = new Map<string, string>()
  for (const entry of entries) {
    if (entry.kind !== "tool_call") continue
    toolKinds.set(entry.tool.toolId, entry.tool.toolKind)
  }

  return entries.map((entry) => {
    if (entry.kind === "tool_call") {
      const stripped = withoutDebugRaw(entry)
      return INLINE_TOOL_KINDS.has(stripped.tool.toolKind) ? stripped : trimToolCallEntry(stripped)
    }

    if (entry.kind === "tool_result") {
      // A streamed result can arrive in a later slice than its call.
      const toolKind = toolKinds.get(entry.toolId) ?? getToolKind?.(entry.toolId) ?? ""
      const structured = STRUCTURED_RESULT_TOOL_KINDS.has(toolKind)
        ? entry.structuredResult ?? readStructuredResult(entry.debugRaw)
        : undefined
      const stripped = withoutDebugRaw(entry)
      if (INLINE_TOOL_KINDS.has(toolKind)) {
        return structured === undefined ? stripped : { ...stripped, structuredResult: structured }
      }
      // An orphan result — no call in this transcript — is trimmed too: the
      // client only renders results attached to a call it saw.
      const { content, ...rest } = stripped
      return { ...rest, trimmed: true } as TranscriptEntry
    }

    return withoutDebugRaw(entry)
  })
}

/**
 * `tool_use_result` from a raw provider message. Only transcripts written
 * before `structuredResult` was persisted still need this; new tool results
 * carry the field directly and no `debugRaw` at all.
 */
export function readStructuredResult(debugRaw: string | undefined): unknown {
  if (debugRaw === undefined) return undefined
  try {
    return (JSON.parse(debugRaw) as { tool_use_result?: unknown }).tool_use_result
  } catch {
    // Corrupt debugRaw is not worth failing a transcript render over.
    return undefined
  }
}
