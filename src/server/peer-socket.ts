/**
 * The main machine's read-only WebSocket on a worker (peerApi >= 2): what the
 * worker lets it do (ws-router.ts enforces it) and how the socket ends, which
 * both ends need to agree on (peer-socket-pool.ts is main's end).
 *
 * The socket is opened with a connect token kanna.sh minted for main
 * (connect-token.ts, `peerCaller`). It reads chats and the chat list, and
 * nothing else: no terminal, file system, setting, or write. Writes go
 * through the peer tools over HTTP, where each one is scoped and audited
 * (peer-handler.ts).
 */

import type { ClientCommand, SubscriptionTopic } from "../shared/protocol"

/**
 * How long a peer socket lives, from its token's mint. The token is checked
 * only at the upgrade, so without this a machine that stopped being main
 * would keep reading for as long as the socket stayed up. Main mints again
 * through kanna.sh, which asks who is main, and picks up where it was.
 */
export const PEER_SOCKET_LEASE_MS = 60_000

/** The worker's close code when the lease runs out: main mints and reconnects at once. */
export const PEER_SOCKET_LEASE_CLOSE = 4001
/**
 * The worker's close code when the caller lost its standing: another machine
 * called as main, or the user deleted the caller's link chat. Main backs off
 * before it tries again, and kanna.sh refuses it if it is no longer main.
 */
export const PEER_SOCKET_REVOKED_CLOSE = 4003

/** The topics a peer socket may subscribe to. */
export const PEER_TOPICS: ReadonlySet<SubscriptionTopic["type"]> = new Set(["sidebar", "chat"])

/**
 * The commands a peer socket may send: reads of what its subscriptions show.
 * Not `chat.getEntryDebugRaw` (raw provider JSON), and nothing that writes.
 */
export const PEER_COMMANDS: ReadonlySet<ClientCommand["type"]> = new Set([
  "system.ping",
  "chat.loadOlder",
  "chat.getToolEntries",
  "chat.getPreview",
  "chat.touchedFiles",
  "peer.readFile",
  "peer.readMedia",
])
