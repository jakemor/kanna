/**
 * The worker's side of delegation: `POST /api/peer/tools/<name>` runs one chat
 * tool for the account's main machine (`peer-client.ts` is the caller).
 *
 * The only way in is kanna.sh's forward route, which checks the caller is the
 * account's main machine and sends the request with this machine's proxy
 * secret and a header naming the caller. This machine cannot check who is
 * main any other way, so it trusts that header behind the secret, as it
 * trusts the proxy for browser traffic. Everything else under the prefix gets
 * the same plain 404, whoever asks: a browser through the proxy, a local
 * request, the raw tunnel. None may learn the path exists.
 *
 * The caller acts as a link chat, named for the caller, made on its first
 * `create_chat` or `fork_chat`. The chats it starts are created by the link
 * chat, which gives three things for free: it can write only to those
 * (`createdByChatId`), the depth limit counts them under one root
 * (`ChatOrchestrator.checkDepth`), and their turns are an agent's, so
 * they are refused every prompt for the user (`requestToolInput`). The link
 * chat's transcript is the audit log: one row per chat started, forked,
 * messaged or stopped.
 *
 * A call that starts a chat or sends a message can arrive twice: the caller
 * retries when no answer reached it, and the first try may have landed. Each
 * such call carries a key (`PEER_CALL_KEY_FIELD`), and a key runs once. See
 * `once`, and the two tools below for what holds across a restart.
 *
 * Secrets cross here too, both ways, and only for chats the caller started.
 * A chat here uses a secret of the chat that sent it work: its request waits
 * in `read_chat`'s answer for the caller, which sends the value with
 * `lend_secrets` (`secret-chain.ts`). And the caller imports one saved here
 * with `get_secret`. Values travel encrypted to a one-time key
 * (`peer-secrets.ts`); the names do not need to be.
 */

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { PEER_API_VERSION, PEER_CALLER_HEADER, CLOUD_PEER_TOOLS_PATH } from "../shared/cloud-api"
import type { PeerTurnEvent } from "../shared/protocol"
import type { ChatChange, ChatCommands } from "./chat-commands"
import type { CloudRequestClass } from "./cloud/guard"
import type { CloudIdentity } from "./cloud/identity"
import type { EventStore } from "./event-store"
import type { ChatRecord } from "./events"
import { listChats as LIST_CHATS, ORCHESTRATION_TOOLS, readChat as READ_CHAT } from "./kanna-orchestration-tools"
import { KannaToolRuntime, type KannaToolDefinition } from "./kanna-tools"
import type { ChatOrchestrator } from "./orchestrator"
import { PEER_CALL_KEY_FIELD } from "./peer-client"
import { linkChatMachine } from "./peer-link-machine"
import { readCapped } from "./read-capped"
import { createSecretsInbox, PeerSecretsError, sealSecrets } from "./peer-secrets"
import type { RemoteLender } from "./secret-chain"
import { buildSecretsList, type SecretsService } from "./secrets"
import { timestamped } from "./transcript"
import { isSecretKey, SECRET_REQUEST_MAX_FIELDS } from "../shared/secrets"
import { normalizeToolCall } from "../shared/tools"

/** Every path the handler owns. A request under it never reaches another route. */
export const PEER_PATH_PREFIX = "/api/peer/"

/** The same cap kanna.sh's forward route applies, checked again here as the bytes arrive. */
const MAX_BODY_BYTES = 1024 * 1024

/**
 * Served for any chat here, not only those the caller started: reading is
 * what the main machine's user does across the fleet, and a read changes
 * nothing. Writes and secrets keep the creator scope below.
 */
const READ_TOOLS = ["get_context", "list_chats", "read_chat"] as const
type ReadTool = typeof READ_TOOLS[number]
const WRITE_TOOLS = ["create_chat", "fork_chat", "send_message", "cancel_chat"] as const
type WriteTool = typeof WRITE_TOOLS[number]
/** Served here and nowhere else: no agent on this machine has them. `list_secrets` shares a chat tool's name and nothing more. */
const SECRET_TOOLS = ["offer_secrets", "lend_secrets", "get_secret", "list_secrets"]
/**
 * How long a chat here waits for the caller to send a secret. The caller
 * sees the request on its next read of the chat, every 3 s while it runs the
 * chat's turn, so this is five of those. Past it nobody is reading, and the
 * command is told so instead of hanging.
 */
