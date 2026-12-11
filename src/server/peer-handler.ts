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
 * The caller acts as a link chat, "Peer: <caller>", made on its first
 * `create_chat`. The chats it starts are created by the link chat, which
 * gives three things for free: the caller can reach only chats it started
 * (`createdByChatId`), the depth and live-chat budget counts them under one
 * root (`ChatOrchestrator.checkBudget`), and their turns are an agent's, so
 * they are refused every prompt for the user (`requestToolInput`). The link
 * chat's transcript is the audit log: one row per chat started, messaged or
 * stopped.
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

/** Every path the handler owns. A request under it never reaches another route. */
export const PEER_PATH_PREFIX = "/api/peer/"

/** The same cap kanna.sh's forward route applies, checked again here as the bytes arrive. */
const MAX_BODY_BYTES = 1024 * 1024

const WRITE_TOOLS = ["create_chat", "send_message", "cancel_chat"] as const
type WriteTool = typeof WRITE_TOOLS[number]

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

/**
 * The link chat's id for a caller: stable, so nothing has to store which chat
 * stands for which machine. Laid out as a UUID because a chat's id becomes
 * file names and the store takes nothing else (`CLIENT_CHAT_ID_PATTERN`).
 */
export function peerLinkChatId(caller: string, generation: number) {
  const hex = createHash("sha256").update(`peer-link:${caller}:${generation}`).digest("hex")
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
}

export function createPeerHandler(deps: PeerHandlerDeps) {
  const { store, orchestrator, commands } = deps
  /** Link chats being made, by caller. See `ensureLinkChat`. */
  const creating = new Map<string, Promise<string>>()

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
        const created = await commands.create(projectId, undefined, { chatId: id, delegator: false })
        await commands.rename(id, `Peer: ${caller}`)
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
    extra?: (result: Record<string, unknown>) => Record<string, unknown>
  }) {
    const actor = store.getChat(args.actorChatId)
    const project = actor ? store.getProject(actor.projectId) : null
    const runtime = new KannaToolRuntime({
      chatId: args.actorChatId,
      cwd: project?.localPath ?? "",
      emit: async (entry) => {
        if (!args.audit) return
        await store.appendMessage(args.actorChatId, entry)
        deps.push({ sidebar: true, chatIds: [args.actorChatId] })
      },
      // None of these tools asks the user anything.
      requestInput: async () => { throw new Error("Not available to another machine") },
      orchestration: orchestrator,
      ...(project ? { projectId: project.id } : {}),
    }, definitions([args.name]))
    const result = await runtime.execute(args.name, args.input)
    const text = result.content[0]?.text ?? ""
    // The runtime answers a failed tool as a result too, which would go back
    // as a 200. A 400 tells the caller this will not pass on a retry: the
    // project, the model or the chat it named is wrong.
    if (result.isError) return json({ error: text }, 400)
    const value = JSON.parse(text) as Record<string, unknown>
    return json(args.extra ? { ...value, ...args.extra(value) } : value)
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
    // send the work on to a third machine.
    const { adopt: _adopt, showInSidebar: _showInSidebar, machine: _machine, subchat: _subchat, ...input } = body

    if (name === "create_chat") {
      const projectId = typeof input.projectId === "string" ? input.projectId : ""
      if (!projectId) {
        return json({ error: "create_chat on another machine needs projectId: a project on that machine. get_context with machine lists them." }, 400)
      }
      if (!store.getProject(projectId)) {
        return json({ error: `Project ${projectId} not found on ${identity.subdomain}. get_context with machine lists its projects.` }, 400)
      }
      const actorChatId = await ensureLinkChat(caller, projectId)
      return runTool({
        name,
        // Not a sub-chat: the link chat has no agent to hear a report, and
        // the caller reads the chat itself. So it is listed here, where the
        // user of this machine can watch, steer or stop it.
        input: { ...input, subchat: false },
        actorChatId,
        audit: true,
        // Where a person opens the chat, for the caller to show.
        extra: (result) => ({ appUrl: `${identity.appOrigin}/chat/${String(result.chatId)}` }),
      })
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
    return runTool({ name, input, actorChatId, audit: name !== "read_chat" })
  }
}
