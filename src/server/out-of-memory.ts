import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentProvider } from "../shared/types"

/**
 * Telling a turn that the machine ran out of memory.
 *
 * An agent's job can use up the machine's RAM. The kernel then kills a
 * process, often the provider's own CLI. Resumed with a bare "carry on", the
 * agent has no idea it crashed the machine and relaunches the same job: on one
 * Linux VM that happened nine times in a row. So a kill is detected here, and
 * the resumed turn is told what happened (`outOfMemoryResumeMessage`).
 */

/** An out-of-memory kill that hit a chat's turn. Persisted on the chat as `resumeOom`. */
export interface OomKill {
  /**
   * When the kill was seen, epoch ms. It is also the kill's identity for the
   * repeat guard (`isRepeatOom`), so the turn-failure path and the shutdown
   * path agree on one kill: both read it from `OutOfMemoryWatch.lastKillAt`.
   */
  at: number
  /** What was killed, as the agent reads it: "the Claude Code process (`claude`)". */
  process: string
  /** "turn": the provider process died. "shutdown": Kanna's own service was stopped. */
  cause: "turn" | "shutdown"
}

/**
 * A second kill this soon after the one a chat was resumed from means the
 * agent repeated what used the memory. The turn fails instead of resuming,
 * so a job that keeps exhausting memory can't loop.
 */
export const OOM_REPEAT_WINDOW_MS = 30 * 60_000

/**
 * How recent a kill must be for a shutdown to count as caused by it. systemd's
 * `OOMPolicy=stop` sends SIGTERM within a second or two of the kill; the
 * margin covers the poll interval and a slow stop, and keeps a kill from long
 * before a routine restart from being blamed for it.
 */
export const OOM_SHUTDOWN_WINDOW_MS = 60_000

/** How often the counter is read, so a kill is timestamped near when it happened. */
const POLL_MS = 10_000

/** Whether a kill at `at` is a second one for a chat that was resumed from one at `previousAt`. */
export function isRepeatOom(previousAt: number | undefined, at: number) {
  if (previousAt === undefined) return false
  // The same kill seen twice: the turn failed and was resumed, then systemd
  // stopped Kanna for that same kill and the boot resumes it again.
  if (at === previousAt) return false
  return Math.abs(at - previousAt) < OOM_REPEAT_WINDOW_MS
}

// ── Linux: the kernel's oom_kill counter ─────────────────────────────────

/** The cgroup v2 path in `/proc/self/cgroup` (the `0::` line), or null on cgroup v1. */
export function cgroupV2Path(procSelfCgroup: string): string | null {
  for (const line of procSelfCgroup.split("\n")) {
    if (line.startsWith("0::")) return line.slice(3).trim() || "/"
  }
  return null
}

/** The `oom_kill` count in a cgroup's `memory.events` or in `/proc/vmstat`, which share the line format. */
export function parseOomKillCount(text: string): number | null {
  const match = /^oom_kill[ \t]+(\d+)[ \t]*$/m.exec(text)
  return match ? Number(match[1]) : null
}

export interface OomKillCounter {
  read: () => number | null
  /** "cgroup": kills of processes in Kanna's own cgroup. "vmstat": kills anywhere on the machine. */
  source: "cgroup" | "vmstat"
}

/**
 * The kernel's count of out-of-memory kills, readable without root.
 *
 * Kanna's own cgroup first. Agent processes are spawned into it (under systemd,
 * `kanna.service`'s cgroup), and its `memory.events` counts a kill of any of
 * them, whether the cgroup hit its own limit or the whole machine ran out: the
 * kernel charges every kill to the victim's memory cgroup. `/proc/vmstat`
 * (kernel 4.13+) is the fallback on cgroup v1. It counts kills on the whole
 * machine, which still means memory ran out, just not necessarily ours.
 *
 * The kernel log would name the victim, but `dmesg` needs root on most
 * distributions (`kernel.dmesg_restrict`), and the journal needs the
 * systemd-journal group.
 *
 * `root` lets tests point it at a fake `/proc` and `/sys`.
 */
export function linuxOomKillCounter(root = "/"): OomKillCounter | null {
  const read = (path: string) => {
    try {
      return readFileSync(join(root, path), "utf8")
    } catch {
      return null
    }
  }
  const procCgroup = read("proc/self/cgroup")
  const cgroup = procCgroup ? cgroupV2Path(procCgroup) : null
  if (cgroup) {
    const eventsPath = join("sys/fs/cgroup", cgroup, "memory.events")
    const events = read(eventsPath)
    if (events && parseOomKillCount(events) !== null) {
      return { source: "cgroup", read: () => parseOomKillCount(read(eventsPath) ?? "") }
    }
  }
  const vmstat = read("proc/vmstat")
  if (vmstat && parseOomKillCount(vmstat) !== null) {
    return { source: "vmstat", read: () => parseOomKillCount(read("proc/vmstat") ?? "") }
  }
  return null
}