const PULL_TIMEOUT_MS = 15_000
/** Names one caller can offer one chat. More than any project holds. */
const MAX_OFFERED_NAMES = 500

/** What a call's key may be: the caller sends a UUID. */
const CALL_KEY = /^[0-9A-Za-z-]{16,64}$/
/**
 * How long a keyed call's answer is kept in memory for a repeat. The caller
 * retries within a minute or two of a try (a request's deadline plus its
 * longest wait), so this is far past any repeat that finds this process
 * still up. One that comes later, or after a restart, is settled from what
 * the store holds.
 */
const ANSWER_TTL_MS = 60 * 60_000
/** Past this many, the oldest answers go first. */
const MAX_ANSWERS = 500

function definitions(names: readonly string[]): KannaToolDefinition[] {
  return ORCHESTRATION_TOOLS.filter((tool) => names.includes(tool.name))
}

/** A DNS label, as kanna.sh's subdomains are. */
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** What every miss answers: what the raw tunnel says for a path it does not serve. */
export function peerNotFound() {
  return new Response("Not found", { status: 404 })
}

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } })
}

/** A tool call's outcome, kept apart from the Response so one can answer more than one request. */
interface Answer {
  status: number
  body: unknown
}

/**
 * The link chat's id for a caller: stable, so nothing has to store which chat
 * stands for which machine. Laid out as a UUID because a chat's id becomes
 * file names and the store takes nothing else (`CLIENT_CHAT_ID_PATTERN`).
 */
export function peerLinkChatId(caller: string, generation: number) {
  return uuidFrom(`peer-link:${caller}:${generation}`)
}

/**
 * An id fixed by a caller's call key, so a repeat of the call names the same
 * thing the first try did, in any process: the chat a `create_chat` makes
 * (`chat`) or a `fork_chat` does (`fork`), and the audit rows of a
 * `send_message` (`call`, `result`).
 */
export function peerKeyedId(use: "chat" | "fork" | "call" | "result", caller: string, key: string) {
  return uuidFrom(`peer-${use}:${caller}:${key}`)
}

