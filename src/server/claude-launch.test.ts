import { describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  describeClaudeLaunchDiagnosis,
  diagnoseClaudeLaunch,
  isClaudeLaunchFailure,
  parseBinaryHeader,
  projectFolderProblem,
  withClaudeLaunchDiagnostics,
} from "./claude-launch"

// The SDK's message from the failed turn on the Linux VM, verbatim.
const SDK_LIBC_MESSAGE = "Claude Code native binary at /home/kanna/.local/bin/claude exists but failed to launch. This usually means the binary does not match this system's libc — e.g. spawning a musl-linked binary on a glibc Linux host fails because the musl dynamic loader (/lib/ld-musl-*) is missing. Specify a matching binary with options.pathToClaudeCodeExecutable."

/** A minimal 64-bit little-endian ELF: header, one PT_INTERP program header, the loader path. */
function elfHeader(machine: number, interpreter: string): Uint8Array {
  const interp = new TextEncoder().encode(`${interpreter}\0`)
  const bytes = new Uint8Array(64 + 56 + interp.length)
  const view = new DataView(bytes.buffer)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])
  view.setUint16(18, machine, true)
  view.setBigUint64(32, 64n, true) // e_phoff
  view.setUint16(54, 56, true) // e_phentsize
  view.setUint16(56, 1, true) // e_phnum
  view.setUint32(64, 3, true) // PT_INTERP
  view.setBigUint64(64 + 8, 120n, true) // p_offset
  view.setBigUint64(64 + 32, BigInt(interp.length), true) // p_filesz
  bytes.set(interp, 120)
  return bytes
}

describe("projectFolderProblem", () => {
  test("a folder that exists is fine", () => {
    expect(projectFolderProblem(tmpdir())).toBeNull()
  })

  test("a missing folder is named", () => {
    expect(projectFolderProblem("/nonexistent/Kanna/keyboard-ai")).toContain("/nonexistent/Kanna/keyboard-ai doesn't exist")
  })

  test("a file is not a folder", () => {
    const file = join(mkdtempSync(join(tmpdir(), "claude-launch-")), "not-a-dir")
    writeFileSync(file, "")
    expect(projectFolderProblem(file)).toContain("is a file")
  })
})

describe("isClaudeLaunchFailure", () => {
  test("matches the SDK's launch errors only", () => {
    expect(isClaudeLaunchFailure(SDK_LIBC_MESSAGE)).toBe(true)
    expect(isClaudeLaunchFailure("Claude Code native binary not found at /x/claude. Please ensure…")).toBe(true)
    expect(isClaudeLaunchFailure("Claude Code executable at /x/cli.js exists but failed to launch.")).toBe(true)
    expect(isClaudeLaunchFailure("Claude Code process exited with code 1")).toBe(false)
  })
})

describe("parseBinaryHeader", () => {
  test("glibc x64 ELF names its loader", () => {
    expect(parseBinaryHeader(elfHeader(0x3e, "/lib64/ld-linux-x86-64.so.2"))).toEqual({
      format: "elf",
      arch: "x64",
      interpreter: "/lib64/ld-linux-x86-64.so.2",
    })
  })

  test("musl arm64 ELF names its loader", () => {
    expect(parseBinaryHeader(elfHeader(0xb7, "/lib/ld-musl-aarch64.so.1"))).toEqual({
      format: "elf",
      arch: "arm64",
      interpreter: "/lib/ld-musl-aarch64.so.1",
    })
  })

  test("Mach-O arm64", () => {
    const bytes = new Uint8Array(32)
    const view = new DataView(bytes.buffer)
    view.setUint32(0, 0xfeedfacf, true)
    view.setUint32(4, 0x0100000c, true)
    expect(parseBinaryHeader(bytes)).toEqual({ format: "mach-o", arch: "arm64", interpreter: null })
  })

  test("a shell wrapper", () => {
    expect(parseBinaryHeader(new TextEncoder().encode("#!/bin/sh\nexec claude"))).toEqual({
      format: "script",
      arch: null,
      interpreter: null,
    })
  })

  test("the running bun matches this host", () => {
    const info = diagnoseClaudeLaunch({ binaryPath: process.execPath, cwd: tmpdir() }, { probeSpawn: () => null }).binary
    if (process.platform !== "linux" && process.platform !== "darwin") return
    expect(info).toMatchObject({ format: process.platform === "linux" ? "elf" : "mach-o", arch: process.arch })
  })
})

describe("withClaudeLaunchDiagnostics", () => {
  test("a missing folder shows up in the diagnosis, not only the SDK's libc guess", async () => {
    const logged: string[] = []
    async function* failing(): AsyncGenerator<number> {
      yield 1
      throw new Error(SDK_LIBC_MESSAGE)
    }
    const seen: number[] = []
    let caught: Error | null = null
    try {
      for await (const value of withClaudeLaunchDiagnostics(
        failing(),
        { binaryPath: process.execPath, cwd: "/nonexistent/Kanna/keyboard-ai" },
        { log: (line) => logged.push(line) },
      )) seen.push(value)
    } catch (error) {
      caught = error as Error
    }
    expect(seen).toEqual([1])
    expect(caught?.message).toStartWith(SDK_LIBC_MESSAGE)
    expect(caught?.message).toContain("cwd /nonexistent/Kanna/keyboard-ai (MISSING)")
    expect(caught?.message).toContain(`host ${process.platform}/${process.arch}`)
    expect(caught?.message).toContain("spawn ENOENT")
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain("claude launch failed")
  })

  test("other errors pass through untouched", async () => {
    const original = new Error("Claude Code process exited with code 1")
    async function* failing(): AsyncGenerator<number> {
      throw original
    }
    const iterate = async () => {
      for await (const _ of withClaudeLaunchDiagnostics(failing(), { binaryPath: "/x", cwd: "/y" })) { /* empty */ }
    }
    await expect(iterate()).rejects.toBe(original)
  })
})

describe("describeClaudeLaunchDiagnosis", () => {
  test("flags a missing ELF loader", () => {
    const line = describeClaudeLaunchDiagnosis({
      binaryPath: "/home/u/.local/bin/claude",
      realPath: "/home/u/.local/share/claude/versions/2.1.336",
      host: "linux/x64",
      binary: { format: "elf", arch: "x64", interpreter: "/lib/ld-musl-x86_64.so.1" },
      interpreterPresent: false,
      cwd: "/home/u",
      cwdProblem: null,
      spawnError: "ENOENT · spawn /home/u/.local/bin/claude",
    })
    expect(line).toBe(
      "binary /home/u/.local/bin/claude → /home/u/.local/share/claude/versions/2.1.336 (elf, x64, loader /lib/ld-musl-x86_64.so.1 MISSING) · host linux/x64 · cwd /home/u · spawn ENOENT · spawn /home/u/.local/bin/claude"
    )
  })
})
