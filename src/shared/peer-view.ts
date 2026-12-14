/**
 * The id under which the main machine shows a chat that runs on another of
 * the account's machines and that it did not start: `peer.<machine>.<chatId>`.
 * No chat on this machine has it (chat ids are UUIDs, machines DNS labels,
 * neither holds a dot), so the router knows to relay it (server/peer-relay.ts)
 * and the client knows not to look for it in the sidebar. Opened read-only.
 */

const PEER_VIEW_ID = /^peer\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.([0-9A-Za-z-]{1,64})$/

export function peerViewChatId(machine: string, chatId: string) {
  return `peer.${machine}.${chatId}`
}

export function parsePeerViewChatId(id: string | null | undefined): { machine: string; chatId: string } | null {
  const match = id ? PEER_VIEW_ID.exec(id) : null
  return match ? { machine: match[1]!, chatId: match[2]! } : null
}
