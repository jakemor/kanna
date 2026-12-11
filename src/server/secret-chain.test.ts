import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fakeControlPlane, startMachine, until, type TestMachine } from "./__fixtures__/peer-machines"

/**
 * Secrets across the chat tree on one machine: a chat reading through to the
 * secrets of the chat that sent it work, an agent saving one it made, and a
 * chat importing one from a chat it handed work to. The real store,
 * coordinator, orchestrator and `kanna secret` run; only the provider is a
 * stand-in. The same rule over two machines is in `peer-delegation.test.ts`.
 */

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** One machine with three projects beside its first, so chats can sit in different ones. */
async function setup() {
  const machine = await startMachine(fakeControlPlane(), "main-mac")
  cleanups.push(machine.cleanup)
  const projects = [machine.project]
  for (const name of ["second", "third", "elsewhere"]) {
    const dir = await mkdtemp(path.join(tmpdir(), `kanna-secret-chain-${name}-`))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    projects.push(await machine.store.openProject(dir))
  }
  const [first, second, third, elsewhere] = projects as [TestMachine["project"], TestMachine["project"], TestMachine["project"], TestMachine["project"]]
  return { machine, first, second, third, elsewhere }
}

type Project = TestMachine["project"]

function save(machine: TestMachine, project: Project, key: string, value: string) {
  return machine.secrets.set({ id: project.id, localPath: project.localPath }, key, value)
}

/** A chat another chat's agent started, in `project`, with its turn open. */
async function subchat(machine: TestMachine, parent: string, project: Project, title = "Sub-chat") {
  const chat = await machine.orchestrator.createChat(parent, { message: "do a part of it", title, delegator: false, projectId: project.id })
  await until(() => machine.codex.hasOpenTurn(chat.chatId), "the sub-chat's turn")
  await until(() => machine.codex.tools.has(chat.chatId), "the sub-chat's tools")
  return chat.chatId
}

async function tool(machine: TestMachine, chatId: string, name: string, input: Record<string, unknown> = {}) {
  await until(() => machine.codex.tools.has(chatId), "the chat's tools")
  const result = await machine.codex.tools.get(chatId)!.execute(name, input)
  const text = result.content[0]!.text
  return { isError: Boolean(result.isError), text, value: result.isError ? null : JSON.parse(text) as Record<string, unknown> }
}

/** Every transcript on the machine, as text. */
function transcripts(machine: TestMachine) {
  return JSON.stringify([...machine.store.state.chatsById.keys()].map((chatId) => machine.entries(chatId)))
}

function toolRows(machine: TestMachine, chatId: string, name: string) {
  const rows = machine.entries(chatId)
  const calls = rows.filter((entry) => entry.kind === "tool_call" && entry.tool.toolName === name)
  const ids = new Set(calls.map((entry) => entry.kind === "tool_call" ? entry.tool.toolId : ""))
  return rows.filter((entry) => calls.includes(entry) || (entry.kind === "tool_result" && ids.has(entry.toolId)))
}

const STRIPE = "sk_live_4f9a2c7e9b1d"

