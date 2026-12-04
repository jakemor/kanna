/**
 * Why a Claude turn couldn't start, said plainly.
 *
 * When the spawn fails with ENOENT and the binary file exists, the Agent SDK
 * reports "native binary … exists but failed to launch … does not match this
 * system's libc". But Bun reports a missing working directory the same way
 * (`ENOENT: posix_spawn '<binary>'`, naming the binary, not the folder). So a
 * chat in a project whose folder isn't on this machine looked like a wrong
 * Claude build. That happened on a Linux VM that had project records copied
 * from a Mac but not their folders. Kanna checks the folder before it
 * spawns. If the spawn still fails, it gathers what the SDK hides: the binary's
 * real format and arch, whether its ELF loader exists, and the spawn error
 * itself.
 */

import { spawnSync } from "node:child_process"
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs"
import { LOG_PREFIX } from "../shared/branding"

/** The user-facing error for a project folder that can't be a working directory, or null if it can. */
export function projectFolderProblem(localPath: string): string | null {
  let isDirectory: boolean
  try {
    isDirectory = statSync(localPath).isDirectory()
  } catch {
    return `The project folder ${localPath} doesn't exist on this machine, so Claude can't start in it. Create the folder, or start the chat in a project that's here.`
  }
  return isDirectory
    ? null
    : `The project path ${localPath} is a file, not a folder, so Claude can't start in it.`
}

/** The SDK's wording for a spawn that failed with ENOENT, for either a native binary or a JS entry point. */
export function isClaudeLaunchFailure(message: string): boolean {
  return /Claude Code (?:native binary|executable) (?:at .* exists but failed to launch|not found at )/.test(message)
}

export interface BinaryInfo {
  format: "elf" | "mach-o" | "mach-o-universal" | "script" | "unknown"
  /** In `process.arch` terms (x64, arm64…) where known. */
  arch: string | null
  /** ELF only: the dynamic loader it asks for (glibc's /lib64/ld-linux-x86-64.so.2, musl's /lib/ld-musl-*). */
  interpreter: string | null
}

const ELF_MACHINES: Record<number, string> = { 0x03: "ia32", 0x28: "arm", 0x3e: "x64", 0xb7: "arm64", 0xf3: "riscv64" }
const MACHO_CPUS: Record<number, string> = { 0x01000007: "x64", 0x0100000c: "arm64" }
const PT_INTERP = 3

/**
 * Reads only the header (the native `claude` is ~400 MB). Handles 64-bit
 * little-endian ELF, which is every Linux build Claude Code ships.
 */
export function parseBinaryHeader(header: Uint8Array): BinaryInfo {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  const unknown: BinaryInfo = { format: "unknown", arch: null, interpreter: null }
  if (header.length < 4) return unknown

  if (header[0] === 0x23 && header[1] === 0x21) return { format: "script", arch: null, interpreter: null }

  if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
    if (header.length < 64) return { format: "elf", arch: null, interpreter: null }
    const machine = view.getUint16(18, true)
    const arch = ELF_MACHINES[machine] ?? `elf-machine-0x${machine.toString(16)}`
    // EI_CLASS 2 is 64-bit, EI_DATA 1 is little-endian.
    if (header[4] !== 2 || header[5] !== 1) return { format: "elf", arch, interpreter: null }
    const phoff = Number(view.getBigUint64(32, true))
    const phentsize = view.getUint16(54, true)
    const phnum = view.getUint16(56, true)
    let interpreter: string | null = null
    for (let index = 0; index < phnum; index += 1) {
      const entry = phoff + index * phentsize
      if (entry + 40 > header.length) break
      if (view.getUint32(entry, true) !== PT_INTERP) continue
      const offset = Number(view.getBigUint64(entry + 8, true))
      const size = Number(view.getBigUint64(entry + 32, true))
      if (offset + size > header.length) break
      interpreter = new TextDecoder().decode(header.subarray(offset, offset + size)).replace(/\0+$/, "")
      break
    }
    return { format: "elf", arch, interpreter }
  }

  const magic = view.getUint32(0, false)
  if (magic === 0xcafebabe) return { format: "mach-o-universal", arch: null, interpreter: null }
  // 0xfeedfacf written little-endian, as every 64-bit Mac binary is.
  if (magic === 0xcffaedfe && header.length >= 8) {
    const cpu = view.getUint32(4, true)
    return { format: "mach-o", arch: MACHO_CPUS[cpu] ?? `macho-cpu-0x${cpu.toString(16)}`, interpreter: null }
  }
  return unknown
}

