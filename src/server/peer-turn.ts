/**
 * The turn of a chat whose work runs on another machine (`ChatRecord.remote`).
 *
 * To the coordinator it is one more `HarnessTurn`, so the chat gets everything
 * a sub-chat has: a transcript, a status, a report to its parent. What it does
 * is forward the prompt to the worker's chat through kanna.sh
 * (`peer-client.ts`), then read that chat's transcript on a timer and mirror
 * each reply here, until the worker's chat has settled.
 *
 * The session token is `<worker chat id>:<cursor>`, the index of the last
 * transcript entry mirrored, with `:silent` after it while the worker has
 * said nothing since the last message sent. It is how a later turn, or this
 * one resumed after a restart, knows which chat to message, where to read on
 * from, and whether a reply has come yet.
 *
 * Reading the worker's chat is also how this machine hears that a command
 * there is waiting on a secret of this chat's sender (`secret-chain.ts`). It
 * answers from here, for as long as the turn runs and no longer: the worker
 * is given no way to ask on its own, so a turn that has ended lends nothing.
 */

import { isSecretKey, SECRET_REQUEST_MAX_FIELDS } from "../shared/secrets"
import { normalizeToolCall } from "../shared/tools"
import type { AgentProvider, TranscriptEntry } from "../shared/types"
import { AsyncQueue } from "./async-queue"
import type { ChatRemote } from "./events"
import type { HarnessEvent, HarnessTurn } from "./harness-types"
import { PEER_CALL_KEY_FIELD, PeerCallError, type PeerClient } from "./peer-client"
import { sealSecrets } from "./peer-secrets"
import type { PeerSocketPool } from "./peer-socket-pool"
import { timestamped } from "./transcript"

const POLL_MS = 3_000
const MAX_BACKOFF_MS = 60_000
/**
 * What is read from the worker's chat. Its replies are mirrored. An error
 * `result` and an `interrupted` are read for their words: a turn that failed
 * there often said nothing else, and the parent's report needs the reason.
 */
const READ_KINDS = ["assistant_text", "result", "interrupted"] as const
/** The worker's chat, or something under it, still has work going or is waiting on a person. */
const UNSETTLED = new Set(["running", "waiting_on_subagent", "waiting_on_subchats", "needs_input"])
/**
 * One poll can land between a turn ending and the queued one behind it
 * starting, and read as finished. Two in a row cannot.
 */
const SETTLED_POLLS = 2
/**
 * Over the socket the worker says where its chat stands, as its orchestrator
 * counts it, the moment it changes. This long at rest is settled: it spans
 * the hand-off from one queued turn to the next.
 */
const SETTLE_MS = 500
/** The user on the worker deleted this machine's link chat there, and with it this machine's say over the chat. */
const CUT_OFF = (machine: string) => `${machine} cut this machine off from the chat there: its link to this machine was deleted.`

export interface PeerTurnArgs {
  /** The chat's provider on this machine. A label only: the worker picks what runs. */
  provider: AgentProvider
  remote: ChatRemote
  title: string
  /** The prompt as typed. Attachments stay behind: they are paths on this machine. */
  content: string
  sessionToken: string | null
  steered?: boolean
  /** A turn a shutdown cut short, picked back up: the worker already has its prompt. */
  resumed?: boolean
  callPeer: PeerClient["callPeer"]
  pollMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  now?: () => number
  /** The key of this turn's one writing call. Tests fix it. */
  newCallKey?: () => string
  /** This machine's name on the account. What it encrypts for the worker is bound to it. */
  self?: string
  /**
   * The values this chat may hand the worker's chat, of the names asked for:
   * its own project's and its sender's (`SecretChain.lend`). Without it the
   * turn lends nothing.
   */
  lend?: (keys: string[]) => Promise<Record<string, string>>
  /** The names `lend` could answer for, told to the worker when the turn starts so its `list_secrets` need not ask. */
  offered?: string[]
  /**
   * This machine's sockets on its workers. With one, the turn waits on the
   * worker's own word over it instead of reading the chat every few seconds,
   * and falls back to reading when the worker cannot serve a socket.
   */
  sockets?: Pick<PeerSocketPool, "subscribe">
  settleMs?: number
}

/** Which chat on the worker, how far it has been read, and whether it has replied to the last message sent. */
interface PeerPosition {
  chatId: string
  cursor: number
  silent: boolean
}