describe("a chat uses the secrets of the chat that sent it work", () => {
  test("a sub-chat in another project runs a command with its parent's secret, and nothing is copied or written down", async () => {
    const { machine, first, second } = await setup()
    await save(machine, first, "STRIPE_KEY", STRIPE)
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)

    const ran = await machine.secretCli(child, ["exec", "STRIPE_KEY", "--", "true"], second.localPath)
    expect(ran.code).toBe(0)
    expect(ran.env).toEqual({ STRIPE_KEY: STRIPE })
    expect(ran.stdout + ran.stderr).not.toContain(STRIPE)

    // Still saved in one place: the parent's project.
    expect((await machine.secrets.listAll()).map((project) => project.projectId)).toEqual([first.id])
    // The sub-chat's transcript says what it borrowed and from whom, by name.
    expect(toolRows(machine, child, "borrow_secrets")).toMatchObject([
      { kind: "tool_call", tool: { toolName: "borrow_secrets", rawInput: { keys: ["STRIPE_KEY"] } } },
      { kind: "tool_result", content: { borrowed: { STRIPE_KEY: 'chat "do the thing"' } } },
    ])
    expect(transcripts(machine)).not.toContain(STRIPE)
  })

  test("its own project's secret of the same name is the one it uses, with no asking", async () => {
    const { machine, first, second } = await setup()
    await save(machine, first, "STRIPE_KEY", STRIPE)
    await save(machine, second, "STRIPE_KEY", "sk_test_own")
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)
    const ran = await machine.secretCli(child, ["exec", "STRIPE_KEY", "--", "true"], second.localPath)
    expect(ran.env).toEqual({ STRIPE_KEY: "sk_test_own" })
    expect(toolRows(machine, child, "borrow_secrets")).toEqual([])
  })

  test("some from its own project and some from the sender's, in one command", async () => {
    const { machine, first, second } = await setup()
    await save(machine, first, "STRIPE_KEY", STRIPE)
    await save(machine, second, "DB_URL", "postgres://own")
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)
    const ran = await machine.secretCli(child, ["exec", "DB_URL", "STRIPE_KEY", "--", "true"], second.localPath)
    expect(ran.env).toEqual({ DB_URL: "postgres://own", STRIPE_KEY: STRIPE })
    // Only the one it lacked was asked for.
    expect(toolRows(machine, child, "borrow_secrets")[0]).toMatchObject({ tool: { rawInput: { keys: ["STRIPE_KEY"] } } })
  })

  test("list_secrets, the tool and the command, names the sender's secrets as the sender's", async () => {
    const { machine, first, second } = await setup()
    await save(machine, first, "STRIPE_KEY", STRIPE)
    await save(machine, first, "SHARED", "from-parent")
    await save(machine, second, "SHARED", "own")
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)

    const listed = (await tool(machine, child, "list_secrets")).value!
    expect((listed.secrets as Array<{ key: string }>).map((secret) => secret.key)).toEqual(["SHARED"])
    // Not SHARED twice: its own is the one it would get.
    expect(listed.fromSender).toEqual([{ key: "STRIPE_KEY", from: 'chat "do the thing"' }])
    expect(String(listed.use)).toContain("secret exec SHARED STRIPE_KEY")

    const cli = await machine.secretCli(child, ["list"], second.localPath)
    expect(cli.stdout).toMatch(/^SHARED\tsaved \d{4}-/)
    expect(cli.stdout).toContain('STRIPE_KEY\tfrom chat "do the thing"\n')
    const json = JSON.parse((await machine.secretCli(child, ["list", "--json"], second.localPath)).stdout) as Record<string, unknown>
    expect(json.fromSender).toEqual([{ key: "STRIPE_KEY", from: 'chat "do the thing"' }])
    expect(JSON.stringify([listed, cli, json])).not.toContain(STRIPE)

    // A chat the user drives has no sender, and its list says nothing of one.
    expect((await tool(machine, root, "list_secrets")).value).not.toHaveProperty("fromSender")
  })

  test("the chain goes up: a chat two levels down uses the top chat's secret, though the chat between has ended its turn", async () => {
    const { machine, first, second, third } = await setup()
    await save(machine, first, "STRIPE_KEY", STRIPE)
    await save(machine, second, "MIDDLE_KEY", "from-the-middle")
    const root = await machine.userChat()
    const middle = await subchat(machine, root, second, "Middle")
    const bottom = await subchat(machine, middle, third, "Bottom")
    // The middle chat handed its work on and waits to hear back.
    machine.codex.finish(middle, "Handed off.")
    await until(() => !machine.agent.activeTurns.has(middle), "the middle chat's turn ending")

    const ran = await machine.secretCli(bottom, ["exec", "MIDDLE_KEY", "STRIPE_KEY", "--", "true"], third.localPath)
    expect(ran.code).toBe(0)
    expect(ran.env).toEqual({ MIDDLE_KEY: "from-the-middle", STRIPE_KEY: STRIPE })
    expect(toolRows(machine, bottom, "borrow_secrets")[1]).toMatchObject({
      content: { borrowed: { MIDDLE_KEY: 'chat "Middle"', STRIPE_KEY: 'chat "do the thing"' } },
    })
    // Nearest first, each name once.
    expect((await tool(machine, bottom, "list_secrets")).value!.fromSender).toEqual([
      { key: "MIDDLE_KEY", from: 'chat "Middle"' },
      { key: "STRIPE_KEY", from: 'chat "do the thing"' },
    ])
  })

  test("only the sender's project: a secret elsewhere on the machine is out of reach", async () => {
    const { machine, first, second, elsewhere } = await setup()
    await save(machine, first, "STRIPE_KEY", STRIPE)
    await save(machine, elsewhere, "OTHER_PROJECT_KEY", "not-yours")
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)

    const ran = await machine.secretCli(child, ["exec", "OTHER_PROJECT_KEY", "--", "true"], second.localPath)
    expect(ran.code).toBe(1)
    expect(ran.env).toBeNull()
    expect(ran.stderr).toBe('kanna secret: No secret named OTHER_PROJECT_KEY in this project, or in the secrets of chat "do the thing". Name it in your reply: the chat that sent this work can ask the user for it.\n')
    expect((await tool(machine, child, "list_secrets")).value!.fromSender).toEqual([{ key: "STRIPE_KEY", from: 'chat "do the thing"' }])
    // One missing name fails the command: it runs with all of them or not at all.
    expect((await machine.secretCli(child, ["exec", "STRIPE_KEY", "OTHER_PROJECT_KEY", "--", "true"], second.localPath)).env).toBeNull()
  })

  test("a chat the user drives has nobody to borrow from", async () => {
    const { machine, first, elsewhere } = await setup()
    await save(machine, first, "OWN", "mine")
    await save(machine, elsewhere, "STRIPE_KEY", STRIPE)
    const root = await machine.userChat()
    const ran = await machine.secretCli(root, ["exec", "STRIPE_KEY", "--", "true"])
    expect(ran.code).toBe(1)
    expect(ran.stderr).toBe("kanna secret: No secret named STRIPE_KEY in this project. Ask the user for it with request_secrets.\n")
    expect((await machine.secretCli(root, ["exec", "OWN", "--", "true"])).env).toEqual({ OWN: "mine" })
  })

  test("only while its turn runs: once the turn is over, the same command gets nothing", async () => {
    const { machine, first, second } = await setup()
    await save(machine, first, "STRIPE_KEY", STRIPE)
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)
    expect((await machine.secretCli(child, ["exec", "STRIPE_KEY", "--", "true"], second.localPath)).code).toBe(0)

    machine.codex.finish(child, "Done.")
    await until(() => !machine.agent.activeTurns.has(child), "the sub-chat's turn ending")
    const late = await machine.secretCli(child, ["exec", "STRIPE_KEY", "--", "true"], second.localPath)
    expect(late.code).toBe(1)
    expect(late.env).toBeNull()
    expect(late.stderr).toContain("Chat turn ended")
    await expect(machine.agent.secretChain.borrow(child, ["STRIPE_KEY"])).rejects.toThrow("only while its turn is running")
  })

  test("a turn the user starts in the same chat is the user's: it borrows nothing", async () => {
    const { machine, first, second } = await setup()
    await save(machine, first, "STRIPE_KEY", STRIPE)
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)
    machine.codex.finish(child, "Done.")
    await until(() => !machine.agent.activeTurns.has(child), "the sub-chat's turn ending")

    await machine.agent.send({ type: "chat.send", chatId: child, provider: "codex", content: "one more thing" })
    await until(() => machine.codex.turnsFor(child).length === 2, "the user's turn")
    const ran = await machine.secretCli(child, ["exec", "STRIPE_KEY", "--", "true"], second.localPath)
    expect(ran.code).toBe(1)
    expect(ran.env).toBeNull()
    // Its own project has none, and nobody else's is offered.
    expect(ran.stderr).toContain("no Kanna secrets are saved for")
    expect((await tool(machine, child, "list_secrets")).value).not.toHaveProperty("fromSender")
  })

  test("a report from its own sub-chat does not make it forget whom it works for", async () => {
    const { machine, first, second, third } = await setup()
    await save(machine, first, "STRIPE_KEY", STRIPE)
    const root = await machine.userChat()
    const child = await subchat(machine, root, second, "Child")
    const helper = await subchat(machine, child, third, "Helper")
    machine.codex.finish(helper, "Helped.")
    machine.codex.finish(child, "Waiting on the helper.")
    // The report starts the child's next turn, which no chat's agent sent.
    await until(() => machine.codex.turnsFor(child).length === 2, "the report's turn")
    expect(machine.prompts(child).at(-1)).toMatchObject({ source: { kind: "report" } })

    const ran = await machine.secretCli(child, ["exec", "STRIPE_KEY", "--", "true"], second.localPath)
    expect(ran.env).toEqual({ STRIPE_KEY: STRIPE })
  })
})