function readBinaryInfo(binaryPath: string): BinaryInfo | { error: string } {
  let fd: number | null = null
  try {
    fd = openSync(binaryPath, "r")
    const header = new Uint8Array(64 * 1024)
    const length = readSync(fd, header, 0, header.length, 0)
    return parseBinaryHeader(header.subarray(0, length))
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

export interface ClaudeLaunchDiagnosis {
  binaryPath: string
  realPath: string | null
  host: string
  binary: BinaryInfo | { error: string }
  interpreterPresent: boolean | null
  cwd: string
  cwdProblem: string | null
  /** What a fresh `claude --version` spawn in the same folder reports, or null if it ran. */
  spawnError: string | null
}

export interface DiagnoseClaudeLaunchDeps {
  probeSpawn?: (binaryPath: string, cwd: string) => string | null
}

function probeSpawn(binaryPath: string, cwd: string): string | null {
  const result = spawnSync(binaryPath, ["--version"], { cwd, stdio: "ignore", timeout: 15_000 })
  if (result.error) {
    const error = result.error as NodeJS.ErrnoException
    return [error.code, error.syscall, error.message].filter(Boolean).join(" · ")
  }
  if (result.signal) return `exited on ${result.signal}`
  return result.status === 0 ? null : `exited with code ${result.status}`
}

/**
 * Runs only after a launch has failed, so the extra `--version` spawn costs
 * nothing on the normal path. It reproduces the error the SDK swallowed.
 */
export function diagnoseClaudeLaunch(
  args: { binaryPath: string; cwd: string },
  deps: DiagnoseClaudeLaunchDeps = {}
): ClaudeLaunchDiagnosis {
  let realPath: string | null = null
  try {
    realPath = realpathSync(args.binaryPath)
  } catch {
    // Missing: the spawn error below says so.
  }
  const binary = readBinaryInfo(args.binaryPath)
  const interpreter = "interpreter" in binary ? binary.interpreter : null
  return {
    binaryPath: args.binaryPath,
    realPath: realPath && realPath !== args.binaryPath ? realPath : null,
    host: `${process.platform}/${process.arch}`,
    binary,
    interpreterPresent: interpreter ? existsSync(interpreter) : null,
    cwd: args.cwd,
    cwdProblem: projectFolderProblem(args.cwd),
    spawnError: (deps.probeSpawn ?? probeSpawn)(args.binaryPath, args.cwd),
  }
}

/** One line for the log and the chat: what Kanna found, most likely cause first. */
export function describeClaudeLaunchDiagnosis(diagnosis: ClaudeLaunchDiagnosis): string {
  const binary = "error" in diagnosis.binary
    ? `unreadable (${diagnosis.binary.error})`
    : [
        diagnosis.binary.format,
        diagnosis.binary.arch,
        diagnosis.binary.interpreter
          ? `loader ${diagnosis.binary.interpreter} ${diagnosis.interpreterPresent ? "present" : "MISSING"}`
          : null,
      ].filter(Boolean).join(", ")
  const parts = [
    `binary ${diagnosis.binaryPath}${diagnosis.realPath ? ` → ${diagnosis.realPath}` : ""} (${binary})`,
    `host ${diagnosis.host}`,
    `cwd ${diagnosis.cwd}${diagnosis.cwdProblem ? " (MISSING)" : ""}`,
    `spawn ${diagnosis.spawnError ?? "ok"}`,
  ]
  return parts.join(" · ")
}

/**
 * Passes the stream through, and turns the SDK's launch error into one that
 * carries the diagnosis, logged to the server's output as well.
 */
export async function* withClaudeLaunchDiagnostics<T>(
  stream: AsyncIterable<T>,
  args: { binaryPath: string; cwd: string },
  deps: DiagnoseClaudeLaunchDeps & { log?: (line: string) => void } = {}
): AsyncGenerator<T> {
  try {
    yield* stream
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!isClaudeLaunchFailure(message)) throw error
    const summary = describeClaudeLaunchDiagnosis(diagnoseClaudeLaunch(args, deps))
    ;(deps.log ?? console.error)(`${LOG_PREFIX} claude launch failed: ${summary} · sdk: ${message}`)
    throw new Error(`${message}\n\nKanna checked: ${summary}`, { cause: error })
  }
}