// ── macOS: jetsam in the kernel log ──────────────────────────────────────

/**
 * Jetsam causes that mean the machine itself ran out of memory. Left out on
 * purpose: `per-process-limit` and `highwater` (one process over its own
 * limit), `idle-exit` and `diagnostic`, none of which say the machine is short.
 */
const MACHINE_JETSAM_CAUSES = [
  "vm-pageshortage",
  "vm-compressor-thrashing",
  "vm-compressor-space-shortage",
  "zone-map-exhaustion",
  "lowswap",
  "fc-thrashing",
]

/**
 * The process named in the first machine-memory jetsam kill in `log show`
 * output, or null. A line reads like
 * `kernel: memorystatus: killing_top_process pid 4242 [claude] (vm-compressor-space-shortage 3) …`.
 */
export function parseJetsamKill(logOutput: string): string | null {
  for (const line of logOutput.split("\n")) {
    if (!/memorystatus/.test(line) || !/kill/i.test(line)) continue
    if (!MACHINE_JETSAM_CAUSES.some((cause) => line.includes(`(${cause}`))) continue
    return /\[([^\]]+)\]/.exec(line.slice(line.indexOf("memorystatus")))?.[1] ?? "a process"
  }
  return null
}

/**
 * The last few minutes of jetsam kills from the unified log. Run only after a
 * provider died by SIGKILL, since `log show` takes about a second even over a
 * short window (34 s over six hours). A failure reads as no kill, so macOS
 * never claims memory ran out without the kernel saying so.
 */
function readRecentJetsamLog(): Promise<string> {
  return new Promise((resolve) => {
    let output = ""
    let child: ReturnType<typeof spawn>
    try {
      child = spawn("/usr/bin/log", [
        "show", "--last", "3m", "--style", "compact",
        "--predicate", "sender == \"kernel\" AND eventMessage CONTAINS \"memorystatus\"",
      ], { stdio: ["ignore", "pipe", "ignore"] })
    } catch {
      resolve("")
      return
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000)
    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString() })
    child.once("error", () => { clearTimeout(timer); resolve("") })
    child.once("close", () => { clearTimeout(timer); resolve(output) })
  })
}

// ── Process deaths ───────────────────────────────────────────────────────

/**
 * How a provider adapter words its process's exit, so `isKilledBySigkill`
 * can recognise the death however each adapter otherwise reports it. Node
 * gives a killed child `code === null` and the signal, which the adapters
 * used to drop ("exited with code unknown").
 */
export function describeProcessExit(name: string, code: number | null, signal: NodeJS.Signals | null, detail?: string) {
  const exit = signal ? `${name} was killed by ${signal}` : `${name} exited with code ${code ?? "unknown"}`
  const trimmed = detail?.trim()
  if (!trimmed) return exit
  return signal ? `${exit}: ${trimmed}` : trimmed
}

/**
 * Whether a turn's error says its process was killed by SIGKILL, which is
 * what the out-of-memory killer and jetsam send. The Claude Agent SDK says
 * "terminated by signal SIGKILL"; a shell wrapper exits 137 (128 + 9).
 */
export function isKilledBySigkill(message: string) {
  return /\bSIGKILL\b|\bsignal 9\b|\bcode 137\b/.test(message)
}

/** The process a provider runs a turn in, as the note names it. */
export function providerProcessLabel(provider: AgentProvider) {
  switch (provider) {
    case "claude": return "the Claude Code process (`claude`)"
    case "codex": return "the Codex process (`codex app-server`)"
    case "cursor": return "the Cursor agent process (`cursor-agent`)"
    case "grok": return "the Grok process (`grok`)"
    case "antigravity": return "the Antigravity process (`agy`)"
    case "pi": return "the Pi agent"
  }
}

// ── The watch ────────────────────────────────────────────────────────────

export interface OutOfMemoryWatchOptions {
  platform?: NodeJS.Platform
  /** Linux. Defaults to `linuxOomKillCounter()`. Null where there is none. */
  counter?: OomKillCounter | null
  /** macOS. Recent kernel log lines about jetsam. */
  readJetsamLog?: () => Promise<string>
  now?: () => number
}

/**
 * Watches for out-of-memory kills, so a turn whose process died can tell an
 * OOM kill from any other crash.
 *
 * On Linux it reads the kernel's `oom_kill` counter at every turn start, every
 * ten seconds, and when a turn fails. A rise is stamped with the time it was
 * first seen (`lastKillAt`). A turn whose process died by SIGKILL while the
 * counter rose past the turn's own starting count was OOM-killed.
 *
 * On macOS there is no counter. A SIGKILL death is checked against the last
 * three minutes of jetsam kills in the kernel log, and only a kill for a
 * machine-wide shortage counts. Anywhere else, nothing is ever claimed.
 */
export class OutOfMemoryWatch {
  private readonly platform: NodeJS.Platform
  private readonly counter: OomKillCounter | null
  private readonly readJetsamLog: () => Promise<string>
  private readonly now: () => number
  private count: number | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  /** When a rise in the counter was last seen. */
  lastKillAt: number | null = null