describe("kanna secret capture", () => {
  const TOKEN = "tok_live_8c1e5f20a7"

  test("in a chat the user drives: saved with no form and no prompt, never shown, then usable and listed", async () => {
    const { machine, first } = await setup()
    const root = await machine.userChat()
    const ran = await machine.secretCli(root, ["capture", "DEPLOY_TOKEN", "--", "printf", `${TOKEN}\n`])
    expect(ran.code).toBe(0)
    expect(ran.stdout).toBe("Saved DEPLOY_TOKEN for this project. Use it with: kanna secret exec DEPLOY_TOKEN -- <command>\n")
    expect(ran.stderr).toBe("")
    // Nobody was asked anything.
    expect(machine.agent.activeTurns.get(root)?.pendingTool ?? null).toBeNull()
    expect(machine.agent.getChatStatuses().get(root)).not.toBe("waiting_for_user")

    // Trimmed, saved for the chat's project, and marked as that chat's.
    expect(await machine.secrets.read(first.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: TOKEN })
    expect(await machine.secrets.list(first.id)).toMatchObject([{ key: "DEPLOY_TOKEN", chatId: root }])
    expect((await machine.secretCli(root, ["exec", "DEPLOY_TOKEN", "--", "true"])).env).toEqual({ DEPLOY_TOKEN: TOKEN })
    const listed = (await tool(machine, root, "list_secrets")).value!
    expect((listed.secrets as Array<{ key: string }>).map((secret) => secret.key)).toEqual(["DEPLOY_TOKEN"])

    // The transcript has the name, as a row of its own, and never the value.
    expect(toolRows(machine, root, "capture_secret")).toMatchObject([
      { kind: "tool_call", tool: { toolName: "capture_secret", rawInput: { key: "DEPLOY_TOKEN" } } },
      { kind: "tool_result", content: { key: "DEPLOY_TOKEN" } },
    ])
    expect(transcripts(machine)).not.toContain(TOKEN)
    expect(JSON.stringify(listed)).not.toContain(TOKEN)
  })

  test("a command that prints more than the value is filtered inside the command, in a pipeline", async () => {
    const { machine, first } = await setup()
    const root = await machine.userChat()
    const create = `printf '{"id":7,"token":"${TOKEN}","expires":"never"}\\n' | sed 's/.*"token":"\\([^"]*\\)".*/\\1/'`
    const ran = await machine.secretCli(root, ["capture", "DEPLOY_TOKEN", "--", "sh", "-c", create])
    expect(ran.code).toBe(0)
    expect(ran.stdout + ran.stderr).not.toContain(TOKEN)
    expect(await machine.secrets.read(first.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: TOKEN })
  })

  test("in a chat working for another chat it saves for that chat's own project, where its sender can import it", async () => {
    const { machine, first, second } = await setup()
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)
    expect((await machine.secretCli(child, ["capture", "DEPLOY_TOKEN", "--", "printf", TOKEN], second.localPath)).code).toBe(0)
    expect(await machine.secrets.read(second.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: TOKEN })
    expect(await machine.secrets.list(first.id)).toEqual([])
  })

  test("a name already saved is refused before the command runs; --replace replaces it", async () => {
    const { machine, first } = await setup()
    await save(machine, first, "DEPLOY_TOKEN", "the-old-one")
    const root = await machine.userChat()
    const marker = path.join(first.localPath, "ran")
    const create = ["sh", "-c", `touch ${marker}; printf ${TOKEN}`]

    const refused = await machine.secretCli(root, ["capture", "DEPLOY_TOKEN", "--", ...create])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("DEPLOY_TOKEN is already saved for this project, and nothing was run.")
    expect(refused.stderr).toContain("--replace")
    // A command that makes a credential must not run and have it dropped.
    expect(existsSync(marker)).toBe(false)
    expect(await machine.secrets.read(first.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: "the-old-one" })

    const replaced = await machine.secretCli(root, ["capture", "DEPLOY_TOKEN", "--replace", "--", ...create])
    expect(replaced.code).toBe(0)
    expect(existsSync(marker)).toBe(true)
    expect(await machine.secrets.read(first.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: TOKEN })
    expect(toolRows(machine, root, "capture_secret").at(-1)).toMatchObject({ content: { key: "DEPLOY_TOKEN", replaces: true } })
  })

  test("a command that fails, prints nothing or prints too much saves nothing, and none of its output is shown", async () => {
    const { machine, first } = await setup()
    const root = await machine.userChat()
    const failed = await machine.secretCli(root, ["capture", "A_TOKEN", "--", "sh", "-c", `printf ${TOKEN}; exit 3`])
    expect(failed.code).toBe(3)
    expect(failed.stderr).toBe("kanna secret: sh exited with 3, so nothing was saved\n")

    const empty = await machine.secretCli(root, ["capture", "B_TOKEN", "--", "printf", "  \n"])
    expect(empty.code).toBe(1)
    expect(empty.stderr).toContain("printed nothing")

    const huge = await machine.secretCli(root, ["capture", "C_TOKEN", "--", "sh", "-c", `printf ${TOKEN}; head -c 200000 /dev/zero | tr '\\0' x`])
    expect(huge.code).toBe(1)
    expect(huge.stderr).toContain("printed more than 64 KB")
    expect(huge.stderr).toContain("jq")

    const missing = await machine.secretCli(root, ["capture", "D_TOKEN", "--", "no-such-command-anywhere"])
    expect(missing.code).toBe(127)

    expect(await machine.secrets.list(first.id)).toEqual([])
    expect([failed, empty, huge, missing].map((ran) => ran.stdout + ran.stderr).join("")).not.toContain(TOKEN)
  })

  test("outside a chat's shell it knows a project only by a folder that already has secrets", async () => {
    const { machine, first, second } = await setup()
    await save(machine, first, "EXISTING", "x")
    const saved = await machine.secretCli(null, ["capture", "DEPLOY_TOKEN", "--", "printf", TOKEN])
    expect(saved.code).toBe(0)
    expect(await machine.secrets.read(first.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: TOKEN })
    expect((await machine.secretCli(null, ["capture", "EXISTING", "--", "printf", TOKEN])).stderr).toContain("already saved")

    const unknown = await machine.secretCli(null, ["capture", "DEPLOY_TOKEN", "--", "printf", TOKEN], second.localPath)
    expect(unknown.code).toBe(1)
    expect(unknown.stderr).toContain("Run capture in a Kanna chat's shell")
  })

  test("usage errors run nothing", async () => {
    const { machine } = await setup()
    const root = await machine.userChat()
    for (const argv of [
      ["capture", "DEPLOY_TOKEN", "printf", "x"],
      ["capture", "--", "printf", "x"],
      ["capture", "A", "B", "--", "printf", "x"],
      ["capture", "lowercase", "--", "printf", "x"],
      ["capture", "DEPLOY_TOKEN", "--"],
    ]) {
      const ran = await machine.secretCli(root, argv)
      expect(ran.code).toBe(2)
      expect(ran.stdout).toBe("")
    }
    const help = await machine.secretCli(root, ["--help"])
    expect(help.stdout).toContain("kanna secret capture NAME [--replace] -- <command> [args...]")
    expect(help.stdout).toContain("jq -r .token")
  })
})

