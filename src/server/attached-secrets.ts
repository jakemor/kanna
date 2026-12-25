import type { ChatAttachment } from "../shared/types"
import { TEMPORARY_SECRET_KEY } from "../shared/secrets"
import { kannaCliCommand } from "./secrets"

/**
 * What an agent is told about the secrets attached to a message: names,
 * descriptions and how to use them. Wire-only, like the other notices
 * (`startTurn`): the transcript keeps the attachments, and draws them as
 * chips. It is in the prompt and spells the commands out, rather than leaning
 * on the session instructions or a tool, because Grok has no Kanna tools and
 * Cursor's instructions ride the prompt too.
 *
 * `remote` is for a chat whose work runs on another machine: the secrets are
 * saved on this one, and `kanna secret exec` there borrows them while the turn
 * runs (`secret-chain.ts`). This machine's path to `kanna` means nothing there.
 */
export function buildAttachedSecretsNotice(attachments: ChatAttachment[], options?: { remote?: boolean }): string | null {
  const secrets = attachments.flatMap((attachment) => (attachment.kind === "secret" ? [attachment.secret ?? {}] : []))
  if (secrets.length === 0) return null
  const saved = secrets.flatMap(({ key, description, lost }) => (key && !lost ? [{ key, description }] : []))
  const lost = secrets.filter((secret) => secret.lost)
  const unnamed = saved.filter(({ key }) => TEMPORARY_SECRET_KEY.test(key))
  const cli = options?.remote ? "kanna" : kannaCliCommand()
  // A description is the user's text: on one line, and unable to close the block.
  const quote = (text: string) => JSON.stringify(text.replace(/[<>]/g, ""))
  return [
    "<system-message>",
    ...(saved.length > 0 ? [
      `The user attached ${saved.length === 1 ? "a secret" : "secrets"} to this message. The values are saved for this project and hidden from you; use them by name:`,
      ...saved.map(({ key, description }) => `- ${key}${description ? `: ${quote(description)}` : ""}`),
      `Run a command with them set as environment variables: ${cli} secret exec ${saved.map(({ key }) => key).join(" ")} -- <command>`,
      ...(options?.remote ? ["They are saved on the machine that sent this work, and usable here while this turn runs. If `kanna` is not on PATH, list_secrets gives the command to run it by."] : []),
      "Don't print, echo or log a value, or write one to a file, a commit or a reply.",
    ] : []),
    ...(unnamed.length > 0 ? [
      `${unnamed.map(({ key }) => key).join(", ")} ${unnamed.length === 1 ? "is a temporary name" : "are temporary names"}: the user described the secret and left the name to you. Give it the environment variable's name that fits, once, before you use it: ${cli} secret rename ${unnamed[0]!.key} NEW_NAME (or the rename_secret tool). It works under the temporary name too.`,
    ] : []),
    ...lost.map(({ key, description }) => `The user also attached ${description ? quote(description) : key ?? "a secret"}, but its value could not be saved. Tell them, and ask for it again if you need it.`),
    "</system-message>",
  ].join("\n")
}
