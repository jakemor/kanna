import { createHash } from "node:crypto"
import type { ChatRecord } from "./events"

/** How 0.92.0 titled a link chat, before `peerMachine` existed. The caller is a DNS label. */
const LEGACY_LINK_TITLE = /^Peer: ([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/
/** Link chat generations to try: one per time the user deleted that machine's link chat. */
const LEGACY_GENERATIONS = 8

/**
 * The machine a link chat stands for, or undefined for any other chat.
 *
 * Link chats made by 0.92.0, before `peerMachine` existed, carry the caller
 * only in their title, "Peer: <caller>". For those the caller is read from
 * the title, and believed only when the chat's id is the one that caller's
 * link chat would have (`peerLinkChatId`), so a chat the user happens to
 * name "Peer: something" is left alone. The id's seed is repeated here, not
 * imported, because `peer-handler.ts` reaches the orchestrator and this is
 * read by the read models; `peer-link-machine.test.ts` holds the two equal.
 */
export function linkChatMachine(chat: Pick<ChatRecord, "id" | "title" | "peerMachine">): string | undefined {
  if (chat.peerMachine) return chat.peerMachine
  const caller = LEGACY_LINK_TITLE.exec(chat.title)?.[1]
  if (!caller) return undefined
  for (let generation = 0; generation < LEGACY_GENERATIONS; generation += 1) {
    const hex = createHash("sha256").update(`peer-link:${caller}:${generation}`).digest("hex")
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
    if (id === chat.id) return caller
  }
  return undefined
}

/**
 * The title to show for a chat: a legacy link chat's without its "Peer: "
 * prefix, since the machine icon now says what the prefix did.
 */
export function shownChatTitle(chat: Pick<ChatRecord, "id" | "title" | "peerMachine">): string {
  return !chat.peerMachine && linkChatMachine(chat) ? chat.title.slice("Peer: ".length) : chat.title
}
