import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  AntigravityProjectDiscoveryAdapter,
  ClaudeProjectDiscoveryAdapter,
  CodexProjectDiscoveryAdapter,
  discoverProjects,
  type ProjectDiscoveryAdapter,
} from "./discovery"

const tempDirs: string[] = []

function makeTempDir() {
  const directory = mkdtempSync(path.join(tmpdir(), "kanna-discovery-"))
  tempDirs.push(directory)
  return directory
}

function encodeClaudeProjectPath(localPath: string) {
  return `-${localPath.replace(/\//g, "-")}`
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe("project discovery", () => {
  test("Claude adapter decodes saved project paths", async () => {
    const homeDir = makeTempDir()
    const projectDir = path.join(homeDir, "workspace", "alpha-project")
    const claudeProjectsDir = path.join(homeDir, ".claude", "projects")
    const projectMarkerDir = path.join(claudeProjectsDir, encodeClaudeProjectPath(projectDir))

    mkdirSync(projectDir, { recursive: true })
    mkdirSync(projectMarkerDir, { recursive: true })
    utimesSync(projectMarkerDir, new Date("2026-03-16T10:00:00.000Z"), new Date("2026-03-16T10:00:00.000Z"))

    const projects = await new ClaudeProjectDiscoveryAdapter().scan(homeDir)

    expect(projects).toEqual([
      {
        provider: "claude",
        localPath: projectDir,
        title: "alpha-project",
        modifiedAt: new Date("2026-03-16T10:00:00.000Z").getTime(),
      },
    ])
  })

  test("Codex adapter reads cwd from session metadata and ignores stale or invalid entries", async () => {
    const homeDir = makeTempDir()
    const sessionsDir = path.join(homeDir, ".codex", "sessions", "2026", "03", "16")
    const liveProjectDir = path.join(homeDir, "workspace", "kanna")
    const missingProjectDir = path.join(homeDir, "workspace", "missing-project")
    mkdirSync(liveProjectDir, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })

    writeFileSync(path.join(homeDir, ".codex", "session_index.jsonl"), [
      JSON.stringify({
        id: "session-live",
        updated_at: "2026-03-16T23:05:58.940134Z",
      }),
      JSON.stringify({
        id: "session-missing",
        updated_at: "2026-03-16T20:05:58.940134Z",
      }),
      JSON.stringify({
        id: "session-relative",
        updated_at: "2026-03-16T21:05:58.940134Z",
      }),
    ].join("\n"))

    writeFileSync(path.join(sessionsDir, "rollout-2026-03-16T23-05-52-session-live.jsonl"), [
      JSON.stringify({
        timestamp: "2026-03-16T23:05:52.000Z",
        type: "session_meta",
        payload: {
          id: "session-live",
          cwd: liveProjectDir,
        },
      }),
    ].join("\n"))

    writeFileSync(path.join(sessionsDir, "rollout-2026-03-16T20-05-52-session-missing.jsonl"), [
      JSON.stringify({
        timestamp: "2026-03-16T20:05:52.000Z",
        type: "session_meta",
        payload: {
          id: "session-missing",
          cwd: missingProjectDir,
        },
      }),
    ].join("\n"))

    writeFileSync(path.join(sessionsDir, "rollout-2026-03-16T21-05-52-session-relative.jsonl"), [
      JSON.stringify({
        timestamp: "2026-03-16T21:05:52.000Z",
        type: "session_meta",
        payload: {
          id: "session-relative",
          cwd: "./relative-path",
        },
      }),
    ].join("\n"))

    const projects = await new CodexProjectDiscoveryAdapter().scan(homeDir)

    expect(projects).toEqual([
      {
        provider: "codex",
        localPath: liveProjectDir,
        title: "kanna",
        modifiedAt: Date.parse("2026-03-16T23:05:58.940134Z"),
      },
    ])
  })

  test("Codex adapter falls back to session timestamps and config projects when session index misses CLI entries", async () => {
    const homeDir = makeTempDir()
    const sessionsDir = path.join(homeDir, ".codex", "sessions", "2026", "03", "16")
    const cliProjectDir = path.join(homeDir, "workspace", "codex-test-2")
    const configOnlyProjectDir = path.join(homeDir, "workspace", "config-only")
    mkdirSync(cliProjectDir, { recursive: true })
    mkdirSync(configOnlyProjectDir, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })

    writeFileSync(path.join(homeDir, ".codex", "session_index.jsonl"), "")
    writeFileSync(path.join(homeDir, ".codex", "config.toml"), [
      `personality = "pragmatic"`,
      `[projects."${configOnlyProjectDir}"]`,
      `trust_level = "trusted"`,
    ].join("\n"))

    writeFileSync(path.join(sessionsDir, "rollout-2026-03-16T23-42-24-cli-session.jsonl"), [
      JSON.stringify({
        timestamp: "2026-03-17T03:42:25.751Z",
        type: "session_meta",
        payload: {
          id: "cli-session",
          timestamp: "2026-03-17T03:42:24.578Z",
          cwd: cliProjectDir,
          originator: "codex-tui",
          source: "cli",
        },
      }),
    ].join("\n"))

    const projects = await new CodexProjectDiscoveryAdapter().scan(homeDir)

    expect(projects.map((project) => project.localPath).sort()).toEqual([
      cliProjectDir,
      configOnlyProjectDir,
    ].sort())
    expect(projects.find((project) => project.localPath === cliProjectDir)?.modifiedAt).toBe(
      Date.parse("2026-03-17T03:42:25.751Z")
    )
  })

  test("discoverProjects de-dupes provider results by normalized path and keeps the newest timestamp", async () => {
    const adapters: ProjectDiscoveryAdapter[] = [
      {
        provider: "claude",
        async scan() {
          return [
            {
              provider: "claude",
              localPath: "/tmp/project",
              title: "Claude Project",
              modifiedAt: 10,
            },
          ]
        },
      },
      {
        provider: "codex",
        async scan() {
          return [
            {
              provider: "codex",
              localPath: "/tmp/project",
              title: "Codex Project",
              modifiedAt: 20,
            },
            {
              provider: "codex",
              localPath: "/tmp/other-project",
              title: "Other Project",
              modifiedAt: 15,
            },
          ]
        },
      },
    ]

    expect(await discoverProjects("/unused-home", adapters)).toEqual([
      {
        localPath: "/tmp/project",
        title: "Codex Project",
        modifiedAt: 20,
      },
      {
        localPath: "/tmp/other-project",
        title: "Other Project",
        modifiedAt: 15,
      },
    ])
  })

  function writeCodexSession(filePath: string, sessionId: string, cwd: string, mtime: Date) {
    writeFileSync(filePath, JSON.stringify({
      timestamp: "2026-03-16T23:05:52.000Z",
      type: "session_meta",
      payload: { id: sessionId, cwd },
    }))
    utimesSync(filePath, mtime, mtime)
  }

  function makeCountingCodexAdapter() {
    const reads: string[] = []
    const adapter = new CodexProjectDiscoveryAdapter({
      readFileHead: async (filePath) => {
        reads.push(filePath)
        return readFileSync(filePath, "utf8")
      },
    })
    return { adapter, reads }
  }

  test("Codex adapter does not reopen a session file whose mtime and size are unchanged", async () => {
    const homeDir = makeTempDir()
    const sessionsDir = path.join(homeDir, ".codex", "sessions")
    const firstProject = path.join(homeDir, "workspace", "aaaa")
    const secondProject = path.join(homeDir, "workspace", "bbbb")
    mkdirSync(firstProject, { recursive: true })
    mkdirSync(secondProject, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })
    const sessionFile = path.join(sessionsDir, "rollout-session.jsonl")
    const mtime = new Date("2026-03-16T23:05:52.000Z")
    writeCodexSession(sessionFile, "session", firstProject, mtime)

    const { adapter, reads } = makeCountingCodexAdapter()
    expect((await adapter.scan(homeDir)).map((project) => project.localPath)).toEqual([firstProject])
    expect(reads).toEqual([sessionFile])

    // Same length, same mtime: the cache must answer without opening the file,
    // so the stale cwd is what comes back.
    writeCodexSession(sessionFile, "session", secondProject, mtime)
    expect((await adapter.scan(homeDir)).map((project) => project.localPath)).toEqual([firstProject])
    expect(reads).toEqual([sessionFile])
  })

  test("Codex adapter rereads a session file after its mtime changes and forgets deleted files", async () => {
    const homeDir = makeTempDir()
    const sessionsDir = path.join(homeDir, ".codex", "sessions")
    const firstProject = path.join(homeDir, "workspace", "aaaa")
    const secondProject = path.join(homeDir, "workspace", "bbbb")
    mkdirSync(firstProject, { recursive: true })
    mkdirSync(secondProject, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })
    const sessionFile = path.join(sessionsDir, "rollout-session.jsonl")
    writeCodexSession(sessionFile, "session", firstProject, new Date("2026-03-16T23:05:52.000Z"))

    const { adapter, reads } = makeCountingCodexAdapter()
    await adapter.scan(homeDir)

    writeCodexSession(sessionFile, "session", secondProject, new Date("2026-03-16T23:10:00.000Z"))
    expect((await adapter.scan(homeDir)).map((project) => project.localPath)).toEqual([secondProject])
    expect(reads).toEqual([sessionFile, sessionFile])

    rmSync(sessionFile)
    expect(await adapter.scan(homeDir)).toEqual([])
    writeCodexSession(sessionFile, "session", secondProject, new Date("2026-03-16T23:10:00.000Z"))
    await adapter.scan(homeDir)
    expect(reads).toEqual([sessionFile, sessionFile, sessionFile])
  })

  test("Antigravity adapter reads the folders of its project records", async () => {
    const homeDir = makeTempDir()
    const plainDir = path.join(homeDir, "workspace", "plain")
    const gitDir = path.join(homeDir, "workspace", "git-project")
    const recordsDir = path.join(homeDir, ".gemini", "config", "projects")
    mkdirSync(plainDir, { recursive: true })
    mkdirSync(gitDir, { recursive: true })
    mkdirSync(recordsDir, { recursive: true })
    // The two shapes the CLI writes, a record with no folder, and one whose folder is gone.
    writeFileSync(path.join(recordsDir, "a.json"), JSON.stringify({
      id: "a",
      name: "plain",
      projectResources: { resources: [{ folderUri: `file://${plainDir}` }] },
    }))
    writeFileSync(path.join(recordsDir, "b.json"), JSON.stringify({
      id: "b",
      name: "git-project",
      projectResources: { resources: [{ gitFolder: { folderUri: `file://${gitDir}`, defaultBranch: "main" } }] },
    }))
    writeFileSync(path.join(recordsDir, "c.json"), JSON.stringify({ id: "c", name: "CLI Project", projectResources: {} }))
    writeFileSync(path.join(recordsDir, "d.json"), JSON.stringify({
      id: "d",
      name: "gone",
      projectResources: { resources: [{ folderUri: `file://${path.join(homeDir, "workspace", "gone")}` }] },
    }))

    const projects = await new AntigravityProjectDiscoveryAdapter().scan(homeDir)

    expect(projects.map((project) => ({ provider: project.provider, title: project.title })).sort((a, b) => a.title.localeCompare(b.title))).toEqual([
      { provider: "antigravity", title: "git-project" },
      { provider: "antigravity", title: "plain" },
    ])
  })

  test("discoverProjects shares one scan between concurrent callers", async () => {
    let scans = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const adapters: ProjectDiscoveryAdapter[] = [
      {
        provider: "claude",
        async scan() {
          scans += 1
          await gate
          return [{ provider: "claude", localPath: "/tmp/project", title: "Project", modifiedAt: 1 }]
        },
      },
    ]

    const first = discoverProjects("/unused-home", adapters)
    const second = discoverProjects("/unused-home", adapters)
    release()
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(scans).toBe(1)
    expect(secondResult).toEqual(firstResult)

    // Once settled, the next call scans again rather than returning a stale result.
    await discoverProjects("/unused-home", adapters)
    expect(scans).toBe(2)
  })
})
