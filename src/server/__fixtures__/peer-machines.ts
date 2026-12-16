import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  CLOUD_PEER_NOT_MAIN,
  CLOUD_PEER_TOOLS_PATH,
  PEER_API_VERSION,
  PEER_CALLER_HEADER,
  PROXY_AUTH_HEADER,
  type CloudFleetResponse,
} from "../../shared/cloud-api"
import type { TranscriptEntry } from "../../shared/types"
import { AgentCoordinator } from "../agent"
import { NoopAnalyticsReporter } from "../analytics"
import { AsyncQueue } from "../async-queue"
import { createChatCommands, type ChatChange } from "../chat-commands"
import { createFleetCache } from "../cloud/fleet"
import type { CloudRequestClass } from "../cloud/guard"
import type { CloudIdentity } from "../cloud/identity"
import { EventStore } from "../event-store"
import type { HarnessEvent, HarnessTurn } from "../harness-types"
import type { KannaToolHost } from "../kanna-tools"
import { ChatOrchestrator } from "../orchestrator"
import { createPeerClient } from "../peer-client"
import { createPeerHandler, peerNotFound } from "../peer-handler"
import { runCaptured, runSecretCli } from "../secret-cli"
import { EncryptedFileSecretStore } from "../secret-store"
import { SecretsService } from "../secrets"
import { timestamped } from "../transcript"

/**
 * Whole Kanna machines in one process, for the delegation tests: each has a
 * real store, coordinator, orchestrator, peer client and peer handler, and a
 * provider whose turns the test ends by hand. `fakeControlPlane` stands in for
 * kanna.sh: it answers `/fleet` and forwards peer calls to the target's
 * handler the way the real forward route does, with the target's proxy secret
 * and the caller header. Nothing here touches the network.
 */

export const CONTROL_URL = "https://control.test/api/cloud"

interface FakeTurn {
  chatId: string
  content: string
  model?: string
  effort?: string
  planMode: boolean
  events: AsyncQueue<HarnessEvent>
  open: boolean
}

/** A Codex whose turns stay open until the test finishes them. */
export class FakeCodex {
  readonly turns: FakeTurn[] = []
  /** Each chat's Kanna tools, as its session was handed them. */
  readonly tools = new Map<string, KannaToolHost>()

  async startSession(args: { chatId: string; customTools?: KannaToolHost }) {
    if (args.customTools) this.tools.set(args.chatId, args.customTools)
  }
  stopSession() {}
  stopAll() {}
  getSessionPids() { return new Map<string, number>() }
  getResourceCounts() { return {} }
  // What a whole server asks of the manager beyond a turn (the cloud wire e2e boots one on this).
  setRateLimitsListener() {}
  hasPendingBackgroundWork() { return false }
  async listModels() { return null }
  async listSkills() { return { skills: [] } }
  async readAccountRateLimits() { return null }

  async startTurn(args: { chatId: string; content: string; model?: string; effort?: string; planMode: boolean }): Promise<HarnessTurn> {
    const turn: FakeTurn = { chatId: args.chatId, content: args.content, model: args.model, effort: args.effort, planMode: args.planMode, events: new AsyncQueue(), open: true }
    this.turns.push(turn)
    const end = () => {
      turn.open = false
      turn.events.finish()
    }
    return { provider: "codex", stream: turn.events, interrupt: async () => end(), close: end }
  }

  /** The chat's open turn. */
  turn(chatId: string) {
    const found = [...this.turns].reverse().find((turn) => turn.chatId === chatId && turn.open)
    if (!found) throw new Error(`No open turn for ${chatId}`)
    return found
  }

  hasOpenTurn(chatId: string) {
    return this.turns.some((turn) => turn.chatId === chatId && turn.open)
  }

  turnsFor(chatId: string) {
    return this.turns.filter((turn) => turn.chatId === chatId)
  }

  say(chatId: string, text: string) {
    this.turn(chatId).events.push({ type: "transcript", entry: timestamped({ kind: "assistant_text", text }) })
  }

