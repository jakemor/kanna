import { describe, expect, test } from "bun:test"
import { opensInViewer, projectRelativePath, remoteFileViewerItem } from "./localLinks"

describe("opensInViewer", () => {
  test("takes editor links, and tables that would open in the default app", () => {
    expect(opensInViewer("/Users/me/app/src/a.ts", "open_editor")).toBe(true)
    expect(opensInViewer("/Users/me/app/data/numbers.csv", "open_default")).toBe(true)
    expect(opensInViewer("/Users/me/app/data/people.TSV", "open_default")).toBe(true)
  })

  test("leaves other default-app files and other actions alone", () => {
    expect(opensInViewer("/Users/me/app/shot.png", "open_default")).toBe(false)
    expect(opensInViewer("/Users/me/app/data/numbers.csv", "open_finder")).toBe(false)
  })
})

describe("projectRelativePath", () => {
  test("names a file inside the project by its path there", () => {
    expect(projectRelativePath("/Users/me/app", "/Users/me/app/src/a.ts")).toBe("src/a.ts")
    expect(projectRelativePath("/Users/me/app/", "/Users/me/app/README.md")).toBe("README.md")
  })

  test("leaves out anything the project's file route wouldn't serve", () => {
    expect(projectRelativePath("/Users/me/app", "/Users/me/app-two/a.ts")).toBeNull()
    expect(projectRelativePath("/Users/me/app", "/Users/me/app")).toBeNull()
    expect(projectRelativePath("/Users/me/app", "/Users/me/app/../secret")).toBeNull()
    expect(projectRelativePath(null, "/Users/me/app/a.ts")).toBeNull()
  })
})

describe("remoteFileViewerItem", () => {
  const remote = { projectId: "worker-project", localPath: "/home/them/app" }

  test("opens a file of the chat's project on its machine, read through the chat", () => {
    expect(remoteFileViewerItem(remote, "chat-1", { path: "/home/them/app/src/a.ts", line: 4 }))
      .toEqual({ kind: "file", projectId: "worker-project", path: "src/a.ts", chatId: "chat-1", line: 4 })
  })

  test("opens nothing for a path outside it, or this machine's own", () => {
    expect(remoteFileViewerItem(remote, "chat-1", { path: "/Users/me/app/src/a.ts" })).toBeNull()
    expect(remoteFileViewerItem(remote, "chat-1", { path: "/home/them/app/../secret" })).toBeNull()
    expect(remoteFileViewerItem({ ...remote, localPath: "" }, "chat-1", { path: "/home/them/app/a.ts" })).toBeNull()
  })
})
