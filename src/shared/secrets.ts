/**
 * Secrets an agent asked the user for (`request_secrets`), stored in the
 * keychain of the machine running Kanna, one namespace per project.
 *
 * Values cross the wire once, client to server, in `secrets.submit`,
 * `secrets.set` or `secrets.stage` (one attached to a message), and nothing sends one back: the tool result, the transcript,
 * snapshots and `secrets.list` carry names only. An agent uses a value by name
 * through `kanna secret exec`, which puts it in a child process's environment.
 *
 * A value never reaches a client or a model after that, but it does move
 * between chats: a chat uses the secrets of the chat that sent it work
 * (`server/secret-chain.ts`), and a chat imports one from a chat it handed
 * work to. Between two machines it travels encrypted to the receiving one
 * (`server/peer-secrets.ts`).
 */

import type { ChatAttachment } from "./types"

/** Environment-variable style, so a key is also the variable it becomes. */
export const SECRET_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/

/** Longest key. Keychain service names hold far more; this keeps rows readable. */
export const SECRET_KEY_MAX_LENGTH = 128

/** Longest value, in characters. A PEM private key is a few KB. */
export const SECRET_VALUE_MAX_LENGTH = 64 * 1024

/** Most fields one request can ask for. */
export const SECRET_REQUEST_MAX_FIELDS = 20

export function isSecretKey(key: string) {
  return key.length <= SECRET_KEY_MAX_LENGTH && SECRET_KEY_PATTERN.test(key)
}

/** Longest request title. It is the form's heading, a few words. */
export const SECRET_REQUEST_TITLE_MAX_LENGTH = 60

/** One value the agent asks for. `secret` defaults to true and `optional` to false. */
export interface SecretFieldRequest {
  key: string
  label?: string
  /**
   * Instructions: where to find the value or how to make it. Shown in full
   * behind an info button on the field's row, never as the placeholder,
   * which clipped it mid-sentence.
   */
  description?: string
  /** Masked in the form. False for what is not sensitive: a client ID, a region. */
  secret?: boolean
  /** The user can skip it and still save the rest. */
  optional?: boolean
}

/**
 * The `request_secrets` call's input, as the transcript keeps it. `title` is
 * the form's heading and `reason` the longer why, behind an info button.
 * Calls made before `title` existed have only `reason`, which was the whole
 * heading: `secretRequestHeading` splits one of those.
 */
export interface RequestSecretsInput {
  title?: string
  reason?: string
  fields: SecretFieldRequest[]
}

/**
 * The form's heading and the detail behind its info button. With no title,
 * the reason's first sentence is the heading and the rest is the detail, so
 * an old request reads short too. Both can be empty.
 */