  finish(chatId: string, text: string) {
    const turn = this.turn(chatId)
    turn.events.push({ type: "transcript", entry: timestamped({ kind: "assistant_text", text }) })
    turn.events.push({ type: "transcript", entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "" }) })
    turn.open = false
    turn.events.finish()
  }

  /** Ends the turn well with nothing said. */
  finishSilently(chatId: string) {
    const turn = this.turn(chatId)
    turn.events.push({ type: "transcript", entry: timestamped({ kind: "result", subtype: "success", isError: false, durationMs: 0, result: "" }) })
    turn.open = false
    turn.events.finish()
  }

  fail(chatId: string, message: string) {
    const turn = this.turn(chatId)
    turn.events.push({ type: "transcript", entry: timestamped({ kind: "result", subtype: "error", isError: true, durationMs: 0, result: message }) })
    turn.open = false
    turn.events.finish()
  }
}

export async function until(condition: () => boolean, label = "condition") {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (condition()) return
    await Bun.sleep(5)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

interface PlaneMachine {
  identity: CloudIdentity
  kind: "local" | "e2b"
  online: boolean
  /** What its last heartbeat reported. Null for a version without the peer tools. */
  peerApi: number | null
  handle: (req: Request, url: URL, requestClass: CloudRequestClass) => Promise<Response>
}

export function fakeControlPlane() {
  const machines = new Map<string, PlaneMachine>()
  /** Every call forwarded: what went to the target and, as text, what came back. All kanna.sh would see. */
  const forwards: Array<{ caller: string; target: string; tool: string; body: unknown; status: number; answer: string }> = []
  const plane = {
    /** The account's main machine. Null when none is chosen. */
    main: null as string | null,
    /** Set to answer every forward with this status, as kanna.sh does for a target it cannot reach. */
    forwardStatus: null as number | null,
    /**
     * How many answers to each tool to lose on the way back: the target runs
     * the call, and the caller gets a 504 as if the answer never came.
     */
    lostAnswers: new Map<string, number>(),
    fleetCalls: 0,
    /** Set to answer the fleet list with this status, as a kanna.sh that is down does. */
    fleetStatus: null as number | null,
    machines,
    forwards,
    forwardsOf: (tool: string) => forwards.filter((entry) => entry.tool === tool),

    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
      const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? ""
      const caller = [...machines.values()].find((machine) => machine.identity.machineToken === token)
      if (!caller) return Response.json({ error: "Unknown machine" }, { status: 401 })
      const route = url.pathname.slice(new URL(CONTROL_URL).pathname.length)

      if (route === "/fleet") {
        plane.fleetCalls += 1
        if (plane.fleetStatus != null) return new Response("unavailable", { status: plane.fleetStatus })
        const payload: CloudFleetResponse = {
          self: caller.identity.subdomain,
          machines: [...machines.values()].map((machine) => ({
            subdomain: machine.identity.subdomain,
            name: `${machine.identity.subdomain} (name)`,
            appOrigin: machine.identity.appOrigin,
            online: machine.online,
            lastSeenAt: machine.online ? Date.now() : null,
            kind: machine.kind,
            ...(machine.peerApi != null ? { peerApi: machine.peerApi } : {}),
            ...(plane.main === machine.identity.subdomain ? { main: true } : {}),
          })),
        }
        return Response.json(payload)
      }

      const match = route.match(/^\/peer\/([^/]+)\/tools\/([^/]+)$/)
      if (!match) return Response.json({ error: "Not found" }, { status: 404 })
      const [, targetName, tool] = match as unknown as [string, string, string]
      const body = init?.body ? JSON.parse(String(init.body)) as unknown : {}
      const record = async (response: Response) => {
        forwards.push({ caller: caller.identity.subdomain, target: targetName, tool, body, status: response.status, answer: await response.clone().text() })
        return response
      }
      if (plane.main !== caller.identity.subdomain) {
        return record(Response.json({ error: "Only the main machine can delegate", code: CLOUD_PEER_NOT_MAIN }, { status: 403 }))
      }
      const target = machines.get(targetName)
      if (!target || target === caller || target.peerApi == null) return record(Response.json({ error: "Not found" }, { status: 404 }))
      if (plane.forwardStatus != null) return record(Response.json({ error: "Machine offline" }, { status: plane.forwardStatus }))
      if (!target.online) return record(Response.json({ error: "Machine offline" }, { status: 503 }))
      const forwardUrl = new URL(`https://${target.identity.tunnelHost}${CLOUD_PEER_TOOLS_PATH}/${tool}`)
      const response = await target.handle(new Request(forwardUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [PROXY_AUTH_HEADER]: target.identity.proxySecret,
          [PEER_CALLER_HEADER]: caller.identity.subdomain,
        },
        body: JSON.stringify(body),
      }), forwardUrl, "proxied")
      const toLose = plane.lostAnswers.get(tool) ?? 0
      if (toLose > 0) {
        plane.lostAnswers.set(tool, toLose - 1)
        return record(Response.json({ error: "Gateway timeout" }, { status: 504 }))
      }
      return record(response)
    }) as typeof fetch,
  }
  return plane
}

