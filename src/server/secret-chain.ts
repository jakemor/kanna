/**
 * Whose secrets a chat may use beyond its own project's: those of the chat
 * that sent it the work, then of the chat that sent that one its work, and so
 * on up. A delegate gets what its delegator has and no more: one project per
 * chat on the way up, never the rest of the machine's keychain.
 *
 * Nothing is copied. A chat reads through to its sender's secrets while its
 * turn runs (`kanna secret exec`, `list_secrets`), and the value lands in
 * no store of its own. The rule is about the chat tree and nothing else, so a
 * sub-chat in another project and a chat on another machine get the same
 * thing. Another machine is only a longer way to ask: when the sender is a
 * link chat (`peer-handler.ts`), the machine it stands for is asked, and
 * answers while it is running that chat's turn (`peer-turn.ts`).
 *
 * The other direction is `ChatOrchestrator.importSecret`: a chat copies a
 * secret out of a chat it delegated to, on purpose and by name.
 */

import type { MessageSource } from "../shared/types"
import type { EventStore } from "./event-store"
import type { ChatRecord } from "./events"
import type { SecretsService } from "./secrets"

/** How far back a chat's last prompt is looked for, when it has no turn running to say who sent it. */
const PROMPT_SEARCH_ENTRIES = 2_000

/** A name a chat can use from further up, and where it would come from. */
export interface SenderSecretName {
  key: string
  from: string
}

/** The other machine's part, on a worker. See `createPeerHandler`. */
export interface RemoteLender {
  /** The machine a chat stands for, when it is a link chat. */
  machineOf(chat: ChatRecord): string | null
  /** The names that machine said the chat it sent work to can use. */
  offered(chatId: string): string[]
  /** Asks that machine for values, for the chat it sent work to. Resolves with those it has; rejects when it does not answer. */
  pull(chatId: string, keys: string[]): Promise<Record<string, string>>
}

type Lender =
  | { kind: "project"; projectId: string; from: string }
  | { kind: "machine"; machine: string; chatId: string }

export interface SecretChainDeps {
  store: Pick<EventStore, "getChat" | "getClientTranscript" | "getTranscriptLength">
  secrets: () => SecretsService
  /**
   * The chat's running turn: an object that lives exactly as long as the
   * turn, with who sent its message when the user did not. Null with none.
   */
  liveTurn: (chatId: string) => { source?: MessageSource } | null
}

export class SecretChain {
  /** Set on a machine that takes work from another (`server.ts`). */
  remote: RemoteLender | null = null
  /**
   * Values another machine sent for a turn, kept for the rest of it so a
   * second command does not wait on another round trip. Keyed by the turn
   * itself: when the turn is over nothing can reach them, and they go with
   * it. Never written anywhere.
   */
  private readonly lent = new WeakMap<object, Map<string, string>>()

  constructor(private readonly deps: SecretChainDeps) {}

