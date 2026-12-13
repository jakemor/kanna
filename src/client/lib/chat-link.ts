import type { CloudMachineSummary } from "../../shared/cloud-api"
import type { SidebarChatRow } from "../../shared/types"
import { findCurrentMachine, useConnectionStore } from "../stores/connectionStore"
import { copyTextToClipboard } from "./clipboard"

/** What a chat's link is built from, besides the chat: where the page is and what it knows of the Fleet. */
export interface ChatLinkContext {
  /** `window.location.origin`. */
  pageOrigin: string
  /** `window.location.host`, to find the machine a kanna.sh page is on. */
  pageHost: string
  machines: CloudMachineSummary[]
  /** The machine serving the page, when the page knows (localhost, Kanna for Mac). */
  thisMachine: string | null
  /** The machine Kanna for Mac's window shows. */
  showingMachine: string | null
}

/**
 * The URL that opens a chat for whoever is handed it, not just this browser.
 *
 * - A chat that runs on another machine of the Fleet, once it has started
 *   there: that machine's Cloud URL with the chat's id on it, so the link
 *   opens where the work is.
 * - Any other chat: this machine's Cloud URL when it is on Kanna Cloud, so a
 *   link copied on localhost or in Kanna for Mac works from anywhere.
 * - Off Kanna Cloud, or before the Fleet list loads: the page's own origin.
 */
export function chatLinkUrl(
  row: Pick<SidebarChatRow, "chatId" | "remoteMachine" | "remoteChatId">,
  context: ChatLinkContext,
): string {
  const machineOrigin = (subdomain: string | null) => subdomain
    ? context.machines.find((machine) => machine.subdomain === subdomain)?.appOrigin
    : undefined

  if (row.remoteMachine && row.remoteChatId) {
    const remoteOrigin = machineOrigin(row.remoteMachine)
    if (remoteOrigin) return joinChatPath(remoteOrigin, row.remoteChatId)
  }

  // Kanna for Mac names the machine its window shows; a localhost page names
  // itself; a kanna.sh page is on the machine whose origin it has.
  const pageMachineOrigin = machineOrigin(context.showingMachine ?? context.thisMachine)
    ?? findCurrentMachine(context.machines, context.pageHost)?.appOrigin
  return joinChatPath(pageMachineOrigin ?? context.pageOrigin, row.chatId)
}

function joinChatPath(origin: string, chatId: string) {
  return `${origin.replace(/\/+$/, "")}/chat/${encodeURIComponent(chatId)}`
}

/**
 * Copies a chat's link (`chatLinkUrl`). Reads the Fleet when called, not on
 * every render of every row that offers it. Resolves false when nothing
 * reached the clipboard.
 */
export function copyChatLink(row: Pick<SidebarChatRow, "chatId" | "remoteMachine" | "remoteChatId">): Promise<boolean> {
  const { machines, thisMachine, showingMachine } = useConnectionStore.getState()
  const url = chatLinkUrl(row, {
    pageOrigin: window.location.origin,
    pageHost: window.location.host,
    machines,
    thisMachine,
    showingMachine,
  })
  return copyTextToClipboard(url)
}