interface ReadPage {
  chat?: { status?: string }
  entries?: Array<{
    index: number
    kind: string
    text: string
    truncated?: boolean
    textOffset?: number
    totalChars?: number
  }>
  next?: Record<string, unknown>
  /** How far the read looked, past entries of kinds not asked for. Absent from workers before it. */
  scannedThrough?: number
  /** False when this machine may no longer write to the chat. Absent from workers before it. */
  canWrite?: boolean
  /** Secrets a command in the chat, or in one under it, is waiting on. See `lendRequested`. */
  secretRequests?: unknown
}

export function formatPeerSessionToken(position: PeerPosition) {
  return `${position.chatId}:${position.cursor}${position.silent ? ":silent" : ""}`
}

export function parsePeerSessionToken(token: string | null | undefined): PeerPosition | null {
  if (!token) return null
  const [chatId, index, flag, ...rest] = token.split(":")
  const cursor = Number(index)
  if (!chatId || index === undefined || index === "" || !Number.isInteger(cursor) || cursor < -1) return null
  if (rest.length > 0 || (flag !== undefined && flag !== "silent")) return null
  return { chatId, cursor, silent: flag === "silent" }
}

function abortableSleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort)
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
  })
}

/** The run settings the agent gave, as the worker's tools take them. Unset ones are the worker's to choose. */
function runOptions(remote: ChatRemote) {
  return {
    ...(remote.provider !== undefined ? { provider: remote.provider } : {}),
    ...(remote.model !== undefined ? { model: remote.model } : {}),
    ...(remote.effort !== undefined ? { effort: remote.effort } : {}),
    ...(remote.planMode !== undefined ? { planMode: remote.planMode } : {}),
  }
}

