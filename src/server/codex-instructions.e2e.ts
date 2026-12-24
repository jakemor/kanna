import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildKannaAgentId } from "./attribution"
import { CodexAppServerManager } from "./codex-app-server"
import { buildCodexAdditionalContext, CODEX_NOT_DELEGATOR } from "./codex-instructions"
import { KANNA_DELEGATOR_INSTRUCTIONS } from "./harness-instructions"

/*
 * What a Codex model is told of Kanna, read from the requests a real Codex
 * makes. The unit tests check what Kanna hands Codex, and that is not the same
 * thing: Codex once dropped all of it for every GPT-6 model while they passed.
 *
 * Runs the installed `codex` against a model server in this file, with a
 * CODEX_HOME of its own: no network, no login, no spend. It needs the binary,
 * so it's out of `bun test`'s default sweep:
 *
 *   bun test ./src/server/codex-instructions.e2e.ts
 *
 * KANNA_E2E_CODEX=/path/to/codex runs another version, which is how to check a
 * version cutoff in `codexContextSupport`.
 */
const CODEX = process.env.KANNA_E2E_CODEX ?? Bun.which("codex")
/** The catalog has mode text of its own for the first, and none for the second. */
const ASTRA = "gpt-6.3-astra"
const SOL = "gpt-5.6-sol"

let home: string
let cwd: string
let server: ReturnType<typeof Bun.serve>
let requests: any[] = []
/** What the server says the next response used. Over the limit in config.toml, Codex compacts before the turn after it. */
let usedTokens = 2
const COMPACT_LIMIT = 50_000
const managers: CodexAppServerManager[] = []

function sse(events: Array<Record<string, unknown>>) {
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "kanna-codex-home-"))
  cwd = await mkdtemp(join(tmpdir(), "kanna-codex-cwd-"))
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 404 })
      requests.push(await request.json())
      const tokens = { input_tokens: usedTokens - 1, output_tokens: 1, total_tokens: usedTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
      return sse([
        { type: "response.created", response: { id: "r1" } },
        { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "ok" }] } },
        { type: "response.completed", response: { id: "r1", object: "response", status: "completed", output: [], usage: tokens } },
      ])
    },
  })
  await writeFile(join(home, "config.toml"), [
    'model_provider = "fake"',
    `model_auto_compact_token_limit = ${COMPACT_LIMIT}`,
    "[model_providers.fake]",
    'name = "fake"',
    `base_url = "http://127.0.0.1:${server.port}/v1"`,
    'wire_api = "responses"',
  ].join("\n"))
})

afterAll(async () => {
  for (const manager of managers) manager.stopAll()
  await server?.stop(true)
  await rm(home, { recursive: true, force: true })
  await rm(cwd, { recursive: true, force: true })
})

/** A Kanna server's worth of Codex: a new one is a restart. */
function newManager() {
  const { OPENAI_API_KEY: _key, ...env } = process.env
  const manager = new CodexAppServerManager({
    spawnProcess: (dir, extra) => spawn(CODEX!, ["app-server"], { cwd: dir, stdio: ["pipe", "pipe", "pipe"], env: { ...env, ...extra, CODEX_HOME: home } }) as never,
  })
  managers.push(manager)
  return manager
}

/** The text of the model's context, as the turn's last request had it. */
async function turn(manager: CodexAppServerManager, chatId: string, options: { model?: string; planMode?: boolean; delegator?: boolean } = {}) {
  requests = []
  const { model = ASTRA, planMode = false, delegator } = options
  const running = await manager.startTurn({ chatId, model, content: "hi", planMode, delegator, onToolRequest: async () => ({}) })
  for await (const _event of running.stream) { /* to the end of the turn */ }
  const texts = (requests.at(-1)?.input ?? []).flatMap((item: any) => (Array.isArray(item.content) ? item.content : [])).map((part: any) => part.text ?? "")
  return { context: texts.join("\n") as string, parts: buildCodexAdditionalContext(buildKannaAgentId("codex", model), { delegator }) }
}

const count = (text: string, piece: string) => text.split(piece).length - 1

function expectOnceEach({ context, parts }: Awaited<ReturnType<typeof turn>>, except: string[] = []) {
  const counts = Object.fromEntries(Object.entries(parts).map(([key, { value }]) => [key, count(context, `<${key}>${value}</${key}>`)]))
  expect(counts).toEqual(Object.fromEntries(Object.keys(parts).map((key) => [key, except.includes(key) ? 2 : 1])))
}

test.skipIf(!CODEX)("every part reaches the model whole and once, whatever the thread has been through", async () => {
  let manager = newManager()
  const { sessionToken } = (await manager.startSession({ chatId: "chat", cwd, model: ASTRA, sessionToken: null }))!
  expectOnceEach(await turn(manager, "chat"))
  expectOnceEach(await turn(manager, "chat"))

  // Codex's own plan text has to be there too. Kanna's used to replace it.
  const plan = await turn(manager, "chat", { planMode: true })
  expectOnceEach(plan)
  expect(plan.context).toContain("Plan Mode")
  expectOnceEach(await turn(manager, "chat"))

  // The old attribution stays in the history, and the new one comes after it.
  const sol = await turn(manager, "chat", { model: SOL })
  expectOnceEach(sol)
  expect(sol.context.lastIndexOf(`codex/${SOL}`)).toBeGreaterThan(sol.context.lastIndexOf(`codex/${ASTRA}`))

  const delegator = await turn(manager, "chat", { model: SOL, delegator: true })
  expectOnceEach(delegator)
  expect(delegator.context.indexOf(KANNA_DELEGATOR_INSTRUCTIONS)).toBeGreaterThan(delegator.context.indexOf(CODEX_NOT_DELEGATOR))
  // Not one any more: told so again, after what said it was.
  const worker = await turn(manager, "chat", { model: SOL })
  expectOnceEach(worker, ["kanna_05_delegator"])
  expect(worker.context.lastIndexOf(CODEX_NOT_DELEGATOR)).toBeGreaterThan(worker.context.lastIndexOf(KANNA_DELEGATOR_INSTRUCTIONS))

  manager.stopAll()
  manager = newManager()
  await manager.startSession({ chatId: "chat", cwd, model: SOL, sessionToken })
  expectOnceEach(await turn(manager, "chat", { model: SOL }), ["kanna_05_delegator"])
  expectOnceEach(await turn(manager, "chat", { model: SOL }), ["kanna_05_delegator"])

  await manager.startSession({ chatId: "fork", cwd, model: SOL, sessionToken: null, pendingForkSessionToken: sessionToken })
  expectOnceEach(await turn(manager, "fork", { model: SOL }), ["kanna_05_delegator"])

  usedTokens = COMPACT_LIMIT * 2
  await turn(manager, "chat", { model: SOL })
  usedTokens = 2
  await turn(manager, "chat", { model: SOL })
  // The compaction ran in that turn: the summary request came before its own.
  expect(requests.length).toBeGreaterThan(1)
  // The replaced copies went with the history, and every current part stayed.
  const compacted = await turn(manager, "chat", { model: SOL })
  expectOnceEach(compacted)
  expect(compacted.context).not.toContain(KANNA_DELEGATOR_INSTRUCTIONS)
  manager.stopAll()
  manager = newManager()
  await manager.startSession({ chatId: "chat", cwd, model: SOL, sessionToken })
  expectOnceEach(await turn(manager, "chat", { model: SOL }))
}, 60_000)
