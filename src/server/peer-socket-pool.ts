/**
 * The main machine's sockets on its workers: one read-only WebSocket per
 * worker (peer-socket.ts), shared by everything on this machine that watches
 * a chat there. A delegated turn waits on its chat's standing over it
 * (peer-turn.ts), and a page showing a worker's chat is relayed from it
 * (peer-relay.ts).
 *
 * A socket is opened when the first subscription or command needs it, with
 * a token kanna.sh mints for this machine (`peerSocketEndpoint`), and closed
 * a while after the last one goes, so a dev-box nobody watches can pause.
 * It reconnects on its own: at once when the worker ends the lease, with a
 * growing wait otherwise, and resubscribes with the window each chat holds
 * (`cachedSpan`) so the worker sends only what is new.
 *
 * The worker is the less trusted side, so nothing it sends steers this
 * machine: the URL comes from kanna.sh, a frame over the cap closes the
 * socket, and this machine's token never goes there.
 */

import type { CloudPeerWsEndpointResponse } from "../shared/cloud-api"
import { foldChatSnapshotData } from "../shared/chat-snapshot-fold"
import type { ClientCommand, PeerTurnEvent, ServerEnvelope, ServerSnapshot, SubscriptionTopic } from "../shared/protocol"
import type { ChatSnapshot } from "../shared/types"
import { PeerCallError } from "./peer-client"
import { PEER_SOCKET_LEASE_CLOSE } from "./peer-socket"

/** Long enough to cover a page reload or the next turn of a chat; short enough that an idle dev-box can still pause. */
const IDLE_CLOSE_MS = 45_000
/** A full window of a long chat is a few MB; past this a worker is misbehaving. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 30_000
/** A worker that cannot serve a socket (too old, or kanna.sh too old) is asked again this much later. */
const UNAVAILABLE_RETRY_MS = 5 * 60_000
const COMMAND_TIMEOUT_MS = 30_000
/**
 * Tries in a row that never opened a socket (about 7 s at the default waits)
 * before the worker counts as unavailable for now. Past this a delegated turn
 * goes back to reading on a timer, which needs only the HTTP route, instead
 * of waiting on a socket that may never open.
 */
const MAX_FAILED_ATTEMPTS = 3

/** The worker serves no socket for this machine: callers fall back to what they did before (peer-turn.ts polls). */
export class PeerSocketUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PeerSocketUnavailableError"
  }
}

export interface PeerSubscriptionListener {
  /** The topic's snapshot as it stands. For a chat, folded: every push lands on the window held. */
  snapshot?(snapshot: ServerSnapshot): void
  /** A `peer.turn` event for this chat. */
  turn?(event: PeerTurnEvent): void
  /** The worker cannot serve a socket. The subscription stays, and is retried much later. */
  unavailable?(error: Error): void
}

export interface PeerSocketPool {
  /** Watch a topic on a worker. Subscriptions to the same topic share one on the worker. Returns the unsubscribe. */
  subscribe(machine: string, topic: SubscriptionTopic, listener: PeerSubscriptionListener): () => void
  /** One read command over the worker's socket. Rejects on its error, a close, or a timeout. */
  command(machine: string, command: ClientCommand, options?: { timeoutMs?: number }): Promise<unknown>
  /** The snapshot a subscription to this topic holds now, if any. */
  current(machine: string, topic: SubscriptionTopic): ServerSnapshot | null
  dispose(): void
}

export interface PeerSocketPoolDeps {
  /** kanna.sh's mint for this machine (`PeerClient.peerSocketEndpoint`). Throws PeerCallError. */
  endpoint(machine: string): Promise<CloudPeerWsEndpointResponse>
  /** Whether the fleet says the machine serves the socket (peerApi >= PEER_SOCKET_MIN_API). Throws when the fleet cannot be read. */
  supports(machine: string): Promise<boolean>
  WebSocketImpl?: typeof WebSocket
  idleCloseMs?: number
  maxFrameBytes?: number
  retryFirstMs?: number
  retryMaxMs?: number
  unavailableRetryMs?: number
  maxFailedAttempts?: number
  log?: (message: string) => void
}

