/**
 * How Kanna's instructions reach a Codex model: as `additionalContext` on
 * every `turn/start`, in named parts.
 *
 * They used to go in `collaborationMode.settings.developer_instructions`. From
 * GPT-6 on, the model catalog has mode text of its own, and Codex sends that
 * in place of the client's: in default mode the model never saw a word of
 * Kanna's. `developerInstructions` on `thread/start` does arrive, but Codex
 * ignores it on resume and fork, so it can neither reach an existing chat nor
 * change in one. T3 Code sends its instructions this way too
 * (`CodexDeveloperInstructions.ts`).
 *
 * Codex keeps the parts it has sent and sends one again only when its value
 * changes, so the same map on every turn costs nothing after the first. Checked
 * against the requests real Codex binaries make (`codex-instructions.e2e.ts`):
 *
 * - before 0.137 (last seen missing in 0.130): no `additionalContext`.
 * - before 0.171: compaction drops the parts and Codex does not know it.
 *   They are put back by hand (`contextItems`).
 * - before 0.174: Codex forgets on resume and fork what the thread was sent,
 *   and sends it all again. The parts the thread still holds are read from its
 *   rollout and left out (`partsHeldByRollout`).
 */

import { readFile } from "node:fs/promises"
import { kannaInstructionSections } from "./harness-instructions"

export interface CodexContextEntry {
  /** Sent as a developer message. `untrusted` is sent as the user's. */
  kind: "application" | "untrusted"
  value: string
}

export type CodexAdditionalContext = Record<string, CodexContextEntry>

/**
 * Codex cuts a value at 1,000 tokens, counted as UTF-8 bytes over 4, and does
 * not say so. The margin is for the notice it would put in the cut.
 */
export const CODEX_CONTEXT_VALUE_MAX_BYTES = 3_900

/** Codex sends the parts in key order, so the names carry it. A new part must not renumber the others: a renamed key is sent again. */
const PART_ORDER = {
  attribution: "01",
  chat_links: "02",
  files: "03",
  chats: "04",
  delegator: "05",
  visualizations: "06",
  commands: "07",
} as const

/**
 * What a chat that is not a delegator is told in the delegator's place. A
 * part that is left out stays in the thread's history, so a chat that stopped
 * being one would go on reading that it is. Only a new value replaces it.
 */
export const CODEX_NOT_DELEGATOR = "This chat is not a delegator: do the work here yourself. If you were told earlier that it is one, that no longer holds."

export function buildCodexAdditionalContext(agentId: string, options?: { delegator?: boolean; cliCommand?: string }): CodexAdditionalContext {
  const sections: Array<{ name: keyof typeof PART_ORDER; text: string }> = kannaInstructionSections(agentId, options)
  if (!options?.delegator) sections.push({ name: "delegator", text: CODEX_NOT_DELEGATOR })
  const parts = sections.flatMap(({ name, text }) => splitByBytes(text, CODEX_CONTEXT_VALUE_MAX_BYTES).map((value, index, pieces) => {
    const key = `kanna_${PART_ORDER[name]}_${name}${pieces.length > 1 ? `_${index + 1}` : ""}`
    return [key, { kind: "application", value }] as const
  }))
  return Object.fromEntries(parts.sort(([left], [right]) => (left < right ? -1 : 1)))
}

/**
 * `text` in pieces of at most `max` bytes, cut before a `## ` heading where
 * one fits and between lines otherwise. Joined with newlines they are `text`.
 */
export function splitByBytes(text: string, max: number): string[] {
  const size = (value: string) => Buffer.byteLength(value, "utf8")
  const blocks = text.split(/\n(?=## )/).flatMap((block) => (size(block) > max ? block.split("\n") : [block]))
  const pieces: string[] = []
  for (const block of blocks) {
    const last = pieces.at(-1)
    if (last !== undefined && size(last) + 1 + size(block) <= max) pieces[pieces.length - 1] = `${last}\n${block}`
    else pieces.push(block)
  }
  return pieces
}

/** What this Codex does with `additionalContext`. */
export interface CodexContextSupport {
  accepted: boolean
  keptByCompaction: boolean
  rememberedOnResume: boolean
}

/** From the `userAgent` of the `initialize` reply: `kanna_desktop/0.177.3 (Ubuntu …)`. An unreadable one is taken as current. */
export function codexContextSupport(userAgent: unknown): CodexContextSupport {
  const match = typeof userAgent === "string" ? /\/(\d+)\.(\d+)\.\d+/.exec(userAgent) : null
  const from = (minor: number) => !match || Number(match[1]) > 0 || Number(match[2]) >= minor
  return { accepted: from(137), keptByCompaction: from(171), rememberedOnResume: from(174) }
}

/** As Codex writes a part into the thread. */
function contextMessageText(key: string, entry: CodexContextEntry) {
  return `<${key}>${entry.value}</${key}>`
}

/**
 * The keys of `context` the thread already holds with these values, from its
 * rollout file. Only what follows the last compaction is in the thread; a
 * compaction's own line carries the history it kept.
 */
export function partsHeldByRollout(rollout: string, context: CodexAdditionalContext): Set<string> {
  const compacted = rollout.lastIndexOf('"type":"compacted"')
  const live = compacted < 0 ? rollout : rollout.slice(rollout.lastIndexOf("\n", compacted) + 1)
  return new Set(Object.entries(context).flatMap(([key, entry]) => {
    const latest = live.lastIndexOf(`<${key}>`)
    const written = JSON.stringify(contextMessageText(key, entry)).slice(1, -1)
    return latest >= 0 && live.startsWith(written, latest) ? [key] : []
  }))
}

/**
 * A thread's rollout with what it was forked from in front. From about 0.159 a
 * fork's own file starts empty, and names the thread it came from and the first
 * line it left out. Empty when a file is gone: the parts are then sent again.
 */
export async function readRollout(path: string): Promise<string> {
  const own = await readFile(path, "utf8").catch(() => "")
  const fork = /"forked_from_id":"([\w-]+)","forked_from_ordinal_exclusive":(\d+)/.exec(own.slice(0, Math.max(0, own.indexOf("\n"))))
  const home = /^(.*)\/(?:archived_)?sessions\//.exec(path)?.[1]
  if (!fork || !home) return own
  const [parent] = await Array.fromAsync(new Bun.Glob(`{sessions,archived_sessions}/**/*${fork[1]}.jsonl`).scan({ cwd: home, absolute: true })).catch(() => [])
  if (!parent || parent === path) return own
  const before = (await readRollout(parent)).split("\n").filter((line) => Number(/"ordinal":(\d+)/.exec(line)?.[1] ?? 0) < Number(fork[2]))
  return `${before.join("\n")}\n${own}`
}

/** `thread/inject_items` items that put parts back after a compaction dropped them. */
export function contextItems(context: CodexAdditionalContext) {
  return Object.entries(context).map(([key, entry]) => ({
    type: "message" as const,
    role: "developer" as const,
    content: [{ type: "input_text" as const, text: contextMessageText(key, entry) }],
  }))
}
