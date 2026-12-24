import type { ClientCommand } from "../../shared/protocol"
import type { ChatAttachment } from "../../shared/types"
import { parseSecretLabel, type StageSecretResult } from "../../shared/secrets"
import type { SocketStatus } from "../app/socket"

/*
 * Attaching a secret to a message. The value goes to the server by itself,
 * the moment its chip is added, and what comes back is a reference. That
 * reference is all the composer, the draft in localStorage and the send ever
 * hold.
 */

/** The parts of `KannaSocket` this needs. */
export interface SecretSocket {
  command: <TResult = unknown>(command: ClientCommand) => Promise<TResult>
  onStatus: (listener: (status: SocketStatus) => void) => () => void
}

export interface SecretDraft {
  label: string
  value: string
  replace?: boolean
}

function isConnected(socket: SecretSocket) {
  let connected = false
  socket.onStatus((status) => { connected = status === "connected" })()
  return connected
}

/**
 * Sends one secret to be held for the message. Refused while the socket is
 * down: a command sent then waits in memory and goes out on reconnect, by
 * which time the form, and whoever could remove the chip, may be gone.
 */
export async function stageSecret(
  socket: SecretSocket,
  draft: SecretDraft,
  target: { stagedId?: string; chatId?: string | null; projectId?: string | null },
): Promise<StageSecretResult> {
  if (!isConnected(socket)) throw new Error("Kanna is offline. Secrets are never kept in the browser, so reconnect to add one.")
  const value = draft.value.trim()
  return await socket.command<StageSecretResult>({
    type: "secrets.stage",
    label: draft.label,
    ...(value ? { value } : {}),
    ...(target.stagedId ? { stagedId: target.stagedId } : {}),
    ...(draft.replace ? { replace: true } : {}),
    ...(target.chatId ? { chatId: target.chatId } : {}),
    ...(target.projectId ? { projectId: target.projectId } : {}),
  })
}

/** Has the server forget the secrets among `attachments`. One it can't be told of now expires there on its own. */
export function unstageSecrets(socket: SecretSocket | undefined, attachments: ChatAttachment[]) {
  const stagedIds = attachments.flatMap((attachment) => (attachment.kind === "secret" ? [attachment.id] : []))
  if (!socket || stagedIds.length === 0) return
  void socket.command({ type: "secrets.unstage", stagedIds }).catch(() => undefined)
}

/** The line under the form: what stands in the way, or what adding it will do. */
export function describeSecretDraft(draft: Pick<SecretDraft, "label" | "value">, options: { keepsValue: boolean; usedKeys: string[] }): { problem: string | null; hint: string | null } {
  const label = parseSecretLabel(draft.label)
  if (label.kind === "invalid") return { problem: label.problem, hint: null }
  const hint = label.kind === "description" ? "The agent will pick a name for it." : label.changed ? `Will be named ${label.key}` : null
  if (label.kind === "name" && options.usedKeys.includes(label.key)) return { problem: `This message already has ${label.key}`, hint }
  if (!draft.value.trim() && !options.keepsValue) return { problem: "Enter its value", hint }
  return { problem: null, hint }
}
