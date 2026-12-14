/**
 * The main machine's pages showing a chat that runs on another machine of
 * the account: the worker's own snapshot of it, relayed over this machine's
 * socket there (peer-socket-pool.ts), so tool calls, their bodies, sub-agents
 * and media render exactly as the worker renders them. Nothing of it is
 * written here: the stand-in chat keeps replies and errors only (peer-turn.ts).
 *
 * Two kinds of chat come through here, by their id on this machine:
 *  - a delegated chat's stand-in (`ChatRecord.remote`, its session token
 *    naming the worker's chat), which this machine messages and stops;
 *  - a worker's chat this machine did not start, under `peer.<machine>.<id>`
 *    (shared/peer-view.ts), opened to read only.
 *
 * The relayed snapshot is the worker's with this machine's ids where the
 * page needs them: `runtime.chatId` is the id here, `runtime.projectId` the
 * stand-in's project, and `runtime.remote` names the chat where it runs.
 * Media URLs point at this machine, which fetches them over the socket and
 * serves them with its own headers (server.ts).
 */

import type { ClientCommand, PeerFileResult } from "../shared/protocol"
import { parsePeerViewChatId, peerViewChatId } from "../shared/peer-view"
import type { ChatRuntimeRemote, ChatSnapshot, TranscriptEntry } from "../shared/types"
import type { EventStore } from "./event-store"
import type { ChatRecord } from "./events"
import { peerFileResponse } from "./peer-files"
import type { PeerSocketPool } from "./peer-socket-pool"
import { parsePeerSessionToken } from "./peer-turn"

/** How long a page opening a remote chat waits for the worker's window before it is shown the stand-in. */
export const RELAY_READY_MS = 3_000

/** How long `window` keeps the chat watched for the subscription that follows it. */
const WINDOW_HOLD_MS = 10_000

/** The commands a page may send about a relayed chat. They go to the worker, with its chat's id. */
const FORWARDED = new Set<ClientCommand["type"]>(["chat.getToolEntries", "chat.loadOlder", "chat.touchedFiles", "chat.getPreview"])

export interface RelayTarget {
  machine: string
  chatId: string
  /** The stand-in, for a delegated chat. Null for one opened to read only. */
  local: ChatRecord | null
}

interface Entry {
  target: RelayTarget
  refs: number
  unsubscribe: () => void
  snapshot: ChatSnapshot | null
  /** Settled once there is a snapshot, or the worker cannot serve one. */
  settled: boolean
  waiters: Set<() => void>
  appOrigin?: string
  /** The view of `snapshot`, built once per change of it. */
  view: { from: ChatSnapshot; data: ChatSnapshot } | null
}

export interface PeerRelayDeps {
  store: Pick<EventStore, "getChat" | "getProject" | "getQueuedMessages">
  pool: Pick<PeerSocketPool, "subscribe" | "command">
  /** The worker's app origin, for the link to open the chat there. */
  appOrigin?: (machine: string) => Promise<string | undefined>
  /** A relayed chat changed: push it to the pages showing it. */
  onChange(localChatId: string): void
}

export type PeerRelay = ReturnType<typeof createPeerRelay>

