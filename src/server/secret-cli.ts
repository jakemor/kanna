import { spawn } from "node:child_process"
import os from "node:os"
import process from "node:process"
import { CLI_COMMAND, getDataDir } from "../shared/branding"
import { isSecretKey, SECRET_VALUE_MAX_LENGTH } from "../shared/secrets"
import { callChatTool } from "./kanna-tool-cli"
import type { KannaToolResult } from "./kanna-tools"
import { SecretsService, resolveSecretsProject } from "./secrets"

/**
 * `kanna secret`: how an agent uses a secret without reading it, and saves
 * one it made without showing it. `exec` hands the values to a child process
 * as environment variables and prints nothing of them; `capture` saves what
 * a command prints, the one way a value an agent creates gets into the
 * store; `list` prints names.
 *
 * The project is the one whose folder the shell is in (`resolveSecretsProject`),
 * so an agent reaches its own project's secrets. In a chat's shell there is
 * more to ask the server (`SecretCliDeps.tool`): the secrets of the chat
 * that sent this one its work (`secret-chain.ts`), and where a new one goes.
 * The values this process reads or saves itself never pass through the
 * server, and none it is handed is printed.
 */

const USAGE = [
  `Usage: ${CLI_COMMAND} secret exec KEY [KEY...] -- <command> [args...]`,
  `       ${CLI_COMMAND} secret capture NAME [--replace] -- <command> [args...]`,
  `       ${CLI_COMMAND} secret rename OLD NEW`,
  `       ${CLI_COMMAND} secret list [--json]`,
  "",
  "exec     Run <command> with the named secrets of this folder's Kanna project",
  "         set as environment variables. Its exit code is passed through.",
  "         In a chat working for another chat, a name this project lacks is",
  "         looked for in the secrets of the chat that sent the work.",
  "capture  Run <command> and save what it prints (stdout, trimmed) as the",
  "         secret NAME for this project, without showing it. For a credential",
  "         you create or obtain: save it as it is made, then use it with exec.",
  "         When the command prints more than the value, filter it inside the",
  "         command, for example:",
  `           ${CLI_COMMAND} secret capture DEPLOY_TOKEN -- sh -c 'create-token --json | jq -r .token'`,
  "         A name already saved is refused before the command runs;",
  "         --replace replaces it, as when rotating a credential you made.",
  "rename   Name a secret the user attached to a message with a description,",
  "         saved as ATTACHED_SECRET_... until then. Nothing is replaced.",
  "list     Name the secrets saved for this folder's Kanna project, and those",
  "         exec can use from the chat that sent this one its work.",
  "",
  "Agents ask the user for secrets with Kanna's request_secrets tool. Values are never printed.",
].join("\n")

export interface SecretCliDeps {
  cwd: string
  env: Record<string, string | undefined>
  stdout: (text: string) => void
  stderr: (text: string) => void
  service: SecretsService
  /** Runs the command with stdio passed through and resolves with its exit code. */
  run: (command: string, args: string[], env: Record<string, string | undefined>) => Promise<number>
  /**
   * Runs the command and resolves with its exit code and what it wrote to
   * stdout, up to `limit` characters; `overflow` when it wrote more. For
   * `capture`. Absent where nothing captures (older tests).
   */
  capture?: (command: string, args: string[], env: Record<string, string | undefined>, limit: number) => Promise<{ code: number; stdout: string; overflow: boolean }>
  /**
   * Calls one of the chat's tools, as this chat (`callChatTool`). Null when
   * the shell is not a chat's: then there is no sender to borrow from, and
   * only this folder's project is known.
   */
  tool?: (name: string, input: Record<string, unknown>) => Promise<KannaToolResult | null>
}

function toolText(result: KannaToolResult) {
  return result.content.map((block) => block.text).join("\n")
}