describe("import_secret", () => {
  const TOKEN = "tok_live_8c1e5f20a7"

  test("a chat copies a secret its sub-chat saved into its own project, under a name it chooses, without seeing it", async () => {
    const { machine, first, second } = await setup()
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)
    await machine.secretCli(child, ["capture", "DEPLOY_TOKEN", "--", "printf", TOKEN], second.localPath)
    // No turn is needed in the sub-chat for this.
    machine.codex.finish(child, "Saved DEPLOY_TOKEN.")
    await until(() => !machine.agent.activeTurns.has(child), "the sub-chat's turn ending")

    const imported = await tool(machine, root, "import_secret", { chatId: child, key: "DEPLOY_TOKEN", as: "STAGING_DEPLOY_TOKEN" })
    expect(imported.isError).toBe(false)
    expect(imported.value).toMatchObject({ imported: "STAGING_DEPLOY_TOKEN", key: "DEPLOY_TOKEN", fromChatId: child })
    expect(String(imported.value!.use)).toContain("secret exec STAGING_DEPLOY_TOKEN")
    expect(imported.text).not.toContain(TOKEN)

    expect(await machine.secrets.read(first.id, ["STAGING_DEPLOY_TOKEN"])).toEqual({ STAGING_DEPLOY_TOKEN: TOKEN })
    expect(await machine.secrets.list(first.id)).toMatchObject([{ key: "STAGING_DEPLOY_TOKEN", chatId: root }])
    // A copy: the sub-chat's project keeps its own.
    expect(await machine.secrets.read(second.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: TOKEN })
    expect(toolRows(machine, root, "import_secret")).toMatchObject([
      { kind: "tool_call", tool: { rawInput: { chatId: child, key: "DEPLOY_TOKEN", as: "STAGING_DEPLOY_TOKEN" } } },
      { kind: "tool_result", content: { imported: "STAGING_DEPLOY_TOKEN", key: "DEPLOY_TOKEN" } },
    ])
    expect(transcripts(machine)).not.toContain(TOKEN)
  })

  test("the name defaults to the secret's own", async () => {
    const { machine, first, second } = await setup()
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)
    await save(machine, second, "DEPLOY_TOKEN", TOKEN)
    expect((await tool(machine, root, "import_secret", { chatId: child, key: "DEPLOY_TOKEN" })).value).toMatchObject({ imported: "DEPLOY_TOKEN" })
    expect(await machine.secrets.read(first.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: TOKEN })
  })

  test("it never replaces a secret this project has: the agent picks another name", async () => {
    const { machine, first, second } = await setup()
    await save(machine, first, "DEPLOY_TOKEN", "the-one-main-relies-on")
    await save(machine, second, "DEPLOY_TOKEN", "what-the-sub-chat-saved")
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)

    const refused = await tool(machine, root, "import_secret", { chatId: child, key: "DEPLOY_TOKEN" })
    expect(refused.isError).toBe(true)
    expect(refused.text).toBe("DEPLOY_TOKEN is already saved for this project, and import_secret replaces nothing. Pass as with another name.")
    expect(await machine.secrets.read(first.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: "the-one-main-relies-on" })

    expect((await tool(machine, root, "import_secret", { chatId: child, key: "DEPLOY_TOKEN", as: "CHILD_DEPLOY_TOKEN" })).isError).toBe(false)
    expect(await machine.secrets.read(first.id, ["DEPLOY_TOKEN", "CHILD_DEPLOY_TOKEN"])).toEqual({
      DEPLOY_TOKEN: "the-one-main-relies-on",
      CHILD_DEPLOY_TOKEN: "what-the-sub-chat-saved",
    })
  })

  test("only from a chat under the caller: not a stranger's, not its own parent's, not its own", async () => {
    const { machine, first, second, elsewhere } = await setup()
    await save(machine, first, "ROOT_KEY", "roots")
    await save(machine, elsewhere, "STRANGER_KEY", "strangers")
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)
    const strangerChat = await machine.store.createChat(elsewhere.id)

    const stranger = await tool(machine, root, "import_secret", { chatId: strangerChat.id, key: "STRANGER_KEY" })
    expect(stranger.isError).toBe(true)
    expect(stranger.text).toBe(`Chat ${strangerChat.id} is not under this chat. A secret can be imported only from a chat this one handed work to, or one below it.`)
    expect((await tool(machine, child, "import_secret", { chatId: root, key: "ROOT_KEY" })).text).toContain("is not under this chat")
    expect((await tool(machine, root, "import_secret", { chatId: root, key: "ROOT_KEY", as: "COPY" })).text).toContain("is not under this chat")
    expect((await tool(machine, root, "import_secret", { chatId: "no-such-chat", key: "X" })).text).toContain("not found")
    expect(await machine.secrets.list(second.id)).toEqual([])
    expect((await machine.secrets.list(first.id)).map((secret) => secret.key)).toEqual(["ROOT_KEY"])
  })

  test("a secret that chat's project does not have is said so, and names that are not names are refused", async () => {
    const { machine, first, second } = await setup()
    const root = await machine.userChat()
    const child = await subchat(machine, root, second)
    const missing = await tool(machine, root, "import_secret", { chatId: child, key: "NOT_SAVED" })
    expect(missing.text).toBe(`No secret named NOT_SAVED is saved for chat ${child}'s project. list_secrets in that chat names what is.`)
    expect((await tool(machine, root, "import_secret", { chatId: child, key: "lowercase" })).isError).toBe(true)
    expect((await tool(machine, root, "import_secret", { chatId: child, key: "OK", as: "not ok" })).isError).toBe(true)
    expect(await machine.secrets.list(first.id)).toEqual([])
  })

  test("a chat working for another chat imports from its own sub-chat, two levels down too", async () => {
    const { machine, first, second, third } = await setup()
    const root = await machine.userChat()
    const middle = await subchat(machine, root, second, "Middle")
    const bottom = await subchat(machine, middle, third, "Bottom")
    await save(machine, third, "DEPLOY_TOKEN", TOKEN)

    expect((await tool(machine, middle, "import_secret", { chatId: bottom, key: "DEPLOY_TOKEN" })).isError).toBe(false)
    expect(await machine.secrets.read(second.id, ["DEPLOY_TOKEN"])).toEqual({ DEPLOY_TOKEN: TOKEN })
    expect((await tool(machine, root, "import_secret", { chatId: bottom, key: "DEPLOY_TOKEN", as: "FROM_BOTTOM" })).isError).toBe(false)
    expect(await machine.secrets.read(first.id, ["FROM_BOTTOM"])).toEqual({ FROM_BOTTOM: TOKEN })
  })
})
