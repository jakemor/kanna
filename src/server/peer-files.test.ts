import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PEER_FILE_MAX_BYTES, readPeerFile, resolveProjectFile } from "./peer-files"

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function project() {
  const root = await mkdtemp(path.join(tmpdir(), "kanna-peer-files-"))
  dirs.push(root)
  const app = path.join(root, "app")
  await mkdir(path.join(app, "src"), { recursive: true })
  await writeFile(path.join(app, "src", "a.ts"), "export const a = 1\n")
  await writeFile(path.join(root, "secret.txt"), "outside")
  return { root, app, store: { getProject: (id: string) => id === "p1" ? { localPath: app } : undefined } as never }
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    return (error as { status?: number }).status
  }
  throw new Error("expected a refusal")
}

describe("peer file reads", () => {
  test("a file in the project is read with its type", async () => {
    const { store } = await project()
    const file = await readPeerFile(store, "p1", "src/a.ts")
    expect(Buffer.from(file.base64, "base64").toString()).toBe("export const a = 1\n")
    expect(file.size).toBe(19)
    expect(file.contentType).toContain("text/")
  })

  test("nothing outside the project: dot-dots, absolute paths, and links out are refused", async () => {
    const { app, store } = await project()
    await symlink(path.join(app, "..", "secret.txt"), path.join(app, "link.txt"))
    for (const raw of ["../secret.txt", "src/../../secret.txt", "/etc/passwd", "..\\secret.txt", ".", "link.txt"]) {
      expect(await refusal(readPeerFile(store, "p1", raw))).toBe(400)
    }
    expect(await refusal(readPeerFile(store, "p1", "missing.ts"))).toBe(404)
    expect(await refusal(readPeerFile(store, "p1", "src"))).toBe(404)
    expect(await refusal(readPeerFile(store, "nope", "src/a.ts"))).toBe(404)
  })

  test("a file over the viewer's limit is refused", async () => {
    const { app, store } = await project()
    await writeFile(path.join(app, "big.txt"), "x".repeat(PEER_FILE_MAX_BYTES + 1))
    expect(await refusal(readPeerFile(store, "p1", "big.txt"))).toBe(413)
  })

  test("the guard is the HTTP route's: a project reached through a link still matches", async () => {
    const { root, app } = await project()
    const linked = path.join(root, "linked")
    await symlink(app, linked)
    expect((await resolveProjectFile(linked, "src/a.ts")).relativePath).toBe("src/a.ts")
  })
})