export function secretRequestHeading(input: Pick<RequestSecretsInput, "title" | "reason">): { title: string; detail: string } {
  const title = input.title?.trim() ?? ""
  const reason = input.reason?.trim() ?? ""
  if (title) return { title, detail: reason }
  // A sentence ends at . ! or ? before a space and a capital, which keeps
  // "v1.2" and "kanna.sh" whole.
  const sentence = /^(.+?[.!?])\s+(?=[A-Z"'(`])(.+)$/s.exec(reason)
  let head = sentence ? sentence[1]! : reason
  let rest = sentence ? sentence[2]!.trim() : ""
  // A first sentence too long for a heading splits again at its colon,
  // semicolon or dash: "X can't do Y: because Z." heads with "X can't do Y".
  if (head.length > SECRET_REQUEST_TITLE_MAX_LENGTH) {
    const clause = /^(.{8,}?)(?::|;|\s[—–])\s+(.+)$/s.exec(head)
    if (clause && clause[1]!.length <= SECRET_REQUEST_TITLE_MAX_LENGTH * 1.5) {
      head = clause[1]!
      const after = clause[2]!.charAt(0).toUpperCase() + clause[2]!.slice(1)
      rest = rest ? `${after} ${rest}` : after
    }
  }
  return { title: head.replace(/\.$/, ""), detail: rest }
}

/** Heading and detail as one line, for a tooltip or a screen reader. */
export function secretRequestSummary(input: Pick<RequestSecretsInput, "title" | "reason">) {
  const { title, detail } = secretRequestHeading(input)
  if (!detail) return title
  return /[.!?:]$/.test(title) ? `${title} ${detail}` : `${title}. ${detail}`
}

/**
 * What the agent gets back and the transcript keeps: names, never values.
 * `discarded` is the turn stopping while the form was open.
 */
export interface RequestSecretsToolResult {
  saved: string[]
  skipped: string[]
  cancelled?: boolean
  discarded?: boolean
}

/**
 * A secret the user attached to a message, as the draft, the queue, the
 * transcript and the prompt carry it (`ChatAttachment.secret`). The value is
 * not here and never was: it went to the server alone, in `secrets.stage`,
 * when the chip was added.
 *
 * Until the message's turn starts the value is held apart from the project's
 * secrets (`SecretsService.stage`), so a chip that is removed, or a message
 * that is never sent, changes nothing the project already has.
 */
export interface AttachedSecret {
  /**
   * Its name. Absent on one given a description, until its turn starts and
   * it is saved under a temporary name (`TEMPORARY_SECRET_KEY`).
   */
  key?: string
  /** What the user wrote, when it was not a name. The agent picks the name. */
  description?: string
  /** The user agreed to replace the project's secret of this name. */
  replace?: boolean
  /** The turn started and the value was gone, so nothing was saved. */
  lost?: boolean
}

/** Most secrets one message can carry: as many as one `kanna secret exec` takes. */
export const ATTACHED_SECRETS_MAX = SECRET_REQUEST_MAX_FIELDS

export const SECRET_DESCRIPTION_MAX_LENGTH = 200

/** The name a described secret is saved under until the agent names it. */
export const TEMPORARY_SECRET_KEY = /^ATTACHED_SECRET_[A-Z0-9]{6}$/

export type SecretLabel =
  /** `changed` when the name is not letter for letter what was typed: the form shows it before adding. */
  | { kind: "name"; key: string; changed: boolean }
  | { kind: "description"; description: string }
  | { kind: "invalid"; problem: string }

/**
 * What the form's "Name or description" means. A `_` makes it a name, put
 * into the form a name takes; anything else is a description, and the agent
 * names it. The iOS app has the same rule, tested with the same cases.
 */
export function parseSecretLabel(text: string): SecretLabel {
  const label = text.trim().replace(/\s+/g, " ")
  if (!label) return { kind: "invalid", problem: "Name or describe it" }
  if (!label.includes("_")) {
    if (label.length > SECRET_DESCRIPTION_MAX_LENGTH) return { kind: "invalid", problem: `Keep it under ${SECRET_DESCRIPTION_MAX_LENGTH} characters` }
    return { kind: "description", description: label }
  }
  const key = label.toUpperCase().replace(/[^A-Z0-9_]+/g, "_").replace(/^[^A-Z]+/, "")
  if (!key) return { kind: "invalid", problem: "A name needs a letter" }
  if (key.length > SECRET_KEY_MAX_LENGTH) return { kind: "invalid", problem: `Keep it under ${SECRET_KEY_MAX_LENGTH} characters` }
  return { kind: "name", key, changed: key !== label }
}

/** `secrets.stage`'s ack. `taken` held nothing: ask to replace, or for another name. */
export type StageSecretResult =
  | { status: "staged"; attachment: ChatAttachment }
  | { status: "taken"; key: string }

export type SecretBackendKind = "keychain" | "libsecret" | "file"

export interface SecretSummary {
  key: string
  savedAt: number
  /** The chat whose request saved it. Absent when it was set from Settings. */
  chatId?: string
  /** That chat's title, when it still exists. */
  chatTitle?: string
  /** What the user wrote when they attached it without naming it. */
  description?: string
}

export interface ProjectSecrets {
  projectId: string
  title: string
  localPath: string
  secrets: SecretSummary[]
}

/** `secrets.list`, and the reply to `secrets.set` and `secrets.delete`. */
export interface SecretsListResult {
  backend: SecretBackendKind
  /** Projects with at least one secret, by title. Keys sorted. */
  projects: ProjectSecrets[]
}
