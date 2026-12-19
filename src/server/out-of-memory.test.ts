import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  cgroupV2Path,
  describeProcessExit,
  isKilledBySigkill,
  isRepeatOom,
  linuxOomKillCounter,
  OOM_REPEAT_WINDOW_MS,
  OOM_SHUTDOWN_WINDOW_MS,
  outOfMemoryRepeatError,
  outOfMemoryResumeMessage,
  OutOfMemoryWatch,
  parseJetsamKill,
  parseOomKillCount,
  type OomKillCounter,
} from "./out-of-memory"

const MEMORY_EVENTS = (oomKills: number) => `low 0
high 0
max 12
oom 3
oom_kill ${oomKills}
oom_group_kill 0
`

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A fake `/proc` and `/sys` for `linuxOomKillCounter`. */
function fakeRoot(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "kanna-oom-"))
  roots.push(root)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

function fakeCounter(start: number) {
  let value = start
  const counter: OomKillCounter = { source: "cgroup", read: () => value }
  return { counter, set: (next: number) => { value = next } }
}

describe("parsing", () => {
  test("reads the cgroup v2 path, and none on cgroup v1", () => {
    expect(cgroupV2Path("0::/system.slice/kanna.service\n")).toBe("/system.slice/kanna.service")
    expect(cgroupV2Path("12:memory:/user.slice\n1:name=systemd:/user.slice\n")).toBeNull()
  })

  test("reads oom_kill and not the lines that start the same", () => {
    expect(parseOomKillCount(MEMORY_EVENTS(4))).toBe(4)
    expect(parseOomKillCount("oom_kill_disable 0\n")).toBeNull()
    expect(parseOomKillCount("pgfault 99\noom_kill 7\n")).toBe(7)
  })

  test("recognises a SIGKILL death however the adapter words it", () => {
    expect(isKilledBySigkill("Claude Code process terminated by signal SIGKILL")).toBe(true)
    expect(isKilledBySigkill(describeProcessExit("cursor-agent", null, "SIGKILL", "last stderr"))).toBe(true)
    expect(isKilledBySigkill("Claude Code process exited with code 137")).toBe(true)
    expect(isKilledBySigkill("Claude Code process exited with code 1")).toBe(false)
    expect(isKilledBySigkill("API Error: 529 overloaded")).toBe(false)
  })

  test("keeps an ordinary exit's message as it was", () => {
    expect(describeProcessExit("grok", 2, null, "bad flag\n")).toBe("bad flag")
    expect(describeProcessExit("grok", 2, null)).toBe("grok exited with code 2")
    expect(describeProcessExit("grok", null, "SIGKILL", "")).toBe("grok was killed by SIGKILL")
  })

  test("finds a jetsam kill for a machine-wide shortage, and only that", () => {
    const machine = "2026-12-19 10:00:00.123 E  kernel[0:1a2b] memorystatus: killing_top_process pid 4242 [claude] (vm-compressor-space-shortage 3) 6291456KB - memorystatus_available_pages: 1203"
    const ownLimit = "2026-12-19 10:00:00.123 E  kernel[0:1a2b] memorystatus: killing_specific_process pid 99 [Safari] (per-process-limit 2) 3145728KB"
    expect(parseJetsamKill(`Timestamp Ty Process\n${machine}\n`)).toBe("claude")
    expect(parseJetsamKill(`Timestamp Ty Process\n${ownLimit}\n`)).toBeNull()
    expect(parseJetsamKill("")).toBeNull()
  })
})

describe("linuxOomKillCounter", () => {
  test("reads Kanna's own cgroup's memory.events", () => {
    const root = fakeRoot({
      "proc/self/cgroup": "0::/system.slice/kanna.service\n",
      "sys/fs/cgroup/system.slice/kanna.service/memory.events": MEMORY_EVENTS(2),
      "proc/vmstat": "oom_kill 50\n",
    })
    const counter = linuxOomKillCounter(root)
    expect(counter?.source).toBe("cgroup")
    expect(counter?.read()).toBe(2)
    writeFileSync(join(root, "sys/fs/cgroup/system.slice/kanna.service/memory.events"), MEMORY_EVENTS(3))
    expect(counter?.read()).toBe(3)
  })

  test("falls back to /proc/vmstat on cgroup v1", () => {
    const root = fakeRoot({
      "proc/self/cgroup": "4:memory:/user.slice\n",
      "proc/vmstat": "nr_free_pages 100\noom_kill 5\n",
    })
    const counter = linuxOomKillCounter(root)
    expect(counter?.source).toBe("vmstat")
    expect(counter?.read()).toBe(5)
  })

  test("is null with neither", () => {
    expect(linuxOomKillCounter(fakeRoot({ "proc/self/cgroup": "0::/\n" }))).toBeNull()
  })
})