export async function runSecretCli(argv: string[], deps: SecretCliDeps): Promise<number> {
  const [action, ...rest] = argv
  const fail = (message: string, code = 1) => {
    deps.stderr(`${CLI_COMMAND} secret: ${message}\n`)
    return code
  }

  if (!action || action === "--help" || action === "-h" || action === "help") {
    ;(action ? deps.stdout : deps.stderr)(`${USAGE}\n`)
    return action ? 0 : 2
  }

  const project = resolveSecretsProject(await deps.service.listAll(), deps.cwd)

  if (action === "list") {
    const json = rest.includes("--json")
    const unknown = rest.find((arg) => arg !== "--json")
    if (unknown) return fail(`unexpected argument ${unknown}\n${USAGE}`, 2)
    const secrets = project ? await deps.service.list(project.projectId) : []
    // What the chat that sent this one its work adds. The tool is asked for
    // these alone; its failure only means there are none to show.
    const listed = await deps.tool?.("list_secrets", {}).catch(() => null)
    let fromSender: Array<{ key: string; from: string }> = []
    try {
      if (listed && !listed.isError) fromSender = (JSON.parse(toolText(listed)) as { fromSender?: typeof fromSender }).fromSender ?? []
    } catch {}
    fromSender = fromSender.filter((entry) => !secrets.some((secret) => secret.key === entry.key))
    if (json) {
      deps.stdout(`${JSON.stringify({ projectId: project?.projectId ?? null, secrets, ...(fromSender.length > 0 ? { fromSender } : {}) })}\n`)
    } else if (secrets.length === 0 && fromSender.length === 0) {
      deps.stderr(`No Kanna secrets are saved for ${deps.cwd}. Ask the user for them with request_secrets.\n`)
    } else {
      for (const secret of secrets) deps.stdout(`${secret.key}\tsaved ${new Date(secret.savedAt).toISOString()}\n`)
      for (const entry of fromSender) deps.stdout(`${entry.key}\tfrom ${entry.from}\n`)
    }
    return 0
  }

  if (action === "rename") {
    const [from, to, ...extra] = rest
    if (!from || !to || extra.length > 0) return fail(`rename takes the name it has and the name to give it\n${USAGE}`, 2)
    const invalid = [from, to].find((key) => !isSecretKey(key))
    if (invalid) return fail(`${JSON.stringify(invalid.slice(0, 64))} is not a secret name (A-Z, 0-9 and _, starting with a letter)`, 2)
    // In a chat's shell the chat does it: the secret may be its sender's.
    const asked = await deps.tool?.("rename_secret", { key: from, name: to })
    if (asked?.isError) return fail(toolText(asked))
    if (!asked) {
      if (!project) return fail(`no Kanna secrets are saved for ${deps.cwd}. Run this from the project's folder.`)
      try {
        await deps.service.rename({ id: project.projectId, localPath: project.localPath }, from, to)
      } catch (error) {
        return fail(error instanceof Error ? error.message : "could not rename the secret")
      }
    }
    deps.stdout(`${from} is now ${to}. Use it with: ${CLI_COMMAND} secret exec ${to} -- <command>\n`)
    return 0
  }

  if (action === "capture") {
    const separator = rest.indexOf("--")
    if (separator === -1) return fail(`capture needs -- before the command\n${USAGE}`, 2)
    const head = rest.slice(0, separator)
    const replace = head.includes("--replace")
    const names = head.filter((arg) => arg !== "--replace")
    const [command, ...args] = rest.slice(separator + 1)
    if (names.length !== 1) return fail("capture takes one name before --", 2)
    const key = names[0]!
    if (!isSecretKey(key)) return fail(`${JSON.stringify(key.slice(0, 64))} is not a secret name (A-Z, 0-9 and _, starting with a letter)`, 2)
    if (!command) return fail("no command after --", 2)
    if (!deps.capture) return fail("capture is not available here")

    // Where it goes is settled before the command runs: a command that makes
    // a credential must not run, and have its output dropped, over a name
    // that turns out to be taken.
    let target: { projectId: string; localPath: string; chatId?: string }
    const asked = await deps.tool?.("capture_secret", { key, ...(replace ? { replace: true } : {}) })
    if (asked) {
      if (asked.isError) return fail(toolText(asked))
      target = JSON.parse(toolText(asked)) as typeof target
    } else {
      // Not a chat's shell: only a project that already has secrets is known by its folder.
      if (!project) return fail(`this folder is not a Kanna project with secrets. Run capture in a Kanna chat's shell, which knows its project.`)
      if (!replace && (await deps.service.list(project.projectId)).some((secret) => secret.key === key)) {
        return fail(`${key} is already saved for this project, and nothing was run. Save under another name, or pass --replace to replace it.`)
      }
      target = project
    }

    let ran: { code: number; stdout: string; overflow: boolean }
    try {
      ran = await deps.capture(command, args, deps.env, SECRET_VALUE_MAX_LENGTH)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return fail(code === "ENOENT" ? `command not found: ${command}` : `could not run ${command}`, code === "ENOENT" ? 127 : 126)
    }
    // Nothing of what it printed is shown, whatever went wrong with it.
    if (ran.code !== 0) return fail(`${command} exited with ${ran.code}, so nothing was saved`, ran.code)
    if (ran.overflow) return fail(`${command} printed more than ${SECRET_VALUE_MAX_LENGTH / 1024} KB, so nothing was saved. Filter its output down to the value inside the command, for example with jq.`)
    const value = ran.stdout.trim()
    if (!value) return fail(`${command} printed nothing, so nothing was saved`)
    try {
      await deps.service.set({ id: target.projectId, localPath: target.localPath }, key, value, target.chatId ? { chatId: target.chatId } : {})
    } catch (error) {
      return fail(error instanceof Error ? error.message : "could not save the secret")
    }
    deps.stdout(`Saved ${key} for this project. Use it with: ${CLI_COMMAND} secret exec ${key} -- <command>\n`)
    return 0
  }

  if (action === "exec") {
    const separator = rest.indexOf("--")
    if (separator === -1) return fail(`exec needs -- before the command\n${USAGE}`, 2)
    const keys = rest.slice(0, separator)
    const [command, ...args] = rest.slice(separator + 1)
    if (keys.length === 0) return fail("name at least one secret before --", 2)
    if (!command) return fail("no command after --", 2)
    const invalid = keys.find((key) => !isSecretKey(key))
    if (invalid) return fail(`${JSON.stringify(invalid.slice(0, 64))} is not a secret name (A-Z, 0-9 and _, starting with a letter)`, 2)
    const wanted = [...new Set(keys)]
    const values: Record<string, string> = {}
    if (project) {
      // This project's own first: a name saved here is the one that is used.
      const saved = new Set((await deps.service.list(project.projectId)).map((secret) => secret.key))
      const own = wanted.filter((key) => saved.has(key))
      try {
        if (own.length > 0) Object.assign(values, await deps.service.read(project.projectId, own))
      } catch (error) {
        return fail(`${error instanceof Error ? error.message : String(error)}. Ask the user for it with request_secrets.`)
      }
    }
    let missing = wanted.filter((key) => !(key in values))
    // The transcript still says the name an attached secret had at first.
    for (const key of project ? missing : []) {
      const name = await deps.service.renamedTo(project!.projectId, key)
      if (name) return fail(`${key} was renamed to ${name}. Use that name.`)
    }
    let asked: string[] = []
    if (missing.length > 0) {
      // Then the chat that sent this one its work, and the chats above it.
      const borrowed = await deps.tool?.("borrow_secrets", { keys: missing })
      if (borrowed?.isError) return fail(toolText(borrowed))
      if (borrowed) {
        const answer = JSON.parse(toolText(borrowed)) as { values: Record<string, string>; missing: string[]; asked: string[] }
        Object.assign(values, answer.values)
        missing = answer.missing
        asked = answer.asked
      }
    }
    if (missing.length > 0 && asked.length > 0) {
      return fail(`No secret named ${missing.join(", ")} in this project, or in the secrets of ${asked.join(", ")}. Name it in your reply: the chat that sent this work can ask the user for it.`)
    }
    if (missing.length > 0 && !project) return fail(`no Kanna secrets are saved for ${deps.cwd}. Run this from the project's folder, or ask the user with request_secrets.`)
    if (missing.length > 0) return fail(`No secret named ${missing[0]} in this project. Ask the user for it with request_secrets.`)
    try {
      return await deps.run(command, args, { ...deps.env, ...values })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return fail(code === "ENOENT" ? `command not found: ${command}` : `could not run ${command}`, code === "ENOENT" ? 127 : 126)
    }
  }

  return fail(`unknown command ${action}\n${USAGE}`, 2)
}