  constructor(options: OutOfMemoryWatchOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.counter = options.counter !== undefined
      ? options.counter
      : this.platform === "linux" ? linuxOomKillCounter() : null
    this.readJetsamLog = options.readJetsamLog ?? readRecentJetsamLog
    this.now = options.now ?? Date.now
    this.count = this.counter?.read() ?? null
  }

  start() {
    if (!this.counter || this.timer) return
    this.timer = setInterval(() => this.sample(), POLL_MS)
    this.timer.unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Reads the counter, stamping a rise. Returns the count, which a turn keeps as its baseline. */
  sample(): number | null {
    const count = this.counter?.read() ?? null
    if (count === null) return this.count
    if (this.count !== null && count > this.count) this.lastKillAt = this.now()
    this.count = count
    return count
  }

  /**
   * The kill that ended a turn, when its error was the provider's process
   * dying to the out-of-memory killer. `baseline` is `sample()` from when the
   * turn started.
   */
  async detectTurnKill(args: { message: string; baseline: number | null | undefined; process: string }): Promise<OomKill | null> {
    if (!isKilledBySigkill(args.message)) return null
    if (this.platform === "darwin") {
      const victim = parseJetsamKill(await this.readJetsamLog())
      return victim ? { at: this.now(), process: args.process, cause: "turn" } : null
    }
    if (!this.counter || args.baseline == null) return null
    const count = this.sample()
    if (count === null || count <= args.baseline || this.lastKillAt === null) return null
    return { at: this.lastKillAt, process: args.process, cause: "turn" }
  }

  /**
   * The kill behind Kanna being stopped, when there was one moments ago.
   * Under systemd's `OOMPolicy=stop`, an OOM kill of any process in the
   * service stops the whole service, and this runs from the SIGTERM. The
   * cgroup still exists then, so its counter is still readable. Linux only:
   * nothing on macOS stops Kanna for memory.
   */
  detectShutdownKill(): OomKill | null {
    if (!this.counter) return null
    this.sample()
    if (this.lastKillAt === null || this.now() - this.lastKillAt > OOM_SHUTDOWN_WINDOW_MS) return null
    return { at: this.lastKillAt, process: "Kanna's service", cause: "shutdown" }
  }
}

// ── What the agent and the user are told ─────────────────────────────────

function formatKillTime(at: number) {
  return new Date(at).toISOString().replace(/\.\d+Z$/, "Z")
}

function whatHappened(kill: OomKill) {
  const at = formatKillTime(kill.at)
  return kill.cause === "shutdown"
    ? `The machine ran out of memory at about ${at}. The out-of-memory killer stopped Kanna's service, and with it your process, mid-task. Kanna has restarted and resumed this turn.`
    : `The machine ran out of memory at about ${at}, and the out-of-memory killer killed ${kill.process} with SIGKILL, mid-task. Kanna has resumed this turn.`
}

/**
 * Wire-only prompt that restarts a turn after an out-of-memory kill. It says
 * plainly that the agent's own work most likely used the memory up, because
 * the agent can't see the kill and, told only to carry on, runs the same job
 * again.
 */
export function outOfMemoryResumeMessage(kill: OomKill) {
  return `<system-message>
${whatHappened(kill)}
Whatever you were running when memory ran out most likely used it up. Do not relaunch the same workload as it was. Reduce its memory use first: run fewer workers or parallel slots, use smaller batches, or put a memory cap on it (the tool's own limit, \`ulimit -v\`, or \`systemd-run --scope -p MemoryMax=…\`). Check free memory (\`free -h\`, or \`vm_stat\` on macOS) before starting anything large. If you can't make it fit, stop and ask the user before running it again.
If memory runs out again soon, Kanna will not resume the turn a second time.
Whatever you were doing last may not have completed. Re-check the state of any file you were editing and any command you had running before assuming it finished.
</system-message>`
}

/** The note the transcript shows where the turn was cut short and resumed. */
export function outOfMemoryTranscriptNote(kill: OomKill) {
  const at = formatKillTime(kill.at)
  const what = kill.cause === "shutdown"
    ? "Kanna's service was stopped by the out-of-memory killer and restarted"
    : `the out-of-memory killer killed ${kill.process}`
  return `The machine ran out of memory at about ${at}, and ${what}. Kanna resumed the turn and told the agent to cut its memory use rather than relaunch the same workload.`
}

/** The error a turn fails with when memory ran out again soon after it was resumed from a first kill. */
export function outOfMemoryRepeatError(kill: OomKill, previousAt: number) {
  return `The machine ran out of memory twice within ${OOM_REPEAT_WINDOW_MS / 60_000} minutes while this chat was working (about ${formatKillTime(previousAt)} and ${formatKillTime(kill.at)}). Kanna did not resume the turn again, so the same workload doesn't keep exhausting memory. Reduce what it runs at once before asking the agent to continue.`
}
