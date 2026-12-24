import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { TranscriptEntry } from "../shared/types"
import { EventStore } from "./event-store"
import { copyReplyFiles, localPathsInMarkdown } from "./reply-files"
import { getTranscriptMediaDir } from "./transcript-media"

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))) })

async function workspace(files: Record<string, string | Buffer>) {
  const root = await mkdtemp(join(tmpdir(), "kanna-reply-files-"))
  dirs.push(root)
  const projectRoot = join(root, "project")
  const dataDir = join(root, "data")
  await mkdir(projectRoot, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), content)
  }
  return { root, projectRoot, dataDir, chatId: "c1" }
}

test("localPathsInMarkdown finds images and links to local files, and nothing in code", () => {
  expect(localPathsInMarkdown([
    "![Preview](./.kanna/out/a%20b.png) and [the same](<./.kanna/out/a b.png>)",
    "[Clip](file:///tmp/clip.mp4) [Archive](sandbox:/tmp/x.zip) [Source](src/app.ts#L10) [ref][1]",
    "`![no](no.png)` [web](https://example.com/x.png) [chat](/chat/abc) [mail](mailto:a@b.c) [up](#top) ![media](/api/chats/a/media/b.png)",
    "```\n![no](no.png)\n```",
    "[1]: out/ref.pdf",
  ].join("\n\n"))).toEqual(["./.kanna/out/a b.png", "/tmp/clip.mp4", "/tmp/x.zip", "src/app.ts", "out/ref.pdf"])
  expect(localPathsInMarkdown("No links here.")).toEqual([])
})

describe("copyReplyFiles", () => {
  test("copies what a reply shows, by relative or absolute path, as it was then", async () => {
    const context = await workspace({ "project/.kanna/out/preview.png": PNG, "project/report.csv": "a,b", "shots/screen.png": PNG })
    const absolute = join(context.root, "shots/screen.png")
    const files = await copyReplyFiles(`![Preview](./.kanna/out/preview.png) [Report](report.csv) [Again](report.csv) ![Screen](${absolute})`, context)
    expect(files.map(({ path, name, kind, mimeType }) => ({ path, name, kind, mimeType: mimeType.split(";")[0] }))).toEqual([
      { path: "./.kanna/out/preview.png", name: "preview.png", kind: "image", mimeType: "image/png" },
      { path: "report.csv", name: "report.csv", kind: "file", mimeType: "text/csv" },
      { path: absolute, name: "screen.png", kind: "image", mimeType: "image/png" },
    ])
    await writeFile(join(context.projectRoot, "report.csv"), "changed")
    const stored = join(getTranscriptMediaDir(context.dataDir, "c1"), decodeURIComponent(files[1]!.url.split("/").pop()!))
    expect(await Bun.file(stored).text()).toBe("a,b")
  })

  test("takes nothing it should not", async () => {
    const context = await workspace({
      "project/.env": "KEY=1",
      "project/.env.png": PNG,
      "project/app.ts": "code",
      "project/server.pem": "key",
      "project/aws-credentials.csv": "id,secret",
      "project/accessKeys.csv": "id,secret",
      "project/.git/shot.png": PNG,
      "project/.ssh/keys.zip": "PK",
      "project/not-a-picture.png": "KEY=1",
      "project/folder.png/x.txt": "x",
      "outside/report.pdf": "%PDF-1.4",
      "data/media/c2/other-chat.png": PNG,
    })
    await symlink(join(context.projectRoot, ".env"), join(context.projectRoot, "env.csv"))
    await symlink(join(context.root, "outside"), join(context.projectRoot, "linked-dir"))
    Bun.spawnSync(["mkfifo", join(context.projectRoot, "pipe.png")])
    const refused = [
      "pipe.png",
      ".env", ".env.png", "app.ts", "server.pem", "aws-credentials.csv", "accessKeys.csv", ".git/shot.png", ".ssh/keys.zip",
      "not-a-picture.png", "folder.png", "missing.png", "env.csv", "linked-dir/report.pdf",
      "../outside/report.pdf", join(context.root, "outside/report.pdf"), "../data/media/c2/other-chat.png", "/etc/passwd",
    ]
    expect(await copyReplyFiles(refused.map((path) => `![x](${path})`).join("\n"), context)).toEqual([])
    expect(await readdir(getTranscriptMediaDir(context.dataDir, "c1")).catch(() => [])).toEqual([])
  })

  test("a picture is taken from the project and the folders pictures go to, and nowhere else", async () => {
    // Named here, because the real ones include the temp folder this test, and sometimes the repo, is in.
    const context = await workspace({ "outside/shot.png": PNG, "shots/shot.png": PNG })
    const outside = join(context.root, "outside/shot.png")
    const allowed = join(context.root, "shots/shot.png")
    await symlink(outside, join(context.projectRoot, "linked.png"))
    const text = `![a](${outside}) ![b](../outside/shot.png) ![c](linked.png) ![d](${allowed})`
    const files = await copyReplyFiles(text, { ...context, mediaRoots: [join(context.root, "shots")] })
    expect(files.map((file) => file.path)).toEqual([allowed])
  })

  test("the same file has one address, in one reply or two, and an edited one has another", async () => {
    const context = await workspace({ "project/data/forecast.csv": "a,b", "project/data/other.csv": "c,d" })
    const urls = async (text: string) => (await copyReplyFiles(text, context)).map((file) => file.url)
    const [first, respelled, other] = await urls("[A](./data/forecast.csv) [B](data/forecast.csv) [C](data/other.csv)")
    expect(respelled).toBe(first!)
    expect(other).not.toBe(first!)
    expect(await urls("Still in [forecast.csv](./data/forecast.csv).")).toEqual([first!])
    expect(await readdir(getTranscriptMediaDir(context.dataDir, "c1"))).toHaveLength(2)

    await writeFile(join(context.projectRoot, "data/forecast.csv"), "a,b,c")
    const [edited] = await urls("[A](./data/forecast.csv)")
    expect(edited).not.toBe(first!)
    expect(await Bun.file(join(getTranscriptMediaDir(context.dataDir, "c1"), first!.split("/").pop()!)).text()).toBe("a,b")
  })
})