function uuidFrom(seed: string) {
  const hex = createHash("sha256").update(seed).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export interface PeerHandlerDeps {
  store: EventStore
  orchestrator: ChatOrchestrator
  commands: ChatCommands
  /** A getter, because pairing can attach an identity after boot without a restart. */
  identity: () => CloudIdentity | null
  machineName: string
  /** Push the snapshots a call changed. */
  push: (change: ChatChange) => void
  /** This machine's secrets, for `get_secret` and `list_secrets`. A getter: no keychain is touched until one is asked for. */
  secrets: () => SecretsService
  now?: () => number
  /** Tests shorten it. See `PULL_TIMEOUT_MS`. */
  pullTimeoutMs?: number
  /** A chat the caller started began or stopped waiting on a secret: its peer socket is told now (`turnState`). */
  onPull?: (chatId: string) => void
}

/** A chat here waiting on a secret from the caller, as `read_chat` shows it to the caller. */
interface SecretPull {
  id: string
  keys: string[]
  /** The one-time key to encrypt the answer to. */
  key: string
  settle: (values: Record<string, string>) => void
}

function secretNames(value: unknown, max: number): string[] | null {
  if (!Array.isArray(value) || value.length > max) return null
  const names = value.filter((name): name is string => typeof name === "string" && isSecretKey(name))
  return names.length === value.length && new Set(names).size === names.length ? names : null
}

export function createPeerHandler(deps: PeerHandlerDeps) {
  const { store, orchestrator, commands } = deps
  const now = deps.now ?? Date.now
  /** Link chats being made, by caller. See `ensureLinkChat`. */
  const creating = new Map<string, Promise<string>>()
  /** Keyed calls and their answers, oldest first. See `once`. */
  const answers = new Map<string, { at: number; answer: Promise<Answer> }>()
  /** The keys secrets are encrypted to on their way here. */
  const inbox = createSecretsInbox({ now })
  /** Secrets chats here are waiting on, by the chat the caller started. Shown to the caller in `read_chat`. */
  const pulls = new Map<string, Map<string, SecretPull>>()
  /** The names each caller said its chat can use, by that chat. In memory: the next turn's start sends them again. */
  const offered = new Map<string, string[]>()

  /**
   * This machine's part in `SecretChain`: what a chat here can ask of the
   * machine that sent it work. A pull waits to be read: this machine cannot
   * call that one, which reads the chat every few seconds for as long as it
   * runs the chat's turn. So a running turn over there is the whole grant,
   * and with none the wait runs out.
   */
  const lender: RemoteLender = {
    machineOf: (chat) => linkChatMachine(chat) ?? null,
    offered: (chatId) => offered.get(chatId) ?? [],
    pull(chatId, keys) {
      const sender = store.getChat(store.getChat(chatId)?.createdByChatId ?? "")
      const machine = (sender && linkChatMachine(sender)) ?? "The machine that sent this work"
      const id = crypto.randomUUID()
      const waiting = pulls.get(chatId) ?? new Map<string, SecretPull>()
      pulls.set(chatId, waiting)
      return new Promise<Record<string, string>>((resolve, reject) => {
        const done = () => {
          clearTimeout(timer)
          waiting.delete(id)
          if (waiting.size === 0) pulls.delete(chatId)
          deps.onPull?.(chatId)
        }
        const timer = setTimeout(() => {
          done()
          reject(new Error(`${machine} did not send ${keys.join(", ")} within ${Math.round((deps.pullTimeoutMs ?? PULL_TIMEOUT_MS) / 1000)} s. It lends a secret only while it is running this chat's turn there, and only when it can reach this machine.`))
        }, deps.pullTimeoutMs ?? PULL_TIMEOUT_MS)
        waiting.set(id, { id, keys, key: inbox.issue(id).key, settle: (values) => { done(); resolve(values) } })
        deps.onPull?.(chatId)
      })
    },
  }

  /**
   * Runs a keyed call once and gives every repeat the same answer. A repeat
   * that arrives while the first try is still running waits for it, which is
   * the common case: the caller gave up on a slow answer and tried again.
   *
   * In memory, so it holds only while this process is up. A repeat after a
   * restart, or after the answer aged out, reaches `run` again, and `run`
   * must settle it from what the store holds.
   */
  async function once(id: string | null, run: () => Promise<Answer>): Promise<Answer> {
    if (!id) return run()
    const cutoff = now() - ANSWER_TTL_MS
    for (const [key, entry] of answers) {
      if (entry.at > cutoff && answers.size <= MAX_ANSWERS) break
      answers.delete(key)
    }
    let entry = answers.get(id)
    if (!entry) {
      const made = { at: now(), answer: run() }
      entry = made
      answers.set(id, made)
      // A call that threw ran nothing to answer with. The repeat tries again.
      made.answer.catch(() => {
        if (answers.get(id) === made) answers.delete(id)
      })
    }
    return entry.answer
  }

  /**
   * The link chat's id: the first generation whose chat is not deleted. The
   * map is read directly because `store.getChat` hides a deleted chat, and a
   * deleted chat still holds its id. So deleting the link chat cuts the
   * caller off from every chat it started, and its next `create_chat` starts
   * a fresh one.
   *
   * The store's snapshot drops deleted chats, so after a compaction and a
   * restart the record is gone. The transcript file stays, and every link
   * chat has one (its audit rows), so a generation with a file and no record
   * is a deleted one too. Without that the id would come back, and with it
   * the chats the deletion cut off.
   */
  function linkChatId(caller: string) {
    for (let generation = 0; ; generation += 1) {
      const id = peerLinkChatId(caller, generation)
      const record = store.state.chatsById.get(id)
      if (record ? !record.deletedAt : !existsSync(store.getTranscriptPath(id))) return id
    }
  }

  /**
   * Makes the link chat on the caller's first `create_chat`. One at a time
   * per caller: two first calls arriving together would both find no chat,
   * and the second to create it would be refused its id.
   */
  function ensureLinkChat(caller: string, projectId: string) {
    let pending = creating.get(caller)
    if (!pending) {
      pending = (async () => {
        const id = linkChatId(caller)
        if (store.state.chatsById.has(id)) return id
        // `peerMachine` is what marks it as another machine in the client
        // (a machine icon, its name on hover), so the title needs no prefix.
        const created = await commands.create(projectId, undefined, { chatId: id, delegator: false, peerMachine: caller })
        await commands.rename(id, caller)
        deps.push(created.changed!)
        return id
      })().finally(() => creating.delete(caller))
      creating.set(caller, pending)
    }
    return pending
  }

  /**
   * Runs one writing tool as `actorChatId` and answers with its result, or
   * with its error as a 400. Its call and result go in the link chat's
   * transcript, the audit log. Reads do not come here.
   */
  async function runTool(args: {
    name: string
    input: Record<string, unknown>
    actorChatId: string
    /** Ids for the two audit rows, when a repeat has to find them again. */
    rowIds?: { call: string; result: string }
    orchestration?: ChatOrchestrator
    extra?: (result: Record<string, unknown>) => Record<string, unknown>
  }): Promise<Answer> {
    const actor = store.getChat(args.actorChatId)
    const project = actor ? store.getProject(actor.projectId) : null
    const runtime = new KannaToolRuntime({
      chatId: args.actorChatId,
      cwd: project?.localPath ?? "",
      emit: async (entry) => {
        const row = args.rowIds
          ? { ...entry, _id: entry.kind === "tool_call" ? args.rowIds.call : args.rowIds.result }
          : entry
        await store.appendMessage(args.actorChatId, row)
        deps.push({ sidebar: true, chatIds: [args.actorChatId] })
      },
      // None of these tools asks the user anything.
      requestInput: async () => { throw new Error("Not available to another machine") },
      orchestration: args.orchestration ?? orchestrator,
      ...(project ? { projectId: project.id } : {}),
    }, definitions([args.name]))
    const result = await runtime.execute(args.name, args.input)
    const text = result.content[0]?.text ?? ""
    // The runtime answers a failed tool as a result too, which would go back
    // as a 200. A 400 tells the caller this will not pass on a retry: the
    // project, the model or the chat it named is wrong.
    if (result.isError) return { status: 400, body: { error: text } }
    const value = JSON.parse(text) as Record<string, unknown>
    return { status: 200, body: args.extra ? { ...value, ...args.extra(value) } : value }
  }

  /**
   * `create_chat`, once per key across restarts: the new chat's id comes from
   * the key, so a repeat finds the chat the first try made and the store
   * would refuse a second under that id anyway.
   */
  async function createChat(caller: string, input: Record<string, unknown>, key: string | null, appOrigin: string): Promise<Answer> {
    const actorChatId = await ensureLinkChat(caller, String(input.projectId))
    // Where a person opens the chat, for the caller to show.
    const extra = (result: Record<string, unknown>) => ({ appUrl: `${appOrigin}/chat/${String(result.chatId)}` })
    // Not a sub-chat: the link chat has no agent to hear a report, and the
    // caller reads the chat itself. So it is listed here, where the user of
    // this machine can watch, steer or stop it.
    const create: Record<string, unknown> = { ...input, subchat: false }
    if (!key) return runTool({ name: "create_chat", input: create, actorChatId, extra })

    const chatId = peerKeyedId("chat", caller, key)
    // A deleted chat keeps its id, in the map or, once the snapshot has
    // dropped it, as its transcript file (see `linkChatId`).
    const made = store.state.chatsById.has(chatId) || existsSync(store.getTranscriptPath(chatId))
    if (!made) {
      return runTool({
        name: "create_chat",
        input: create,
        actorChatId,
        extra,
        // The tool has no field for the new chat's id, and its schema is not
        // this file's to widen. The id is added on the way to the orchestrator.
        orchestration: Object.assign(Object.create(orchestrator) as ChatOrchestrator, {
          createChat: (actor: string, fields: Parameters<ChatOrchestrator["createChat"]>[1]) => (
            orchestrator.createChat(actor, { ...fields, chatId })
          ),
        }),
      })
    }
    const chat = store.getChat(chatId)
    if (!chat || chat.createdByChatId !== actorChatId) return { status: 404, body: null }
    await store.prepareTranscript(chat.id)
    // The first try made the chat and this machine went down before its
    // message went in. The chat is idle and empty, so the message is sent
    // now, which finishes the call instead of leaving a chat that never ran.
    if (!chat.hasMessages && store.getQueuedMessages(chat.id).length === 0) {
      const { projectId: _projectId, delegator: _delegator, subchat: _subchat, ...message } = create
      return runTool({ name: "send_message", input: { ...message, chatId, delivery: "queue" }, actorChatId, extra })
    }
    const summary = orchestrator.readChat({ chatId, limit: 1 }).chat as unknown as Record<string, unknown>
    return { status: 200, body: { ...summary, ...extra(summary) } }
  }

  /**
   * `fork_chat`: a copy of any chat here, which the caller then owns as if it
   * had created it. The source is only read. The caller sends no message with
   * it: it needs the copy's id first, and messages it with `send_message`.
   *
   * Every refusal is a 400 that says why. A 404 is left to mean one thing, a
   * machine from before this tool, which is how the caller tells the two apart
   * (`ChatOrchestrator.callFork`).
   */
  async function forkChat(caller: string, input: Record<string, unknown>, key: string | null, source: ChatRecord, machine: string, appOrigin: string): Promise<Answer> {
    if (linkChatMachine(source)) return { status: 400, body: { error: `Chat ${source.id} is ${machine}'s record of another machine's calls, not a conversation to fork.` } }
    const actorChatId = await ensureLinkChat(caller, source.projectId)
    const extra = (result: Record<string, unknown>) => ({
      appUrl: `${appOrigin}/chat/${String(result.chatId)}`,
      // Where the copied history ends. The caller reads on from here, so the
      // source's old replies are not taken for the fork's first one.
      copiedEntries: store.getChat(String(result.chatId))?.forkedEntryCount ?? 0,
    })
    const chatId = key ? peerKeyedId("fork", caller, key) : undefined
    // As in `createChat`: a repeat after a restart finds what the first try made.
    if (chatId && (store.state.chatsById.has(chatId) || existsSync(store.getTranscriptPath(chatId)))) {
      const chat = store.getChat(chatId)
      if (!chat?.hasMessages || chat.createdByChatId !== actorChatId) {
        return { status: 409, body: { error: `${machine} restarted while the chat was being copied. Fork it again.` } }
      }
      const summary = orchestrator.readChat({ chatId, limit: 1 }).chat as unknown as Record<string, unknown>
      return { status: 200, body: { ...summary, ...extra(summary) } }
    }
    return runTool({
      name: "fork_chat",
      input: {
        chatId: source.id,
        title: input.title,
        ...(input.delegator !== undefined ? { delegator: input.delegator } : {}),
        // As in `createChat`: nothing here would hear its report.
        subchat: false,
      },
      actorChatId,
      extra,
      // The id is added as in `createChat`.
      orchestration: Object.assign(Object.create(orchestrator) as ChatOrchestrator, {
        forkChat: (actor: string, fields: Parameters<ChatOrchestrator["forkChat"]>[1]) => (
          orchestrator.forkChat(actor, { ...fields, ...(chatId ? { newChatId: chatId } : {}) })
        ),
      }),
    })
  }

  /**
   * `send_message`, once per key across restarts. Nothing about a message is
   * fixed by its key the way a chat's id is, so the record is the audit rows:
   * their ids come from the key, and a repeat reads them back.
   */
  async function sendMessage(caller: string, input: Record<string, unknown>, key: string | null, actorChatId: string, machine: string): Promise<Answer> {
    if (!key) return runTool({ name: "send_message", input, actorChatId })
    const rowIds = { call: peerKeyedId("call", caller, key), result: peerKeyedId("result", caller, key) }
    await store.prepareTranscript(actorChatId)
    const rows = store.getEntriesById(actorChatId, [rowIds.call, rowIds.result])
    const result = rows.find((row) => row._id === rowIds.result)
    if (result?.kind === "tool_result") {
      if (!result.isError) return { status: 200, body: result.content }
      const content = result.content as Array<{ text?: string }> | undefined
      return { status: 400, body: { error: content?.[0]?.text ?? "The message was refused." } }
    }
    // The call's row with no result's: this machine went down while the
    // first try was running, in the moment between the two. Whether the
    // message went in cannot be told from here, and sending it again could
    // deliver it twice. So it is not sent, and the caller is told why.
    if (rows.some((row) => row._id === rowIds.call)) {
      return {
        status: 409,
        body: { error: `${machine} restarted while this message was being delivered, so it may not have arrived. Read the chat before sending it again.` },
      }
    }
    return runTool({ name: "send_message", input, actorChatId, rowIds })
  }

  /**
   * `lend_secrets`: the caller's answer to a pull, the values it has of the
   * names asked for. Opened here and handed to the command that is waiting,
   * which keeps them for its turn and no longer. Nothing is stored.
   */
  function lendSecrets(caller: string, input: Record<string, unknown>, chatId: string, machine: string): Answer {
    const pull = typeof input.request === "string" ? pulls.get(chatId)?.get(input.request) : undefined
    // Answered already, or the command gave up waiting.
    if (!pull) return { status: 409, body: { error: "Nothing here is waiting for those secrets any more." } }
    const keys = secretNames(input.keys, SECRET_REQUEST_MAX_FIELDS)
    if (!keys || keys.some((key) => !pull.keys.includes(key))) {
      return { status: 400, body: { error: "lend_secrets takes keys: names that were asked for, each once." } }
    }
    try {
      // The context is this machine's own account of the call: who kanna.sh
      // says sent it, and the chat it named. A message sealed for another
      // chat, or by another machine, does not open under it.
      pull.settle(inbox.open(input, { from: caller, to: machine, chatId, keys }, pull.id))
    } catch (error) {
      if (!(error instanceof PeerSecretsError)) throw error
      return { status: error.reason === "expired" ? 409 : 400, body: { error: error.message } }
    }
    return { status: 200, body: { taken: keys } }
  }

  /**
   * `get_secret`: one secret of the target chat's project, sealed to a key
   * the caller made, for `import_secret` over there. The chat is one the
   * caller started, so what it can take is what work it sent here could have
   * saved or read. The link chat gets a row with the name.
   */
  async function getSecret(caller: string, input: Record<string, unknown>, actorChatId: string, target: { id: string; projectId: string }, machine: string): Promise<Answer> {
    const { key, sealTo } = input
    if (typeof key !== "string" || !isSecretKey(key) || typeof sealTo !== "string") {
      return { status: 400, body: { error: "get_secret takes key, a secret's name, and sealTo." } }
    }
    const saved = (await deps.secrets().list(target.projectId)).some((secret) => secret.key === key)
    if (!saved) return { status: 400, body: { error: `No secret named ${key} is saved for that chat's project on ${machine}.` } }
    const values = await deps.secrets().read(target.projectId, [key])
    let sealed: ReturnType<typeof sealSecrets>
    try {
      sealed = sealSecrets(sealTo, { from: machine, to: caller, chatId: target.id, keys: [key] }, values)
    } catch {
      return { status: 400, body: { error: "sealTo is not a key to encrypt to." } }
    }
    // Built from the names alone, so no value can be in it.
    const tool = normalizeToolCall({ toolName: "get_secret", toolId: `kanna-${crypto.randomUUID()}`, input: { chatId: target.id, key } })
    await store.appendMessage(actorChatId, timestamped({ kind: "tool_call", tool }))
    await store.appendMessage(actorChatId, timestamped({ kind: "tool_result", toolId: tool.toolId, content: { sent: [key] } }))
    deps.push({ sidebar: true, chatIds: [actorChatId] })
    return { status: 200, body: sealed }
  }

  const handlePeerRequest = async function handlePeerRequest(req: Request, url: URL, requestClass: CloudRequestClass): Promise<Response> {
    const identity = deps.identity()
    if (!identity || requestClass !== "proxied") return peerNotFound()
    const caller = req.headers.get(PEER_CALLER_HEADER)?.trim().toLowerCase() ?? ""
    if (!SUBDOMAIN.test(caller)) return peerNotFound()
    // kanna.sh sends none. A page's request through the browser proxy can
    // carry one, and has had the caller header stripped anyway.
    if (req.headers.get("origin") !== null) return peerNotFound()
    if (req.method !== "POST" || !url.pathname.startsWith(`${CLOUD_PEER_TOOLS_PATH}/`)) return peerNotFound()
    const name = url.pathname.slice(CLOUD_PEER_TOOLS_PATH.length + 1)
    if (!READ_TOOLS.includes(name as ReadTool) && !WRITE_TOOLS.includes(name as WriteTool) && !SECRET_TOOLS.includes(name)) return peerNotFound()

    const bytes = await readCapped(req.body, MAX_BODY_BYTES)
    if (!bytes) return peerNotFound()
    let body: Record<string, unknown>
    try {
      const parsed: unknown = bytes.byteLength === 0 ? {} : JSON.parse(new TextDecoder().decode(bytes))
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return peerNotFound()
      body = parsed as Record<string, unknown>
    } catch {
      return peerNotFound()
    }

    if (name === "get_context") {
      return json({
        ...orchestrator.peerContext(),
        machineName: deps.machineName,
        appOrigin: identity.appOrigin,
        peerApi: PEER_API_VERSION,
      })
    }

    // The names of this machine's secrets, by project, for the main machine's
    // `list_secrets` with `machine`. Names are what every transcript already
    // holds; no value leaves by this.
    if (name === "list_secrets") {
      const { projects } = await buildSecretsList(deps.secrets(), store)
      return json({
        machine: identity.subdomain,
        projects: projects.map((project) => ({
          projectId: project.projectId,
          title: project.title,
          path: project.localPath,
          secrets: project.secrets.map((secret) => ({ key: secret.key, savedAt: new Date(secret.savedAt).toISOString() })),
        })),
      })
    }

    // What the caller may not choose: these make a chat the caller's own
    // sub-chat or move it in this machine's sidebar, and `machine` would
    // send the work on to a third machine. The call's key is not a tool
    // input at all, and the tools' schemas would refuse it.
    const {
      adopt: _adopt, showInSidebar: _showInSidebar, machine: _machine, subchat: _subchat, [PEER_CALL_KEY_FIELD]: rawKey, ...input
    } = body
    if (rawKey !== undefined && (typeof rawKey !== "string" || !CALL_KEY.test(rawKey))) {
      return json({ error: `${PEER_CALL_KEY_FIELD} is not a call key: send a UUID.` }, 400)
    }
    const key = rawKey ?? null
    const respond = ({ status, body: answer }: Answer) => answer === null ? peerNotFound() : json(answer, status)
    /** A key is one caller's, for one tool. */
    const callId = key ? `${caller}\n${name}\n${key}` : null

    if (name === "create_chat") {
      const projectId = typeof input.projectId === "string" ? input.projectId : ""
      if (!projectId) {
        return json({ error: "create_chat on another machine needs projectId: a project on that machine. get_context with machine lists them." }, 400)
      }
      if (!store.getProject(projectId)) {
        return json({ error: `Project ${projectId} not found on ${identity.subdomain}. get_context with machine lists its projects.` }, 400)
      }
      return respond(await once(callId, () => createChat(caller, input, key, identity.appOrigin)))
    }

    // Reads call the orchestrator directly, with the tools' own schemas: no
    // tool runtime to serialize an answer only to parse it back, and no link
    // chat, which a read must never make.
    if (name === "list_chats") {
      const parsed = LIST_CHATS.safeParse(input)
      if (!parsed.success) return json({ error: parsed.error.message }, 400)
      const { machine: _target, ...filters } = parsed.data
      return json(orchestrator.listChats(filters))
    }

    // Every other tool names a chat. Any chat can be read, and so copied;
    // only one this caller started is its to write to, or to trade secrets for.
    const actorChatId = linkChatId(caller)
    const target = typeof input.chatId === "string" ? store.getChat(input.chatId) : null
    if (!target && name === "fork_chat") return json({ error: `${identity.subdomain} has no chat ${String(input.chatId)}.` }, 400)
    if (!target) return peerNotFound()
    const owned = target.createdByChatId === actorChatId
    if (!owned && name !== "read_chat" && name !== "fork_chat") return peerNotFound()
    // The caller reads this chat every few seconds while its turn is writing
    // to it. Loaded through the store's write queue, so a read never catches
    // an entry between its line reaching the file and reaching the cache,
    // which would count it twice and shift every index the caller keeps.
    await store.prepareTranscript(target.id)
    if (name === "read_chat") {
      const parsed = READ_CHAT.safeParse(input)
      if (!parsed.success) return json({ error: parsed.error.message }, 400)
      const { machine: _target, ...position } = parsed.data
      // `canWrite`: whether the caller may message or stop this chat. A
      // caller running the chat's turn stops when it goes false: its link
      // chat here was deleted, which is how this machine's user cuts it off.
      const page = { ...orchestrator.readChat(position), canWrite: owned }
      // Secrets a command in this chat, or in one under it, is waiting on:
      // this read is how the caller hears of them, for a chat it started and
      // no other.
      const waiting = owned ? pulls.get(target.id) : undefined
      return json(waiting
        ? { ...page, secretRequests: [...waiting.values()].map(({ id, keys, key }) => ({ id, keys, key })) }
        : page)
    }
    if (name === "fork_chat") {
      return respond(await once(callId, () => forkChat(caller, input, key, target, identity.subdomain, identity.appOrigin)))
    }
    if (name === "send_message") {
      return respond(await once(callId, () => sendMessage(caller, input, key, actorChatId, identity.subdomain)))
    }
    if (name === "offer_secrets") {
      const names = secretNames(input.names, MAX_OFFERED_NAMES)
      if (!names) return json({ error: "offer_secrets takes names: secret names, each once." }, 400)
      offered.set(target.id, names)
      return json({ offered: names.length })
    }
    if (name === "lend_secrets") return respond(lendSecrets(caller, input, target.id, identity.subdomain))
    if (name === "get_secret") return respond(await getSecret(caller, input, actorChatId, target, identity.subdomain))
    // No key for this one. A stop of a chat already stopped changes
    // nothing, and the caller sends one once and never again (`peer-turn.ts`).
    return respond(await runTool({ name, input, actorChatId }))
  }

  /**
   * A chat as the caller's socket on this machine is told of it (`peer.turn`,
   * ws-router.ts): the orchestrator's status, which the caller settles its
   * turn on, and whether the caller may still write to it. The secrets a
   * chat waits on go only to the caller that started it.
   */
  function turnState(caller: string, chatId: string): PeerTurnEvent | null {
    const chat = store.getChat(chatId)
    const status = chat ? orchestrator.turnStatusOf(chat.id) : null
    if (!chat || !status) return null
    const owned = chat.createdByChatId === linkChatId(caller)
    const waiting = owned ? pulls.get(chat.id) : undefined
    return {
      type: "peer.turn",
      chatId: chat.id,
      status,
      secretRequests: waiting ? [...waiting.values()].map(({ id, keys, key }) => ({ id, keys, key })) : [],
      canWrite: owned,
    }
  }

  return Object.assign(handlePeerRequest, { lender, turnState })
}