export type FakeControlPlane = ReturnType<typeof fakeControlPlane>

export function identityFor(subdomain: string): CloudIdentity {
  return {
    controlUrl: CONTROL_URL,
    machineToken: `token-${subdomain}`,
    proxySecret: `secret-${subdomain}`,
    subdomain,
    appOrigin: `https://${subdomain}.kanna.sh`,
    tunnelToken: "connector",
    tunnelHost: `tun-${subdomain}.kanna-tunnel.com`,
    enabled: true,
  }
}

export async function startMachine(plane: FakeControlPlane, subdomain: string, options?: {
  kind?: "local" | "e2b"
  peerApi?: number | null
  /** An existing data dir, to boot a second process on the first one's store. */
  dataDir?: string
  projectDir?: string
  /** Kanna 0.92.0: it takes work from another machine and knows nothing of secrets across machines. */
  withoutSecretTools?: boolean
  /** How long a chat here waits for another machine to send a secret. Short, for the tests that let it run out. */
  pullTimeoutMs?: number
}) {
  const dataDir = options?.dataDir ?? await mkdtemp(path.join(tmpdir(), `kanna-peer-${subdomain}-data-`))
  const projectDir = options?.projectDir ?? await mkdtemp(path.join(tmpdir(), `kanna-peer-${subdomain}-project-`))
  const identity = identityFor(subdomain)
  const store = new EventStore(dataDir)
  await store.initialize()
  const project = await store.openProject(projectDir)
  // The tests read transcripts synchronously while turns are appending to
  // them. A transcript first read in the middle of an append can come back
  // with that entry twice, so each one is loaded here, through the store's
  // write queue, before anything reads it (as the router does for a client).
  for (const chat of store.state.chatsById.values()) await store.prepareTranscript(chat.id)
  const createChat = store.createChat.bind(store)
  store.createChat = async (...args) => {
    const chat = await createChat(...args)
    await store.prepareTranscript(chat.id)
    return chat
  }
  const codex = new FakeCodex()
  // The file store, in the data dir: the real code with no keychain of this
  // machine's in it, and what a second boot on the same dir reads back.
  const secrets = new SecretsService({ dataDir, store: new EncryptedFileSecretStore(path.join(dataDir, "secrets")) })
  const fleet = createFleetCache({ fetchImpl: plane.fetchImpl })
  const peer = createPeerClient({ identity: () => identity, fleet, fetchImpl: plane.fetchImpl })
  const agent = new AgentCoordinator({
    store,
    onStateChange: () => {},
    codexManager: codex as never,
    generateTitle: async () => ({ title: null, usedFallback: true, failureMessage: null }),
    peer,
    peerPollMs: 5,
    secrets,
  })
  const pushes: ChatChange[] = []
  const commands = createChatCommands({ store, agent, analytics: NoopAnalyticsReporter })
  const orchestrator = new ChatOrchestrator({
    store,
    agent,
    commands,
    push: (change) => { pushes.push(change) },
    peer,
    secrets: () => secrets,
  })
  agent.orchestration = orchestrator
  agent.onChatSettled = (chatId) => orchestrator.handleChatSettled(chatId)
  agent.onChatStopped = (chatId) => orchestrator.handleChatStopped(chatId)
  store.onTurnStarted = (chatId) => orchestrator.handleTurnStarted(chatId)
  const pulled: string[] = []
  const serve = createPeerHandler({
    store,
    orchestrator,
    commands,
    identity: () => identity,
    machineName: `${subdomain} (name)`,
    push: (change) => { pushes.push(change) },
    secrets: () => secrets,
    pullTimeoutMs: options?.pullTimeoutMs,
    onPull: (chatId) => { pulled.push(chatId) },
  })
  const handle: (...args: Parameters<typeof serve>) => Promise<Response> = options?.withoutSecretTools
    ? async (req, url, requestClass) => /\/(offer_secrets|lend_secrets|get_secret|list_secrets)$/.test(url.pathname) ? peerNotFound() : serve(req, url, requestClass)
    : serve
  if (!options?.withoutSecretTools) agent.secretChain.remote = serve.lender
  plane.machines.set(subdomain, {
    identity,
    kind: options?.kind ?? "local",
    online: true,
    peerApi: options?.peerApi === undefined ? PEER_API_VERSION : options.peerApi,
    handle,
  })

  /**
   * A peer turn left open would go on polling, and write to a data dir the
   * test has removed. Closed as a steer closes one, so nothing is sent on.
   */
  async function closeTurns() {
    for (const chatId of [...agent.activeTurns.keys()]) {
      await agent.cancel(chatId, { hideInterrupted: true }).catch(() => {})
    }
  }

  return {
    subdomain,
    identity,
    dataDir,
    projectDir,
    store,
    project,
    codex,
    agent,
    orchestrator,
    commands,
    secrets,
    fleet,
    peer,
    handle,
    /** The handler's part in the secret chain, as `server.ts` wires it. */
    lender: serve.lender,
    /** What the peer socket pushes for a chat (`peer.turn`), and the chats a pull began or ended in. */
    turnState: serve.turnState,
    pulled,
    /**
     * `kanna secret ...` as a command in the chat's shell would run it: in
     * the project's folder (or `cwd`), reaching the chat's tools through its
     * gateway, and this machine's own store. `chatId` null is a shell that
     * is no chat's. `env` is what `exec` handed the command it ran.
     */
    async secretCli(chatId: string | null, argv: string[], cwd = project.localPath) {
      const out = { code: 0, stdout: "", stderr: "", env: null as Record<string, string | undefined> | null }
      out.code = await runSecretCli(argv, {
        cwd,
        env: {},
        stdout: (text) => { out.stdout += text },
        stderr: (text) => { out.stderr += text },
        service: secrets,
        run: async (_command, _args, env) => {
          out.env = env
          return 0
        },
        capture: runCaptured,
        tool: async (name, input) => chatId ? codex.tools.get(chatId)!.execute(name, input) : null,
      })
      return out
    },
    pushes,
    /** A chat the user started, with a turn open in it. */
    async userChat(content = "do the thing", sendOptions?: { planMode?: boolean }) {
      const chat = await store.createChat(project.id)
      await agent.send({ type: "chat.send", chatId: chat.id, provider: "codex", content, planMode: sendOptions?.planMode })
      await until(() => codex.turnsFor(chat.id).length === 1, "the user's turn")
      return chat.id
    },
    entries: (chatId: string) => store.getMessages(chatId),
    texts: (chatId: string) => store.getMessages(chatId)
      .flatMap((entry: TranscriptEntry) => entry.kind === "assistant_text" ? [entry.text] : []),
    prompts: (chatId: string) => store.getMessages(chatId).filter((entry) => entry.kind === "user_prompt"),
    /** Ends the process's side of things. The files stay for `cleanup`, so a second boot can use them. */
    async stop() {
      await closeTurns()
      orchestrator.dispose()
      agent.dispose()
    },
    async cleanup() {
      await closeTurns()
      orchestrator.dispose()
      agent.dispose()
      await rm(dataDir, { recursive: true, force: true })
      await rm(projectDir, { recursive: true, force: true })
    },
  }
}

export type TestMachine = Awaited<ReturnType<typeof startMachine>>