describe("in the store", () => {
  const reply = (extra: Partial<TranscriptEntry> = {}) => ({ _id: "r1", createdAt: 1, kind: "assistant_text", text: "![Preview](out.png)", ...extra }) as TranscriptEntry
  async function storeWith() {
    const context = await workspace({ "project/out.png": PNG })
    const store = new EventStore(context.dataDir)
    await store.initialize()
    return { ...context, store, project: await store.openProject(context.projectRoot) }
  }

  test("a reply is stored with its copies, and a fork gets its own", async () => {
    const { store, project, projectRoot } = await storeWith()
    const chat = await store.createChat(project.id)
    await store.setChatProvider(chat.id, "codex")
    await store.setSessionToken(chat.id, "thread-1")
    await store.appendMessage(chat.id, reply())
    await rm(join(projectRoot, "out.png"))
    const [entry] = store.getMessages(chat.id)
    const [file] = entry?.kind === "assistant_text" ? entry.files ?? [] : []
    expect(file).toMatchObject({ path: "out.png", kind: "image" })
    expect(await Bun.file(store.resolveTranscriptMediaPath(file!.url)!).exists()).toBe(true)

    const fork = await store.forkChat(chat.id)
    const [copied] = store.getMessages(fork.id)
    const url = copied?.kind === "assistant_text" ? copied.files?.[0]?.url : undefined
    expect(url).toStartWith(`/api/chats/${fork.id}/media/`)
    expect(await Bun.file(store.resolveTranscriptMediaPath(url!)!).exists()).toBe(true)
  })

  test("a subagent's text, a hidden one, and a chat on another machine are left alone", async () => {
    const { store, project } = await storeWith()
    const chat = await store.createChat(project.id)
    await store.appendMessage(chat.id, reply({ parentToolUseId: "t1" } as Partial<TranscriptEntry>))
    await store.appendMessage(chat.id, reply({ hidden: true }))
    const remote = await store.createChat(project.id, undefined, { remote: { machine: "studio", projectId: "p", delegator: false } })
    await store.appendMessage(remote.id, reply())
    for (const entry of [...store.getMessages(chat.id), ...store.getMessages(remote.id)]) expect(entry).not.toHaveProperty("files")
  })
})