describe("OutOfMemoryWatch on Linux", () => {
  const SIGKILLED = "Claude Code process terminated by signal SIGKILL"

  test("an OOM kill during the turn, with the process killed by SIGKILL, is one", async () => {
    const { counter, set } = fakeCounter(1)
    const watch = new OutOfMemoryWatch({ platform: "linux", counter, now: () => 5_000 })
    const baseline = watch.sample()
    set(2)
    const kill = await watch.detectTurnKill({ message: SIGKILLED, baseline, process: "the Claude Code process (`claude`)" })
    expect(kill).toEqual({ at: 5_000, process: "the Claude Code process (`claude`)", cause: "turn" })
  })

  test("a SIGKILL with no OOM kill is not one", async () => {
    const { counter } = fakeCounter(1)
    const watch = new OutOfMemoryWatch({ platform: "linux", counter })
    const baseline = watch.sample()
    expect(await watch.detectTurnKill({ message: SIGKILLED, baseline, process: "p" })).toBeNull()
  })

  test("an OOM kill with any other exit is not one", async () => {
    const { counter, set } = fakeCounter(1)
    const watch = new OutOfMemoryWatch({ platform: "linux", counter })
    const baseline = watch.sample()
    set(2)
    expect(await watch.detectTurnKill({ message: "Claude Code process exited with code 1", baseline, process: "p" })).toBeNull()
  })

  test("an OOM kill from before the turn started is not this turn's", async () => {
    const { counter, set } = fakeCounter(1)
    const watch = new OutOfMemoryWatch({ platform: "linux", counter })
    set(2)
    const baseline = watch.sample()
    expect(await watch.detectTurnKill({ message: SIGKILLED, baseline, process: "p" })).toBeNull()
  })

  test("a kill the poll saw first keeps the time the poll saw it", async () => {
    const { counter, set } = fakeCounter(0)
    let now = 1_000
    const watch = new OutOfMemoryWatch({ platform: "linux", counter, now: () => now })
    const baseline = watch.sample()
    set(1)
    now = 2_000
    watch.sample()
    now = 9_000
    expect((await watch.detectTurnKill({ message: SIGKILLED, baseline, process: "p" }))?.at).toBe(2_000)
  })

  test("a shutdown right after a kill is an OOM shutdown, and one long after is not", () => {
    const { counter, set } = fakeCounter(0)
    let now = 1_000
    const watch = new OutOfMemoryWatch({ platform: "linux", counter, now: () => now })
    expect(watch.detectShutdownKill()).toBeNull()
    set(1)
    now = 2_000
    expect(watch.detectShutdownKill()).toEqual({ at: 2_000, process: "Kanna's service", cause: "shutdown" })
    now = 2_000 + OOM_SHUTDOWN_WINDOW_MS + 1
    expect(watch.detectShutdownKill()).toBeNull()
  })
})

describe("OutOfMemoryWatch on macOS", () => {
  const jetsam = "2026-12-19 10:00:00.1 E kernel[0:1] memorystatus: killing_top_process pid 7 [claude] (vm-pageshortage 1) 100KB"

  test("a SIGKILL death with a machine-wide jetsam kill is one", async () => {
    const watch = new OutOfMemoryWatch({ platform: "darwin", readJetsamLog: async () => jetsam, now: () => 42 })
    expect(await watch.detectTurnKill({ message: "terminated by signal SIGKILL", baseline: null, process: "p" }))
      .toEqual({ at: 42, process: "p", cause: "turn" })
  })

  test("without a jetsam kill nothing is claimed, and the log is only read after a SIGKILL", async () => {
    let reads = 0
    const watch = new OutOfMemoryWatch({ platform: "darwin", readJetsamLog: async () => { reads += 1; return "" } })
    expect(await watch.detectTurnKill({ message: "terminated by signal SIGKILL", baseline: null, process: "p" })).toBeNull()
    expect(await watch.detectTurnKill({ message: "exited with code 1", baseline: null, process: "p" })).toBeNull()
    expect(reads).toBe(1)
    expect(watch.detectShutdownKill()).toBeNull()
  })
})

describe("the repeat guard", () => {
  test("a second kill within the window is a repeat; the same kill, or one long after, is not", () => {
    expect(isRepeatOom(undefined, 1_000)).toBe(false)
    expect(isRepeatOom(1_000, 1_000)).toBe(false)
    expect(isRepeatOom(1_000, 1_000 + 60_000)).toBe(true)
    expect(isRepeatOom(1_000, 1_000 + OOM_REPEAT_WINDOW_MS)).toBe(false)
  })
})

describe("what the agent is told", () => {
  test("says memory ran out, what was killed and when, and not to relaunch the same", () => {
    const message = outOfMemoryResumeMessage({ at: Date.UTC(2026, 11, 19, 14, 3, 12), process: "the Claude Code process (`claude`)", cause: "turn" })
    expect(message).toContain("The machine ran out of memory at about 2026-12-19T14:03:12Z")
    expect(message).toContain("killed the Claude Code process (`claude`) with SIGKILL")
    expect(message).toContain("Do not relaunch the same workload")
    expect(message.startsWith("<system-message>")).toBe(true)
  })

  test("a shutdown's says Kanna was stopped", () => {
    const message = outOfMemoryResumeMessage({ at: 0, process: "Kanna's service", cause: "shutdown" })
    expect(message).toContain("stopped Kanna's service")
  })

  test("the repeat error says twice", () => {
    expect(outOfMemoryRepeatError({ at: 600_000, process: "p", cause: "turn" }, 0)).toContain("ran out of memory twice within 30 minutes")
  })
})