export function startPeerTurn(args: PeerTurnArgs): HarnessTurn {
  const { remote } = args
  const pollMs = args.pollMs ?? POLL_MS
  const sleep = args.sleep ?? abortableSleep
  const now = args.now ?? Date.now
  const events = new AsyncQueue<HarnessEvent>()
  const abort = new AbortController()
  const { signal } = abort

  // The worker's chat id, once there is one. `interrupt` waits on it: a stop
  // that lands while the chat is still being made must still reach it.
  let resolveChatId!: (chatId: string | null) => void
  const remoteChatId = new Promise<string | null>((resolve) => { resolveChatId = resolve })

  const token = (position: PeerPosition) => {
    events.push({ type: "session_token", sessionToken: formatPeerSessionToken(position) })
  }
  const emit = <T extends Omit<TranscriptEntry, "_id" | "createdAt">>(entry: T) => {
    events.push({ type: "transcript", entry: timestamped(entry) })
  }

  /** One call, tried again for as long as the failure is one that can pass. */
  async function call(tool: string, input: Record<string, unknown>) {
    let delay = pollMs
    for (;;) {
      try {
        return await args.callPeer(remote.machine, tool, input, { signal })
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof PeerCallError) || error.final) throw error
        // The worker is asleep, restarting or offline. Its chat keeps running
        // there, so this turn waits for it instead of failing.
        await sleep(delay, signal)
        delay = Math.min(delay * 2, MAX_BACKOFF_MS)
      }
    }
  }

  async function run() {
    const startedAt = now()
    let failure = null as string | null
    // One key for this turn's one writing call, the same on every retry of
    // it (`call` sends the same input again). A try can land on the worker
    // and its answer never reach here, and the key is how the worker knows
    // the next try is that call and not a second chat or a second message.
    const key = { [PEER_CALL_KEY_FIELD]: (args.newCallKey ?? (() => crypto.randomUUID()))() }
    try {
      let position = parsePeerSessionToken(args.sessionToken)
      if (!position) {
        if (args.resumed) throw new Error(`Nothing was started on ${remote.machine} to pick back up.`)
        const created = await call("create_chat", {
          message: args.content,
          title: args.title,
          projectId: remote.projectId,
          delegator: remote.delegator,
          ...runOptions(remote),
          ...key,
        }) as { chatId?: unknown; appUrl?: unknown }
        if (typeof created.chatId !== "string") throw new Error(`${remote.machine} did not say which chat it started.`)
        // -1 reads from the first entry: `read_chat` returns what comes after the cursor.
        position = { chatId: created.chatId, cursor: -1, silent: true }
        resolveChatId(position.chatId)
        token(position)
        emit({
          kind: "assistant_text",
          text: `Running on ${remote.machine}${typeof created.appUrl === "string" ? `: ${created.appUrl}` : "."}`,
        })
      } else {
        resolveChatId(position.chatId)
        if (!args.resumed) {
          await call("send_message", {
            chatId: position.chatId,
            message: args.content,
            // Required by the tool. The worker's chat was titled with this one's.
            title: args.title,
            delivery: args.steered ? "steer" : "queue",
            ...runOptions(remote),
            ...key,
          })
          // Written down, so a turn resumed after a restart still knows no
          // reply to this message has come.
          position.silent = true
          token(position)
        }
      }

      // Best effort: a worker from before this has no such tool, and its
      // chat still runs.
      if (args.offered?.length) {
        await args.callPeer(remote.machine, "offer_secrets", { chatId: position.chatId, names: args.offered }, { signal }).catch(() => {})
      }

      /** Requests answered already: one can be listed twice before the worker has taken its answer. */
      const answered = new Set<string>()
      /**
       * Sends the worker the secrets a command there is waiting on, encrypted
       * to the key that came with the request. Each one leaves a row in this
       * transcript with the names: the record, on this machine, of what was
       * lent and when. A failure is the worker's to report (its command
       * gives up waiting), and never ends this turn.
       */
      const lendRequested = async (requests: unknown, chatId: string) => {
        if (!args.lend || !args.self || !Array.isArray(requests)) return
        for (const request of requests as Array<{ id?: unknown; keys?: unknown; key?: unknown }>) {
          const { id, key } = request
          const keys = Array.isArray(request.keys) ? request.keys.filter((name): name is string => typeof name === "string" && isSecretKey(name)) : []
          if (typeof id !== "string" || typeof key !== "string" || keys.length === 0 || keys.length > SECRET_REQUEST_MAX_FIELDS || answered.has(id)) continue
          answered.add(id)
          const tool = normalizeToolCall({ toolName: "lend_secrets", toolId: `kanna-${crypto.randomUUID()}`, input: { machine: remote.machine, keys } })
          emit({ kind: "tool_call", tool })
          try {
            const values = await args.lend(keys)
            const lent = keys.filter((name) => name in values)
            const sealed = sealSecrets(key, { from: args.self, to: remote.machine, chatId, keys: lent }, Object.fromEntries(lent.map((name) => [name, values[name]!])))
            await args.callPeer(remote.machine, "lend_secrets", { chatId, request: id, keys: lent, ...sealed }, { signal })
            emit({ kind: "tool_result", toolId: tool.toolId, content: { lent, missing: keys.filter((name) => !lent.includes(name)) } })
          } catch (error) {
            if (signal.aborted) throw error
            emit({ kind: "tool_result", toolId: tool.toolId, content: error instanceof Error ? error.message : String(error), isError: true })
          }
        }
      }

      /** Mirrors everything after the cursor and returns the chat's status. */
      const drain = async (at: PeerPosition) => {
        let request: Record<string, unknown> = { after: at.cursor, kinds: READ_KINDS }
        // An entry over a page's size comes in pieces, each a page of its own.
        // They are joined here, and the cursor moves only past a whole entry,
        // so a restart mid-entry reads it again from its start.
        let partial = null as { index: number; text: string } | null
        for (;;) {
          const page = await call("read_chat", { chatId: at.chatId, ...request }) as ReadPage
          // Any chat there can be read, so a read no longer fails when the
          // worker's user cuts this machine off; the answer says it instead.
          if (page.canWrite === false) throw new Error(CUT_OFF(remote.machine))
          for (const entry of page.entries ?? []) {
            let text = entry.text
            if (entry.truncated) {
              if (partial?.index === entry.index) text = partial.text + text
              const end = (entry.textOffset ?? 0) + entry.text.length
              if (end < (entry.totalChars ?? end)) {
                partial = { index: entry.index, text }
                continue
              }
            }
            partial = null
            if (entry.kind === "assistant_text") {
              emit({ kind: "assistant_text", text })
              at.silent = false
            } else if (entry.kind === "result") failure = text
            else if (entry.kind === "interrupted") failure = `The chat was stopped on ${remote.machine}.`
            at.cursor = entry.index
            // After the entry, so a crash between the two repeats a reply
            // on resume and never loses one.
            token(at)
          }
          await lendRequested(page.secretRequests, at.chatId)
          // Past the tool rows the read skipped, so the next poll starts after them.
          if (!page.next && typeof page.scannedThrough === "number" && page.scannedThrough > at.cursor) {
            at.cursor = page.scannedThrough
            token(at)
          }
          if (!page.next) return page.chat?.status ?? "idle"
          request = page.next
        }
      }

      /**
       * The worker's word over the socket: resolves with the status its chat
       * settled on, or null when the worker serves no socket and the turn
       * reads on a timer instead. Secrets asked for meanwhile are lent as
       * each request arrives.
       */
      const settleOverSocket = (at: PeerPosition) => new Promise<string | null>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | null = null
        // The pool tells a new subscriber at once when the worker is already
        // known to serve no socket, so this can end inside `subscribe`, before
        // it returns the unsubscribe. `done` has that one run when it does.
        let done = false
        let unsubscribe = () => {}
        const stop = () => {
          done = true
          if (timer) clearTimeout(timer)
          signal.removeEventListener("abort", onAbort)
          unsubscribe()
        }
        const finish = (status: string | null) => {
          stop()
          resolve(status)
        }
        const onAbort = () => {
          stop()
          reject(signal.reason)
        }
        unsubscribe = args.sockets!.subscribe(remote.machine, { type: "chat", chatId: at.chatId }, {
          turn(event) {
            if (event.chatId !== at.chatId) return
            if (event.canWrite === false) {
              stop()
              reject(new Error(CUT_OFF(remote.machine)))
              return
            }
            lendRequested(event.secretRequests, at.chatId).catch(() => {})
            if (timer) clearTimeout(timer)
            timer = UNSETTLED.has(event.status) ? null : setTimeout(() => finish(event.status), args.settleMs ?? SETTLE_MS)
          },
          unavailable: () => finish(null),
        })
        if (done) unsubscribe()
        else if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      })

      if (args.sockets) {
        const status = await settleOverSocket(position)
        if (status !== null) {
          // The snapshot is a window, and the replies are mirrored here from
          // the cursor: one read catches up on everything since, past the
          // window or not, before the turn reports.
          await drain(position)
          finishWith(status)
          return
        }
      }

      let settled = 0
      for (;;) {
        const status = await drain(position)
        settled = UNSETTLED.has(status) ? 0 : settled + 1
        if (settled >= SETTLED_POLLS) {
          finishWith(status)
          return
        }
        await sleep(pollMs, signal)
      }

      function finishWith(status: string) {
        // A turn that ended well there and said nothing has nothing to
        // report. Ended here as a success, its report would be the last
        // thing this transcript says, which on a first turn is the line
        // naming the machine. So it ends as an error that says what happened.
        const ok = (status === "completed" || status === "idle") && !position!.silent
        emit({
          kind: "result",
          subtype: ok ? "success" : "error",
          isError: !ok,
          durationMs: now() - startedAt,
          result: ok ? "" : status === "cancelled"
            ? failure ?? `The chat was stopped on ${remote.machine}.`
            : status === "failed"
              ? failure ?? `The chat on ${remote.machine} failed.`
              : `The chat on ${remote.machine} finished without a reply.`,
        })
      }
    } catch (error) {
      // Closed: a stop, a steer or a shutdown. The coordinator has written
      // how the turn ended, and the worker's chat is left as it is.
      if (signal.aborted) return
      emit({
        kind: "result",
        subtype: "error",
        isError: true,
        durationMs: now() - startedAt,
        result: error instanceof Error ? error.message : String(error),
      })
    } finally {
      resolveChatId(null)
      events.finish()
    }
  }

  void run()

  const close = () => {
    abort.abort()
    events.finish()
  }

  return {
    provider: args.provider,
    stream: events,
    /**
     * A stop: the worker's chat is stopped too. One try, with no retry: the
     * coordinator gives it a few seconds and closes the turn either way, so
     * a worker that cannot be reached keeps its chat running.
     */
    async interrupt() {
      const chatId = await remoteChatId
      if (chatId) await args.callPeer(remote.machine, "cancel_chat", { chatId }).catch(() => {})
      close()
    },
    /** A steer or a shutdown: stop reading. The worker's chat runs on. */
    close,
  }
}