interface Subscription {
  id: string
  key: string
  topic: SubscriptionTopic
  listeners: Set<PeerSubscriptionListener>
  /** For a chat: the folded window, what `cachedSpan` is sent from on a resubscribe. */
  snapshot: ServerSnapshot | null
}

interface PendingCommand {
  command: ClientCommand
  sent: boolean
  resolve(result: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

interface Connection {
  machine: string
  ws: WebSocket | null
  open: boolean
  connecting: boolean
  attempt: number
  subscriptions: Map<string, Subscription>
  byKey: Map<string, Subscription>
  pending: Map<string, PendingCommand>
  retryTimer: ReturnType<typeof setTimeout> | null
  idleTimer: ReturnType<typeof setTimeout> | null
  unavailable: Error | null
}

function topicKey(topic: SubscriptionTopic) {
  return topic.type === "chat" ? `chat:${topic.chatId}` : topic.type
}

function frameBytes(data: unknown) {
  if (typeof data === "string") return data.length
  if (data instanceof ArrayBuffer) return data.byteLength
  if (ArrayBuffer.isView(data)) return data.byteLength
  return 0
}

export function createPeerSocketPool(deps: PeerSocketPoolDeps): PeerSocketPool {
  const WebSocketImpl = deps.WebSocketImpl ?? WebSocket
  const idleCloseMs = deps.idleCloseMs ?? IDLE_CLOSE_MS
  const maxFrameBytes = deps.maxFrameBytes ?? MAX_FRAME_BYTES
  const retryFirstMs = deps.retryFirstMs ?? RETRY_FIRST_MS
  const retryMaxMs = deps.retryMaxMs ?? RETRY_MAX_MS
  const unavailableRetryMs = deps.unavailableRetryMs ?? UNAVAILABLE_RETRY_MS
  const connections = new Map<string, Connection>()
  let nextId = 0
  let disposed = false

  function connectionFor(machine: string) {
    let connection = connections.get(machine)
    if (!connection) {
      connection = {
        machine, ws: null, open: false, connecting: false, attempt: 0,
        subscriptions: new Map(), byKey: new Map(), pending: new Map(),
        retryTimer: null, idleTimer: null, unavailable: null,
      }
      connections.set(machine, connection)
    }
    if (connection.idleTimer) {
      clearTimeout(connection.idleTimer)
      connection.idleTimer = null
    }
    return connection
  }

  /** What keeps a socket open: a subscription, or a command waiting on its answer. */
  function inUse(connection: Connection) {
    return connection.subscriptions.size + connection.pending.size > 0
  }

  function drop(connection: Connection) {
    if (connection.retryTimer) clearTimeout(connection.retryTimer)
    if (connection.idleTimer) clearTimeout(connection.idleTimer)
    connection.retryTimer = null
    connection.idleTimer = null
    const ws = connection.ws
    connection.ws = null
    connection.open = false
    if (connections.get(connection.machine) === connection) connections.delete(connection.machine)
    ws?.close(1000, "Idle")
  }

  function maybeIdle(connection: Connection) {
    if (inUse(connection) || connection.idleTimer) return
    connection.idleTimer = setTimeout(() => {
      connection.idleTimer = null
      if (!inUse(connection)) drop(connection)
    }, idleCloseMs)
  }

  function sendEnvelope(connection: Connection, envelope: Record<string, unknown>) {
    if (!connection.open || !connection.ws) return false
    connection.ws.send(JSON.stringify({ v: 1, ...envelope }))
    return true
  }

  /** The topic as sent to the worker: a chat names the window held, so a resubscribe sends only what is new. */
  function subscribeEnvelope(subscription: Subscription) {
    const topic = subscription.topic
    const held = subscription.snapshot?.type === "chat" ? subscription.snapshot.data : null
    const last = held?.messages.at(-1)
    if (topic.type === "chat" && held && last) {
      const end = held.startIndex + held.messages.length
      return { type: "subscribe", id: subscription.id, topic: { ...topic, cachedSpan: { start: held.startIndex, end, endEntryId: last._id } } }
    }
    return { type: "subscribe", id: subscription.id, topic }
  }

  function scheduleRetry(connection: Connection, delayMs: number) {
    if (disposed || connection.retryTimer || !inUse(connection)) return
    connection.retryTimer = setTimeout(() => {
      connection.retryTimer = null
      void connect(connection)
    }, delayMs)
  }

  function backoff(connection: Connection) {
    if (connection.attempt + 1 >= (deps.maxFailedAttempts ?? MAX_FAILED_ATTEMPTS)) {
      connection.attempt = 0
      markUnavailable(connection, new PeerSocketUnavailableError(`No live connection to ${connection.machine}.`))
      return
    }
    const delay = Math.min(retryFirstMs * 2 ** connection.attempt, retryMaxMs)
    connection.attempt += 1
    scheduleRetry(connection, delay)
  }

  function rejectPending(connection: Connection, error: Error, onlySent = false) {
    for (const [id, pending] of connection.pending) {
      if (onlySent && !pending.sent) continue
      clearTimeout(pending.timer)
      connection.pending.delete(id)
      pending.reject(error)
    }
  }

  function markUnavailable(connection: Connection, error: Error) {
    connection.unavailable = error
    deps.log?.(`peer socket to ${connection.machine} unavailable: ${error.message}`)
    rejectPending(connection, error)
    for (const subscription of connection.subscriptions.values()) {
      for (const listener of subscription.listeners) listener.unavailable?.(error)
    }
    scheduleRetry(connection, unavailableRetryMs)
  }

  async function connect(connection: Connection) {
    if (disposed || connection.ws || connection.connecting || !inUse(connection)) return
    connection.connecting = true
    try {
      if (!(await deps.supports(connection.machine))) {
        throw new PeerSocketUnavailableError(`${connection.machine} runs a Kanna too old to be watched live.`)
      }
      const endpoint = await deps.endpoint(connection.machine)
      if (disposed || !inUse(connection) || connections.get(connection.machine) !== connection) return
      const url = new URL(endpoint.wsUrl)
      url.searchParams.set("token", endpoint.connectToken)
      const ws = new WebSocketImpl(url.toString())
      connection.ws = ws
      ws.onopen = () => {
        if (connection.ws !== ws) return
        connection.open = true
        connection.unavailable = null
        connection.attempt = 0
        for (const subscription of connection.subscriptions.values()) sendEnvelope(connection, subscribeEnvelope(subscription))
        for (const [id, pending] of connection.pending) {
          pending.sent = sendEnvelope(connection, { type: "command", id, command: pending.command })
        }
      }
      ws.onmessage = (event) => {
        if (connection.ws !== ws) return
        if (frameBytes(event.data) > maxFrameBytes) {
          deps.log?.(`peer socket to ${connection.machine} sent a frame over ${maxFrameBytes} bytes`)
          ws.close(1009, "Frame too large")
          return
        }
        handleFrame(connection, event.data)
      }
      ws.onclose = (event) => {
        if (connection.ws !== ws) return
        connection.ws = null
        connection.open = false
        rejectPending(connection, new Error(`The connection to ${connection.machine} closed.`), true)
        if (disposed || !inUse(connection)) {
          drop(connection)
          return
        }
        // The lease is over and the worker wants a fresh token: at once.
        if (event.code === PEER_SOCKET_LEASE_CLOSE) {
          connection.attempt = 0
          void connect(connection)
          return
        }
        backoff(connection)
      }
      // A close follows every error, and that is where it is handled.
      ws.onerror = () => {}
    } catch (error) {
      if (error instanceof PeerSocketUnavailableError || (error instanceof PeerCallError && error.final)) {
        markUnavailable(connection, error instanceof PeerSocketUnavailableError ? error : new PeerSocketUnavailableError(error.message))
      } else {
        backoff(connection)
      }
    } finally {
      connection.connecting = false
    }
  }

  function handleFrame(connection: Connection, data: unknown) {
    let envelope: ServerEnvelope
    try {
      envelope = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer)) as ServerEnvelope
    } catch {
      return
    }
    if (!envelope || typeof envelope !== "object") return
    if (envelope.type === "snapshot") {
      const subscription = connection.subscriptions.get(envelope.id)
      if (!subscription) return
      const incoming = envelope.snapshot
      if (incoming.type === "chat") {
        const held = subscription.snapshot?.type === "chat" ? subscription.snapshot.data : null
        subscription.snapshot = { type: "chat", data: foldChatSnapshotData(held, null, incoming.data as ChatSnapshot | null) }
      } else {
        subscription.snapshot = incoming
      }
      for (const listener of subscription.listeners) listener.snapshot?.(subscription.snapshot)
      return
    }
    if (envelope.type === "event") {
      const subscription = connection.subscriptions.get(envelope.id)
      if (subscription && envelope.event.type === "peer.turn") {
        for (const listener of subscription.listeners) listener.turn?.(envelope.event)
      }
      return
    }
    if (envelope.type === "ack" || envelope.type === "error") {
      const pending = envelope.id ? connection.pending.get(envelope.id) : undefined
      if (!pending) return
      clearTimeout(pending.timer)
      connection.pending.delete(envelope.id!)
      if (envelope.type === "ack") pending.resolve(envelope.result)
      else pending.reject(new Error(envelope.message))
      maybeIdle(connection)
    }
  }