  /**
   * The chat that sent this one the work it is doing: the sender of its
   * running turn, or of its last prompt when no turn is running (a chat that
   * handed work on and is waiting to hear back). A report from a sub-chat is
   * not work from anyone, so the prompt before it counts.
   */
  private senderOf(chatId: string): string | null {
    const live = this.deps.liveTurn(chatId)
    if (live && live.source?.kind !== "report") return live.source?.kind === "agent" ? live.source.chatId : null
    const total = this.deps.store.getTranscriptLength(chatId)
    const { messages } = this.deps.store.getClientTranscript(chatId, Math.max(0, total - PROMPT_SEARCH_ENTRIES))
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const entry = messages[index]!
      if (entry.kind !== "user_prompt" || entry.source?.kind === "report") continue
      return entry.source?.kind === "agent" ? entry.source.chatId : null
    }
    return null
  }

  /** Where the chat's secrets can come from, nearest first. `own` starts with its own project. */
  private lenders(chatId: string, own: boolean): Lender[] {
    const lenders: Lender[] = []
    const projects = new Set<string>()
    const add = (chat: ChatRecord, from: string) => {
      if (projects.has(chat.projectId)) return
      projects.add(chat.projectId)
      lenders.push({ kind: "project", projectId: chat.projectId, from })
    }
    let current = this.deps.store.getChat(chatId)
    if (!current) return lenders
    if (own) add(current, "this chat's project")
    const seen = new Set([current.id])
    for (;;) {
      const senderId = this.senderOf(current.id)
      const sender = senderId && !seen.has(senderId) ? this.deps.store.getChat(senderId) : null
      if (!sender) return lenders
      seen.add(sender.id)
      const machine = this.remote?.machineOf(sender)
      if (machine) {
        // The chain goes on over there, where this machine cannot follow it.
        lenders.push({ kind: "machine", machine, chatId: current.id })
        return lenders
      }
      add(sender, `chat "${sender.title}"`)
      current = sender
    }
  }

  /**
   * The values of `keys` from up the chain, for a command in the chat's
   * turn. Only while a turn is running: the turn is the grant, and there is
   * nothing else to revoke. Names found nowhere come back in `missing`.
   */
  async borrow(chatId: string, keys: string[]) {
    const turn = this.deps.liveTurn(chatId)
    if (!turn) throw new Error("A chat can use its sender's secrets only while its turn is running.")
    return this.find(chatId, keys, false, turn)
  }

  /**
   * What this machine hands a chat on another machine: `chatId` is the local
   * chat that stands for it (`ChatRecord.remote`), so its own project counts,
   * and then the chain above it as for any chat.
   */
  async lend(chatId: string, keys: string[]) {
    return (await this.find(chatId, keys, true, null)).values
  }

  private async find(chatId: string, keys: string[], own: boolean, turn: object | null) {
    const values: Record<string, string> = {}
    const from: Record<string, string> = {}
    const held = turn ? this.lent.get(turn) : undefined
    for (const key of keys) {
      const value = held?.get(key)
      if (value !== undefined) values[key] = value
    }
    const lenders = this.lenders(chatId, own)
    for (const lender of lenders) {
      const missing = keys.filter((key) => !(key in values))
      if (missing.length === 0) break
      if (lender.kind === "project") {
        const saved = new Set((await this.deps.secrets().list(lender.projectId)).map((secret) => secret.key))
        const found = missing.filter((key) => saved.has(key))
        if (found.length === 0) continue
        Object.assign(values, await this.deps.secrets().read(lender.projectId, found))
        for (const key of found) from[key] = lender.from
      } else {
        const got = await this.remote!.pull(lender.chatId, missing)
        for (const [key, value] of Object.entries(got)) {
          values[key] = value
          from[key] = lender.machine
          if (!turn) continue
          const cache = this.lent.get(turn) ?? new Map<string, string>()
          cache.set(key, value)
          this.lent.set(turn, cache)
        }
      }
    }
    return {
      values,
      from,
      missing: keys.filter((key) => !(key in values)),
      /** Who was asked, for the error that says where a name was not found. */
      asked: lenders.map((lender) => lender.kind === "project" ? lender.from : lender.machine),
    }
  }

  /**
   * The names the chat can use from up the chain, nearest first and each
   * once. No round trip: another machine's are the ones it offered when the
   * turn started. `own` is for what this machine offers a chat it started on
   * another one.
   */
  async names(chatId: string, own = false): Promise<SenderSecretName[]> {
    const names = new Map<string, string>()
    for (const lender of this.lenders(chatId, own)) {
      const keys = lender.kind === "project"
        ? (await this.deps.secrets().list(lender.projectId)).map((secret) => secret.key)
        : this.remote!.offered(lender.chatId)
      for (const key of keys) {
        if (!names.has(key)) names.set(key, lender.kind === "project" ? lender.from : lender.machine)
      }
    }
    return [...names].map(([key, from]) => ({ key, from }))
  }
}
