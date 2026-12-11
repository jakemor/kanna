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
 * `create_chat`. The chats it starts are created by the link chat, which
 * gives three things for free: the caller can reach only chats it started
 * (`createdByChatId`), the depth and live-chat budget counts them under one
 * root (`ChatOrchestrator.checkBudget`), and their turns are an agent's, so
 * they are refused every prompt for the user (`requestToolInput`). The link
 * chat's transcript is the audit log: one row per chat started, messaged or
 * stopped.
 *
 * A call that starts a chat or sends a message can arrive twice: the caller
 * retries when no answer reached it, and the first try may have landed. Each
 * such call carries a key (`PEER_CALL_KEY_FIELD`), and a key runs once. See
 * `once`, and the two tools below for what holds across a restart.
 */

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { PEER_API_VERSION, PEER_CALLER_HEADER, CLOUD_PEER_TOOLS_PATH } from "../shared/cloud-api"
import type { ChatChange, ChatCommands } from "./chat-commands"
import type { CloudRequestClass } from "./cloud/guard"
import type { CloudIdentity } from "./cloud/identity"
import type { EventStore } from "./event-store"
import { ORCHESTRATION_TOOLS } from "./kanna-orchestration-tools"
import { KannaToolRuntime, type KannaToolDefinition } from "./kanna-tools"
import type { ChatOrchestrator } from "./orchestrator"
import { PEER_CALL_KEY_FIELD } from "./peer-client"

/** Every path the handler owns. A request under it never reaches another route. */
export const PEER_PATH_PREFIX = "/api/peer/"

/** The same cap kanna.sh's forward route applies, checked again here as the bytes arrive. */
const MAX_BODY_BYTES = 1024 * 1024

const WRITE_TOOLS = ["create_chat", "send_message", "cancel_chat"] as const
type WriteTool = typeof WRITE_TOOLS[number]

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
 * (`chat`), and the audit rows of a `send_message` (`call`, `result`).
 */
export function peerKeyedId(use: "chat" | "call" | "result", caller: string, key: string) {
  return uuidFrom(`peer-${use}:${caller}:${key}`)
}

function uuidFrom(seed: string) {
  const hex = createHash("sha256").update(seed).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** The body, or null when it is over the cap. `Content-Length` is the sender's word, so the bytes are counted. */
async function readCapped(req: Request): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array()
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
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
  now?: () => number
}

export function createPeerHandler(deps: PeerHandlerDeps) {
  const { store, orchestrator, commands } = deps
  const now = deps.now ?? Date.now
  /** Link chats being made, by caller. See `ensureLinkChat`. */
  const creating = new Map<string, Promise<string>>()
  /** Keyed calls and their answers, oldest first. See `once`. */
  const answers = new Map<string, { at: number; answer: Promise<Answer> }>()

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

  /** Runs one tool as `actorChatId` and answers with its result, or with its error as a 400. */
  async function runTool(args: {
    name: string
    input: Record<string, unknown>
    actorChatId: string
    /** Writes go in the link chat's transcript. A read leaves no row. */
    audit: boolean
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
        if (!args.audit) return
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
    if (!key) return runTool({ name: "create_chat", input: create, actorChatId, audit: true, extra })

    const chatId = peerKeyedId("chat", caller, key)
    // A deleted chat keeps its id, in the map or, once the snapshot has
    // dropped it, as its transcript file (see `linkChatId`).
    const made = store.state.chatsById.has(chatId) || existsSync(store.getTranscriptPath(chatId))
    if (!made) {
      return runTool({
        name: "create_chat",
        input: create,
        actorChatId,
        audit: true,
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
      return runTool({ name: "send_message", input: { ...message, chatId, delivery: "queue" }, actorChatId, audit: true, extra })
    }
    const summary = orchestrator.readChat({ chatId, limit: 1 }).chat as unknown as Record<string, unknown>
    return { status: 200, body: { ...summary, ...extra(summary) } }
  }

  /**
   * `send_message`, once per key across restarts. Nothing about a message is
   * fixed by its key the way a chat's id is, so the record is the audit rows:
   * their ids come from the key, and a repeat reads them back.
   */
  async function sendMessage(caller: string, input: Record<string, unknown>, key: string | null, actorChatId: string, machine: string): Promise<Answer> {
    if (!key) return runTool({ name: "send_message", input, actorChatId, audit: true })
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
    return runTool({ name: "send_message", input, actorChatId, audit: true, rowIds })
  }

  return async function handlePeerRequest(req: Request, url: URL, requestClass: CloudRequestClass): Promise<Response> {
    const identity = deps.identity()
    if (!identity || requestClass !== "proxied") return peerNotFound()
    const caller = req.headers.get(PEER_CALLER_HEADER)?.trim().toLowerCase() ?? ""
    if (!SUBDOMAIN.test(caller)) return peerNotFound()
    // kanna.sh sends none. A page's request through the browser proxy can
    // carry one, and has had the caller header stripped anyway.
    if (req.headers.get("origin") !== null) return peerNotFound()
    if (req.method !== "POST" || !url.pathname.startsWith(`${CLOUD_PEER_TOOLS_PATH}/`)) return peerNotFound()
    const name = url.pathname.slice(CLOUD_PEER_TOOLS_PATH.length + 1)
    if (name !== "get_context" && name !== "read_chat" && !WRITE_TOOLS.includes(name as WriteTool)) return peerNotFound()

    const bytes = await readCapped(req)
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

    // Every other tool names a chat, and only one this caller started is its to reach.
    const actorChatId = linkChatId(caller)
    const target = typeof input.chatId === "string" ? store.getChat(input.chatId) : null
    if (!target || target.createdByChatId !== actorChatId) return peerNotFound()
    // The caller reads this chat every few seconds while its turn is writing
    // to it. Loaded through the store's write queue, so a read never catches
    // an entry between its line reaching the file and reaching the cache,
    // which would count it twice and shift every index the caller keeps.
    await store.prepareTranscript(target.id)
    if (name === "send_message") {
      return respond(await once(callId, () => sendMessage(caller, input, key, actorChatId, identity.subdomain)))
    }
    // No key for these. A read changes nothing. A stop of a chat already
    // stopped changes nothing either, and the caller sends one once and
    // never again (`peer-turn.ts`).
    return respond(await runTool({ name, input, actorChatId, audit: name !== "read_chat" }))
  }
}