/** Spawns with stdio inherited and hands SIGTERM and SIGHUP on; Ctrl-C reaches the child from the terminal itself. */
export function runInherited(command: string, args: string[], env: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", env })
    const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
    const handlers = (["SIGTERM", "SIGHUP", "SIGINT"] as const).map((signal) => {
      // SIGINT is caught only so this process outlives the child and reports its code.
      const handler = signal === "SIGINT" ? () => {} : forward(signal)
      process.on(signal, handler)
      return [signal, handler] as const
    })
    const cleanup = () => {
      for (const [signal, handler] of handlers) process.off(signal, handler)
    }
    child.once("error", (error) => {
      cleanup()
      reject(error)
    })
    child.once("exit", (code, signal) => {
      cleanup()
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1))
    })
  })
}

/** Spawns with stdout collected, up to `limit` characters, and the rest of stdio inherited. Past the limit the child is stopped. */
export function runCaptured(command: string, args: string[], env: Record<string, string | undefined>, limit: number): Promise<{ code: number; stdout: string; overflow: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["inherit", "pipe", "inherit"], env })
    let stdout = ""
    let overflow = false
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      if (overflow) return
      stdout += chunk
      // Room for the whitespace that is trimmed off after.
      if (stdout.trim().length > limit) {
        overflow = true
        stdout = ""
        child.kill()
      }
    })
    child.once("error", reject)
    child.once("close", (code, signal) => resolve({
      code: overflow ? 0 : code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1),
      stdout,
      overflow,
    }))
  })
}

export async function runSecretCommand(argv: string[]): Promise<number> {
  return runSecretCli(argv, {
    cwd: process.cwd(),
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    service: new SecretsService({ dataDir: getDataDir(os.homedir()) }),
    run: runInherited,
    capture: runCaptured,
    tool: (name, input) => callChatTool(process.env, name, input),
  })
}