export function createPeerRelay(deps: PeerRelayDeps) {
  const entries = new Map<string, Entry>()
  /** Rewritten entries by the worker's, so a push rewrites only what is new: the fold keeps the rest. */
  const rewritten = new WeakMap<TranscriptEntry, TranscriptEntry>()

  function target(localChatId: string): RelayTarget | null {
    const view = parsePeerViewChatId(localChatId)
    if (view) return { ...view, local: null }
    const chat = deps.store.getChat(localChatId)
    const position = chat?.remote ? parsePeerSessionToken(chat.sessionToken) : null
    return chat?.remote && position ? { machine: chat.remote.machine, chatId: position.chatId, local: chat } : null
  }

  function settle(entry: Entry) {
    entry.settled = true
    for (const wake of entry.waiters) wake()
    entry.waiters.clear()
  }

  /** The worker's media URLs for its chat, pointed at this machine's route for the id here. */
  function rewriteEntry(entry: TranscriptEntry, from: string, to: string): TranscriptEntry {
    const held = rewritten.get(entry)
    if (held) return held
    const json = JSON.stringify(entry)
    const next = json.includes(from) ? JSON.parse(json.replaceAll(from, to)) as TranscriptEntry : entry
    rewritten.set(entry, next)
    return next
  }

  function mediaPrefixes(localChatId: string, entry: Entry) {
    return [`/api/chats/${entry.target.chatId}/media/`, `/api/chats/${encodeURIComponent(localChatId)}/media/`] as const
  }

  function buildView(localChatId: string, entry: Entry, snapshot: ChatSnapshot): ChatSnapshot {
    const { machine, chatId, local } = entry.target
    const project = local ? deps.store.getProject(local.projectId) : null
    const [from, to] = mediaPrefixes(localChatId, entry)
    const remote: ChatRuntimeRemote = {
      machine,
      chatId,
      projectId: snapshot.runtime.projectId,
      localPath: snapshot.runtime.localPath,
      delegated: Boolean(local),
      ...(entry.appOrigin ? { appUrl: `${entry.appOrigin}/chat/${chatId}` } : {}),
    }
    // The worker's ids for other chats mean nothing here: its sub-chats open
    // read-only under their peer ids, and the way back is this machine's.
    const { parentChatId: _parent, forkedFrom: _fork, schedules: _schedules, adopted: _adopted, ...runtime } = snapshot.runtime
    return {
      ...snapshot,
      runtime: {
        ...runtime,
        chatId: localChatId,
        projectId: local?.projectId ?? snapshot.runtime.projectId,
        localPath: project?.localPath ?? snapshot.runtime.localPath,
        ...(local?.parentChatId ? { parentChatId: local.parentChatId } : {}),
        ...(runtime.subagents ? {
          subagents: runtime.subagents.map((activity) => activity.chatId ? { ...activity, chatId: peerViewChatId(machine, activity.chatId) } : activity),
        } : {}),
        remote,
      },
      messages: snapshot.messages.map((message) => rewriteEntry(message, from, to)),
    }
  }

  function entryFor(localChatId: string) {
    const entry = entries.get(localChatId)
    if (!entry) throw new Error("This chat is not open here.")
    return entry
  }

  return {
    target,

    /** A page began showing the chat: watch it on its machine while any does. */
    retain(localChatId: string) {
      const existing = entries.get(localChatId)
      if (existing) {
        existing.refs += 1
        return
      }
      const found = target(localChatId)
      if (!found) return
      const entry: Entry = { target: found, refs: 1, unsubscribe: () => {}, snapshot: null, settled: false, waiters: new Set(), view: null }
      entries.set(localChatId, entry)
      void deps.appOrigin?.(found.machine).then((origin) => {
        if (!origin || entries.get(localChatId) !== entry) return
        entry.appOrigin = origin
        entry.view = null
        deps.onChange(localChatId)
      }, () => {})
      entry.unsubscribe = deps.pool.subscribe(found.machine, { type: "chat", chatId: found.chatId }, {
        snapshot(snapshot) {
          if (snapshot.type !== "chat") return
          entry.snapshot = snapshot.data
          settle(entry)
          deps.onChange(localChatId)
        },
        unavailable() {
          entry.snapshot = null
          settle(entry)
          deps.onChange(localChatId)
        },
      })
    },

    release(localChatId: string) {
      const entry = entries.get(localChatId)
      if (!entry || (entry.refs -= 1) > 0) return
      entries.delete(localChatId)
      entry.unsubscribe()
      settle(entry)
    },

    /** Until the worker's window is here, the worker is known to serve none, or `timeoutMs`. */
    ready(localChatId: string, timeoutMs = RELAY_READY_MS) {
      const entry = entries.get(localChatId)
      if (!entry || entry.settled) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const timer = setTimeout(done, timeoutMs)
        function done() {
          clearTimeout(timer)
          entry!.waiters.delete(done)
          resolve()
        }
        entry.waiters.add(done)
      })
    },

    /** The relayed snapshot under the id here, or null while there is none. */
    view(localChatId: string): ChatSnapshot | null {
      const entry = entries.get(localChatId)
      const snapshot = entry?.snapshot
      if (!entry || !snapshot) return null
      if (entry.view?.from !== snapshot) entry.view = { from: snapshot, data: buildView(localChatId, entry, snapshot) }
      const local = entry.target.local ? deps.store.getQueuedMessages(localChatId) : []
      // Messages queued here wait for the stand-in's turn to send them on:
      // shown beside the worker's own, where they can still be steered or removed.
      return local.length > 0 ? { ...entry.view.data, queuedMessages: [...entry.view.data.queuedMessages, ...local] } : entry.view.data
    },

    /** The stand-in's own transcript, while the worker cannot be reached, marked as that machine's chat. */
    offline(localChatId: string, data: ChatSnapshot): ChatSnapshot {
      const found = target(localChatId)
      if (!found) return data
      const remote: ChatRuntimeRemote = {
        machine: found.machine,
        chatId: found.chatId,
        projectId: found.local?.remote?.projectId ?? "",
        localPath: "",
        delegated: Boolean(found.local),
      }
      return { ...data, runtime: { ...data.runtime, remote } }
    },

    /** Whether a page's command about a relayed chat goes to the worker. */
    forwards(type: ClientCommand["type"]) {
      return FORWARDED.has(type)
    },

    /** A read about a relayed chat, sent to the worker with its chat's id. */
    async command(localChatId: string, command: Extract<ClientCommand, { chatId: string }>) {
      const entry = entryFor(localChatId)
      const result = await deps.pool.command(entry.target.machine, { ...command, chatId: entry.target.chatId } as ClientCommand)
      if (command.type !== "chat.getToolEntries" || !Array.isArray(result)) return result
      const [from, to] = mediaPrefixes(localChatId, entry)
      return (result as TranscriptEntry[]).map((item) => rewriteEntry(item, from, to))
    },

    /** A file of the relayed chat's project, by its path there. */
    async readFile(localChatId: string, path: string): Promise<PeerFileResult> {
      const found = target(localChatId)
      if (!found) throw new Error("Not a chat on another machine.")
      const projectId = entries.get(localChatId)?.snapshot?.runtime.projectId ?? found.local?.remote?.projectId
      if (!projectId) throw new Error(`${found.machine} has not said which project the chat is in.`)
      return await deps.pool.command(found.machine, { type: "peer.readFile", projectId, path }) as PeerFileResult
    },

    /** One of the relayed chat's media files, by its name in the URL. */
    async readMedia(localChatId: string, name: string): Promise<PeerFileResult> {
      const found = target(localChatId)
      if (!found) throw new Error("Not a chat on another machine.")
      return await deps.pool.command(found.machine, { type: "peer.readMedia", chatId: found.chatId, name }) as PeerFileResult
    },

    /** The first window, for `GET /api/chats/:id/window` (chat-window-route.ts): what a subscribe would push first. */
    async window(localChatId: string): Promise<ChatSnapshot | null> {
      this.retain(localChatId)
      await this.ready(localChatId)
      // Held a little longer: the page subscribes right after, with this
      // window as its cache, and finds it still here.
      setTimeout(() => this.release(localChatId), WINDOW_HOLD_MS)
      return this.view(localChatId)
    },

    dispose() {
      for (const entry of entries.values()) entry.unsubscribe()
      entries.clear()
    },
  }
}

/**
 * `GET /api/chats/<id>/media/<name>` and `GET /api/chats/<id>/files/<path>/content`
 * for a chat shown from another machine: the bytes are fetched over this
 * machine's socket there and served with this machine's own headers
 * (`peerFileResponse`). Null for any other request, which the local routes answer.
 */
export async function handleRelayedFile(req: Request, url: URL, relay: Pick<PeerRelay, "target" | "readMedia" | "readFile">) {
  const media = url.pathname.match(/^\/api\/chats\/([^/]+)\/media\/([^/]+)$/)
  const file = media ? null : url.pathname.match(/^\/api\/chats\/([^/]+)\/files\/([^/]+)\/content$/)
  const match = media ?? file
  if (!match) return null
  const chatId = decodeURIComponent(match[1]!)
  if (!relay.target(chatId)) return null
  if (req.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } })
  try {
    const result = media
      ? await relay.readMedia(chatId, decodeURIComponent(match[2]!))
      : await relay.readFile(chatId, decodeURIComponent(match[2]!))
    return peerFileResponse(result, media ? "media" : "file")
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const status = /not found/i.test(message) ? 404 : /invalid/i.test(message) ? 400 : /MiB/.test(message) ? 413 : 502
    return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } })
  }
}