  return {
    subscribe(machine, topic, listener) {
      const connection = connectionFor(machine)
      const key = topicKey(topic)
      let subscription = connection.byKey.get(key)
      if (!subscription) {
        subscription = { id: `s${++nextId}`, key, topic, listeners: new Set(), snapshot: null }
        connection.byKey.set(key, subscription)
        connection.subscriptions.set(subscription.id, subscription)
        sendEnvelope(connection, subscribeEnvelope(subscription))
      } else if (subscription.snapshot) {
        // A second watcher of a topic already held starts from what is held.
        listener.snapshot?.(subscription.snapshot)
      }
      subscription.listeners.add(listener)
      if (connection.unavailable) listener.unavailable?.(connection.unavailable)
      void connect(connection)
      const held = subscription
      return () => {
        if (!held.listeners.delete(listener) || held.listeners.size > 0) return
        connection.subscriptions.delete(held.id)
        connection.byKey.delete(held.key)
        sendEnvelope(connection, { type: "unsubscribe", id: held.id })
        maybeIdle(connection)
      }
    },

    command(machine, command, options) {
      const connection = connectionFor(machine)
      if (connection.unavailable) return Promise.reject(connection.unavailable)
      const id = `c${++nextId}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          connection.pending.delete(id)
          reject(new Error(`${machine} did not answer within ${Math.round((options?.timeoutMs ?? COMMAND_TIMEOUT_MS) / 1000)} s.`))
          maybeIdle(connection)
        }, options?.timeoutMs ?? COMMAND_TIMEOUT_MS)
        const pending: PendingCommand = { command, sent: false, resolve, reject, timer }
        connection.pending.set(id, pending)
        pending.sent = sendEnvelope(connection, { type: "command", id, command })
        void connect(connection)
      })
    },

    current(machine, topic) {
      return connections.get(machine)?.byKey.get(topicKey(topic))?.snapshot ?? null
    },

    dispose() {
      disposed = true
      for (const connection of [...connections.values()]) {
        rejectPending(connection, new Error("Shutting down."))
        drop(connection)
      }
    },
  }
}
