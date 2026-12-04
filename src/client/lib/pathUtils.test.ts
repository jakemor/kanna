import { describe, expect, test } from "bun:test"
import { abbreviatePathHead, formatPathWithTilde, parseLocalFileLink, shouldOpenLocalFileLinkInEditor } from "./pathUtils"

describe("abbreviatePathHead", () => {
  test("returns short paths unchanged", () => {
    expect(abbreviatePathHead("~/Projects/kanna", 40)).toBe("~/Projects/kanna")
  })

  test("drops leading directories until the path fits", () => {
    expect(abbreviatePathHead("~/Projects/clients/acme/apps/web", 20)).toBe("…/acme/apps/web")
  })

  test("keeps the last segment whole when nothing fits", () => {
    expect(abbreviatePathHead("/a/b/a-very-long-directory-name", 10)).toBe("a-very-long-directory-name")
  })
})

describe("formatPathWithTilde", () => {
  test("contracts a home subpath to ~", () => {
    expect(formatPathWithTilde("/Users/me/Projects/kanna")).toBe("~/Projects/kanna")
    expect(formatPathWithTilde("/home/me/x")).toBe("~/x")
  })

  test("expands the home root instead of showing ~", () => {
    expect(formatPathWithTilde("/Users/me")).toBe("/Users/me")
    expect(formatPathWithTilde("/home/me")).toBe("/home/me")
  })

  test("leaves non-home paths unchanged", () => {
    expect(formatPathWithTilde("/opt/tool")).toBe("/opt/tool")
  })
})

describe("parseLocalFileLink", () => {
  test("parses an absolute file path with a line fragment", () => {
    expect(parseLocalFileLink("/Users/me/Projects/kanna/src/app.ts#L12")).toEqual({
      path: "/Users/me/Projects/kanna/src/app.ts",
      line: 12,
      column: undefined,
    })
  })

  test("parses an absolute file path without a fragment", () => {
    expect(parseLocalFileLink("/Users/me/Projects/kanna/src/app.ts")).toEqual({
      path: "/Users/me/Projects/kanna/src/app.ts",
    })
  })

  test("parses an absolute file path with a line suffix", () => {
    expect(parseLocalFileLink("/Users/me/Kanna/superwall-agent/scripts/e2b-proxy.mjs:1")).toEqual({
      path: "/Users/me/Kanna/superwall-agent/scripts/e2b-proxy.mjs",
      line: 1,
      column: undefined,
    })
  })

  test("parses an absolute file path with line and column suffixes", () => {
    expect(parseLocalFileLink("/Users/me/Kanna/superwall-agent/scripts/e2b-proxy.mjs:1:2")).toEqual({
      path: "/Users/me/Kanna/superwall-agent/scripts/e2b-proxy.mjs",
      line: 1,
      column: 2,
    })
  })

  test("parses same-origin absolute file urls with a line suffix", () => {
    const originalWindow = globalThis.window
    Object.defineProperty(globalThis, "window", {
      value: {
        location: {
          origin: "http://localhost:9000",
        },
      },
      configurable: true,
    })

    try {
      expect(parseLocalFileLink("http://localhost:9000/Users/me/Kanna/superwall-agent/scripts/e2b-proxy.mjs:1")).toEqual({
        path: "/Users/me/Kanna/superwall-agent/scripts/e2b-proxy.mjs",
        line: 1,
        column: undefined,
      })
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
      })
    }
  })

  test("does not treat web links as local file links", () => {
    expect(parseLocalFileLink("https://example.com")).toBeNull()
  })
})

describe("shouldOpenLocalFileLinkInEditor", () => {
  test("opens source, markdown, and text files in the editor", () => {
    expect(shouldOpenLocalFileLinkInEditor("/Users/me/Projects/kanna/src/app.ts")).toBe(true)
    expect(shouldOpenLocalFileLinkInEditor("/Users/me/Projects/kanna/README.md")).toBe(true)
    expect(shouldOpenLocalFileLinkInEditor("/Users/me/Projects/kanna/notes.txt")).toBe(true)
    expect(shouldOpenLocalFileLinkInEditor("/Users/me/Projects/kanna/.gitignore")).toBe(true)
  })

  test("opens media and document files in the default app", () => {
    expect(shouldOpenLocalFileLinkInEditor("/Users/me/Projects/kanna/shot.png")).toBe(false)
    expect(shouldOpenLocalFileLinkInEditor("/Users/me/Projects/kanna/movie.mp4")).toBe(false)
    expect(shouldOpenLocalFileLinkInEditor("/Users/me/Projects/kanna/report.docx")).toBe(false)
    expect(shouldOpenLocalFileLinkInEditor("/Users/me/Projects/kanna/archive.zip")).toBe(false)
  })
})
