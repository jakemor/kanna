import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  commandExists,
  hasCommand,
  inheritShellPath,
  mergePathLists,
  parseShellPathOutput,
  resolveCommandPath,
  SHELL_ENV_IMPORTED_ENV_VAR,
  spawnDetached,
  spawnTarget,
} from "./process-utils"

let fakeHome: string | null = null

afterEach(() => {
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true })
  fakeHome = null
})

describe("resolveCommandPath", () => {
  test("finds binaries the login-shell PATH misses in well-known user bin dirs", () => {
    // e.g. the native Claude Code installer's ~/.local/bin, whose PATH line
    // goes to the interactive shell rc that `sh -lc` never reads on macOS.
    fakeHome = mkdtempSync(path.join(tmpdir(), "kanna-home-"))
    const binDir = path.join(fakeHome, ".local", "bin")
    mkdirSync(binDir, { recursive: true })
    const binary = path.join(binDir, "kanna-fake-cli")
    writeFileSync(binary, "#!/bin/sh\nexit 0\n")
    chmodSync(binary, 0o755)

    expect(resolveCommandPath("kanna-fake-cli", fakeHome)).toBe(binary)
    expect(resolveCommandPath("kanna-missing-cli", fakeHome)).toBeNull()
  })

  test("login-shell resolution still wins when it succeeds", () => {
    fakeHome = mkdtempSync(path.join(tmpdir(), "kanna-home-"))
    expect(resolveCommandPath("sh", fakeHome)).toMatch(/\/sh$/)
  })
})

// Fatal to every sh (dash, and bash as macOS's /bin/sh), unlike the bash-only
// `${PATH//…}` that Swiftly's env.sh broke dash with.
const BROKEN_PROFILE = ': "${KANNA_TEST_UNSET?profile is broken}"\n'

describe.skipIf(process.platform === "win32")("command lookup with a login profile", () => {
  const ENV_KEYS = ["HOME", "PATH", "SHELL", SHELL_ENV_IMPORTED_ENV_VAR] as const
  const originalEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const)

  afterEach(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  function addCommand(name: string, ...dir: string[]) {
    const binDir = path.join(fakeHome!, ...dir)
    mkdirSync(binDir, { recursive: true })
    const binary = path.join(binDir, name)
    writeFileSync(binary, "#!/bin/sh\necho ran > \"$1\"\n")
    chmodSync(binary, 0o755)
    return binary
  }

  /** A throwaway HOME whose .profile is `profile`, seen by every shell spawned. */
  function useHome(profile: string) {
    const home = mkdtempSync(path.join(tmpdir(), "kanna-home-"))
    fakeHome = home
    writeFileSync(path.join(home, ".profile"), profile)
    process.env.HOME = home
    process.env.PATH = `${path.join(home, "on-path")}:/usr/bin:/bin`
    return home
  }

  test("the broken profile really does end a login sh", () => {
    useHome(BROKEN_PROFILE)
    expect(Bun.spawnSync(["sh", "-lc", "command -v sh"], { env: process.env, stderr: "ignore" }).exitCode).not.toBe(0)
  })

  test("a broken profile doesn't hide a command on PATH", async () => {
    const home = useHome(BROKEN_PROFILE)
    const binary = addCommand("kanna-fake-cli", "on-path")
    expect(hasCommand("kanna-fake-cli", home)).toBe(true)
    expect(await commandExists("kanna-fake-cli", home)).toBe(true)
    expect(spawnTarget("kanna-fake-cli", home)).toBe(binary)
  })

  test("a broken profile doesn't hide a command in a user bin dir", async () => {
    const home = useHome(BROKEN_PROFILE)
    addCommand("kanna-fake-cli", ".bun", "bin")
    expect(hasCommand("kanna-fake-cli", home)).toBe(true)
    expect(await commandExists("kanna-fake-cli", home)).toBe(true)
  })

  test("a missing command is missing, whether or not the profile works", async () => {
    for (const profile of [BROKEN_PROFILE, ""]) {
      const home = useHome(profile)
      expect(hasCommand("kanna-missing-cli", home)).toBe(false)
      expect(await commandExists("kanna-missing-cli", home)).toBe(false)
      expect(spawnTarget("kanna-missing-cli", home)).toBe("kanna-missing-cli")
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("a command only the login shell knows is found, and can be spawned", async () => {
    const home = useHome('export PATH="$HOME/profile-only:$PATH"\n')
    const binary = addCommand("kanna-fake-cli", "profile-only")
    expect(hasCommand("kanna-fake-cli", home)).toBe(true)
    expect(await commandExists("kanna-fake-cli", home)).toBe(true)
    expect(spawnTarget("kanna-fake-cli", home)).toBe(binary)
    await expect(spawnDetached("kanna-fake-cli", [path.join(home, "out")])).resolves.toBeUndefined()
  })

  test("inheritShellPath keeps the server's own PATH when the profile is broken", async () => {
    const home = useHome(BROKEN_PROFILE)
    process.env.SHELL = "/bin/sh"
    delete process.env[SHELL_ENV_IMPORTED_ENV_VAR]
    await inheritShellPath()
    expect(process.env.PATH?.split(":").slice(0, 3)).toEqual([path.join(home, "on-path"), "/usr/bin", "/bin"])
  })
})

describe("mergePathLists", () => {
  test("keeps the current order and appends only what the shell adds", () => {
    expect(mergePathLists("/a:/usr/bin:/b", "/home/.local/bin:/usr/bin:/a::/c")).toBe(
      "/a:/usr/bin:/b:/home/.local/bin:/c"
    )
  })

  test("uses the shell PATH when the current one is empty", () => {
    expect(mergePathLists("", "/x:/y")).toBe("/x:/y")
  })
})

describe("parseShellPathOutput", () => {
  test("ignores rc-file noise around the markers", () => {
    const output = "Welcome!\n__KANNA_SHELL_PATH__\n/one:/two\n__KANNA_SHELL_PATH__\nbye\n"
    expect(parseShellPathOutput(output)).toBe("/one:/two")
  })

  test("returns null when the shell printed nothing usable", () => {
    expect(parseShellPathOutput("")).toBeNull()
    expect(parseShellPathOutput("__KANNA_SHELL_PATH__\n\n__KANNA_SHELL_PATH__")).toBeNull()
  })
})

describe("spawnDetached", () => {
  test("rejects when the command does not exist", async () => {
    await expect(spawnDetached("definitely-not-a-real-command-kanna", [])).rejects.toThrow("Command not found")
  })

  test("resolves when the process starts successfully", async () => {
    await expect(spawnDetached("sh", ["-c", "exit 0"])).resolves.toBeUndefined()
  })
})
