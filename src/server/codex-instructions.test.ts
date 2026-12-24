import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildKannaAgentId } from "./attribution"
import {
  buildCodexAdditionalContext,
  CODEX_CONTEXT_VALUE_MAX_BYTES,
  CODEX_NOT_DELEGATOR,
  codexContextSupport,
  contextItems,
  partsHeldByRollout,
  readRollout,
  splitByBytes,
} from "./codex-instructions"
import { buildKannaSystemInstructions, KANNA_DELEGATOR_INSTRUCTIONS } from "./harness-instructions"

const AGENT_ID = buildKannaAgentId("codex", "gpt-6.3-astra")

describe("buildCodexAdditionalContext", () => {
  test("carries all of Kanna's instructions, in order, in parts Codex does not cut", () => {
    const context = buildCodexAdditionalContext(AGENT_ID, { delegator: true })
    // Codex sends them in key order, so the object has to be in it too.
    expect(Object.keys(context)).toEqual(Object.keys(context).sort())
    for (const { kind, value } of Object.values(context)) {
      expect(kind).toBe("application")
      expect(Buffer.byteLength(value, "utf8")).toBeLessThanOrEqual(CODEX_CONTEXT_VALUE_MAX_BYTES)
    }
    const flat = (text: string) => text.replace(/\n+/g, "\n")
    expect(flat(Object.values(context).map((entry) => entry.value).join("\n"))).toBe(flat(buildKannaSystemInstructions(AGENT_ID, { delegator: true })))
  })

  test("a chat that stops being a delegator is told so under the same key", () => {
    const delegator = buildCodexAdditionalContext(AGENT_ID, { delegator: true })
    const worker = buildCodexAdditionalContext(AGENT_ID)
    expect(delegator.kanna_05_delegator?.value).toBe(KANNA_DELEGATOR_INSTRUCTIONS)
    expect(worker.kanna_05_delegator?.value).toBe(CODEX_NOT_DELEGATOR)
    expect(Object.keys(worker)).toEqual(Object.keys(delegator))
  })

  test("a new model changes the attribution and nothing else", () => {
    const before = buildCodexAdditionalContext(AGENT_ID)
    const after = buildCodexAdditionalContext(buildKannaAgentId("codex", "gpt-5.6-sol"))
    expect(Object.keys(after).filter((key) => after[key]!.value !== before[key]?.value)).toEqual(["kanna_01_attribution"])
  })
})

test("splitByBytes cuts before headings, then between lines, and loses nothing", () => {
  const text = ["# Top", "intro", "## One", "é".repeat(44), "## Two", ...Array.from({ length: 9 }, (_, index) => `line ${index} ${"x".repeat(20)}`)].join("\n")
  const pieces = splitByBytes(text, 100)
  expect(pieces.every((piece) => Buffer.byteLength(piece, "utf8") <= 100)).toBe(true)
  expect(pieces[1]).toStartWith("## One")
  expect(pieces.join("\n")).toBe(text)
})

test("codexContextSupport reads the version from the initialize reply", () => {
  const support = (version: string) => Object.values(codexContextSupport(`kanna_desktop/${version} (Ubuntu 26.4.0; x86_64) xterm`))
  expect(support("0.136.0")).toEqual([false, false, false])
  expect(support("0.137.0")).toEqual([true, false, false])
  expect(support("0.171.0-alpha.2")).toEqual([true, true, false])
  expect(support("0.174.0")).toEqual([true, true, true])
  expect(support("1.0.0")).toEqual([true, true, true])
  expect(Object.values(codexContextSupport("codex-test"))).toEqual([true, true, true])
  expect(Object.values(codexContextSupport(undefined))).toEqual([true, true, true])
})

describe("partsHeldByRollout", () => {
  const context = buildCodexAdditionalContext(AGENT_ID)
  const line = (item: unknown) => `${JSON.stringify({ type: "response_item", payload: item })}\n`
  const sent = (parts = context) => contextItems(parts).map(line).join("")

  test("finds every part the thread was sent", () => {
    expect([...partsHeldByRollout(sent(), context)]).toEqual(Object.keys(context))
    expect(partsHeldByRollout("", context).size).toBe(0)
  })

  test("a part since replaced is not held", () => {
    const delegator = buildCodexAdditionalContext(AGENT_ID, { delegator: true })
    const held = partsHeldByRollout(sent() + line(contextItems({ kanna_05_delegator: delegator.kanna_05_delegator! })[0]), context)
    expect(held.has("kanna_05_delegator")).toBe(false)
    expect(held.size).toBe(Object.keys(context).length - 1)
  })

  test("what a compaction dropped is not held, and what it kept is", () => {
    const compaction = (history: unknown[]) => `${JSON.stringify({ type: "compacted", payload: { message: "", replacement_history: history } })}\n`
    expect(partsHeldByRollout(sent() + compaction([]), context).size).toBe(0)
    expect(partsHeldByRollout(sent() + compaction(contextItems(context)), context).size).toBe(Object.keys(context).length)
    expect(partsHeldByRollout(sent() + compaction([]) + sent(), context).size).toBe(Object.keys(context).length)
  })
})

test("readRollout puts what a fork took from its parent in front of it", async () => {
  const home = await mkdtemp(join(tmpdir(), "kanna-codex-home-"))
  const line = (ordinal: number, text: string, extra = {}) => JSON.stringify({ timestamp: "t", ordinal, type: "response_item", payload: { text, ...extra } })
  await mkdir(join(home, "sessions/2026/12/24"), { recursive: true })
  await mkdir(join(home, "archived_sessions"), { recursive: true })
  await writeFile(join(home, "archived_sessions/rollout-1-aaa.jsonl"), [line(0, "kept"), line(1, "left out")].join("\n"))
  const fork = join(home, "sessions/2026/12/24/rollout-2-bbb.jsonl")
  await writeFile(fork, [line(1, "own", { forked_from_id: "aaa", forked_from_ordinal_exclusive: 1 }), line(2, "later")].join("\n"))
  const rollout = await readRollout(fork)
  expect(["kept", "left out", "own", "later"].map((text) => rollout.includes(`"${text}"`))).toEqual([true, false, true, true])
  expect(rollout.indexOf("kept")).toBeLessThan(rollout.indexOf("own"))
  expect(await readRollout(join(home, "sessions/none.jsonl"))).toBe("")
  await rm(home, { recursive: true, force: true })
})
