import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { AppSettingsManager, readAppSettingsSnapshot } from "./app-settings"
import type { AppSettingsSnapshot } from "../shared/types"

let tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  tempDirs = []
})

async function createTempFilePath() {
  const dir = await mkdtemp(path.join(tmpdir(), "kanna-settings-"))
  tempDirs.push(dir)
  return path.join(dir, "settings.json")
}

function expectedSettingsSnapshot(filePath: string, overrides: Partial<AppSettingsSnapshot> = {}): AppSettingsSnapshot {
  return {
    devbox: false,
    installedTerminals: null,
    installedEditors: null,
    analyticsEnabled: true,
    browserSettingsMigrated: false,
    setupShown: false,
    setupCompleted: false,
    setupDismissed: false,
    theme: "system",
    chatSoundPreference: "always",
    chatSoundId: "funk",
    chatBrowserNotificationPreference: "never",
    submitWhileRunning: "queue",
    paneVisibility: { widgets: "chat", terminal: "chat" },
    terminal: {
      scrollbackLines: 1_000,
      minColumnWidth: 450,
      webglRenderer: false,
    },
    editor: {
      preset: "cursor",
      commandTemplate: "cursor {path}",
    },
    transcript: {
      windowAssistantMessages: 50,
    },
    defaultProvider: "last_used",
    providerDefaults: {
      claude: {
        model: "opus",
        modelOptions: {
          reasoningEffort: "high",
          fastMode: false,
        },
        planMode: false,
        autoPlan: false,
      },
      codex: {
        model: "gpt-5.6-sol",
        modelOptions: {
          reasoningEffort: "medium",
          fastMode: false,
        },
        planMode: false,
        autoPlan: false,
      },
      cursor: {
        model: "composer-2.5",
        modelOptions: {
          fastMode: false,
        },
        planMode: false,
        autoPlan: false,
      },
      grok: {
        model: "grok-4.6",
        modelOptions: {
          reasoningEffort: "high",
        },
        planMode: false,
        autoPlan: false,
      },
      antigravity: {
        model: "gemini-4-neon",
        modelOptions: {
          reasoningEffort: "high",
        },
        planMode: false,
        autoPlan: false,
      },
      pi: {
        model: "~anthropic/claude-fable-latest",
        modelOptions: {
          reasoningEffort: "medium",
        },
        planMode: false,
        autoPlan: false,
      },
    },
    newSidebarEnabled: true,
    relevantSectionEnabled: true,
    newProjectsDirectory: "~/Kanna",
    warning: null,
    filePathDisplay: filePath,
    ...overrides,
  }
}

describe("readAppSettingsSnapshot", () => {
  test("returns defaults when the file does not exist", async () => {
    const filePath = await createTempFilePath()
    const snapshot = await readAppSettingsSnapshot(filePath)

    expect(snapshot).toEqual(expectedSettingsSnapshot(filePath))
  })

  test("devbox extra is server-computed: in every snapshot, never persisted", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath, { devbox: true })
    await manager.initialize()
    try {
      expect(manager.getSnapshot().devbox).toBe(true)

      // Survives a settings write and is present on the returned snapshot…
      const written = await manager.writePatch({ theme: "dark" })
      expect(written.devbox).toBe(true)

      // …but never lands in the file.
      const raw = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>
      expect("devbox" in raw).toBe(false)
    } finally {
      manager.dispose()
    }

    // Default (no extras) is false.
    const plain = new AppSettingsManager(filePath)
    expect(plain.getSnapshot().devbox).toBe(false)
    plain.dispose()
  })

  test("returns a warning when the file contains invalid json", async () => {
    const filePath = await createTempFilePath()
    await writeFile(filePath, "{not-json", "utf8")

    const snapshot = await readAppSettingsSnapshot(filePath)
    expect(snapshot.analyticsEnabled).toBe(true)
    expect(snapshot.warning).toContain("invalid JSON")
  })

  test("newProjectsDirectory defaults to ~/Kanna, trims, and warns on invalid values", async () => {
    const filePath = await createTempFilePath()

    // Missing → default, no warning.
    expect((await readAppSettingsSnapshot(filePath)).newProjectsDirectory).toBe("~/Kanna")

    // Custom value trims.
    await writeFile(filePath, JSON.stringify({ newProjectsDirectory: "  ~/Dev/Projects  " }), "utf8")
    const custom = await readAppSettingsSnapshot(filePath)
    expect(custom.newProjectsDirectory).toBe("~/Dev/Projects")
    expect(custom.warning).toBeNull()

    // Wrong type → default + warning.
    await writeFile(filePath, JSON.stringify({ newProjectsDirectory: 42 }), "utf8")
    const invalid = await readAppSettingsSnapshot(filePath)
    expect(invalid.newProjectsDirectory).toBe("~/Kanna")
    expect(invalid.warning).toContain("newProjectsDirectory")

    // Empty string → default + warning.
    await writeFile(filePath, JSON.stringify({ newProjectsDirectory: "  " }), "utf8")
    const empty = await readAppSettingsSnapshot(filePath)
    expect(empty.newProjectsDirectory).toBe("~/Kanna")
    expect(empty.warning).toContain("newProjectsDirectory")
  })

  test("newProjectsDirectory survives a writePatch round-trip and lands in the file", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)
    await manager.initialize()
    try {
      const snapshot = await manager.writePatch({ newProjectsDirectory: "~/Dev" })
      expect(snapshot.newProjectsDirectory).toBe("~/Dev")

      const raw = JSON.parse(await readFile(filePath, "utf8")) as { newProjectsDirectory: string }
      expect(raw.newProjectsDirectory).toBe("~/Dev")
    } finally {
      manager.dispose()
    }
  })
})

describe("AppSettingsManager", () => {
  test("creates a settings file with analytics enabled and a stable anonymous id", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)

    await manager.initialize()

    const payload = JSON.parse(await readFile(filePath, "utf8")) as {
      analyticsEnabled: boolean
      analyticsUserId: string
    }
    expect(payload.analyticsEnabled).toBe(true)
    expect(payload.analyticsUserId).toMatch(/^anon_/)
    expect(manager.getSnapshot()).toEqual(expectedSettingsSnapshot(filePath))

    manager.dispose()
  })

  test("writes analyticsEnabled without replacing the stored user id", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)

    await manager.initialize()
    const initialPayload = JSON.parse(await readFile(filePath, "utf8")) as {
      analyticsEnabled: boolean
      analyticsUserId: string
    }

    const snapshot = await manager.write({ analyticsEnabled: false })
    const nextPayload = JSON.parse(await readFile(filePath, "utf8")) as {
      analyticsEnabled: boolean
      analyticsUserId: string
    }

    expect(snapshot).toEqual(expectedSettingsSnapshot(filePath, { analyticsEnabled: false }))
    expect(nextPayload.analyticsEnabled).toBe(false)
    expect(nextPayload.analyticsUserId).toBe(initialPayload.analyticsUserId)

    manager.dispose()
  })

  test("persists setup-wizard markers across restarts so onboarding is per machine", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)

    await manager.initialize()
    expect(manager.getSnapshot().setupCompleted).toBe(false)

    await manager.writePatch({ setupShown: true, setupCompleted: true, setupDismissed: true })

    const payload = JSON.parse(await readFile(filePath, "utf8")) as {
      setupShown: boolean
      setupCompleted: boolean
      setupDismissed: boolean
    }
    expect(payload).toMatchObject({ setupShown: true, setupCompleted: true, setupDismissed: true })
    manager.dispose()

    // A second process (or any other browser) reads the same completed state.
    const reopened = new AppSettingsManager(filePath)
    await reopened.initialize()
    expect(reopened.getSnapshot()).toMatchObject({
      setupShown: true,
      setupCompleted: true,
      setupDismissed: true,
    })
    reopened.dispose()
  })

  test("patches expanded settings without replacing the stored user id", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)

    await manager.initialize()
    const initialPayload = JSON.parse(await readFile(filePath, "utf8")) as {
      analyticsUserId: string
    }

    const snapshot = await manager.writePatch({
      theme: "dark",
      chatSoundId: "glass",
      chatBrowserNotificationPreference: "unfocused",
      terminal: { scrollbackLines: 2_500 },
      editor: { preset: "vscode" },
      providerDefaults: {
        codex: {
          modelOptions: { reasoningEffort: "high", fastMode: true },
        },
      },
    })
    const nextPayload = JSON.parse(await readFile(filePath, "utf8")) as {
      analyticsUserId: string
      theme: string
      chatSoundId: string
      chatBrowserNotificationPreference: string
      terminal: { scrollbackLines: number; minColumnWidth: number }
      editor: { preset: string; commandTemplate: string }
      providerDefaults: { codex: { modelOptions: { fastMode: boolean } } }
    }

    expect(snapshot.theme).toBe("dark")
    expect(snapshot.chatSoundId).toBe("glass")
    expect(snapshot.chatBrowserNotificationPreference).toBe("unfocused")
    expect(snapshot.terminal.scrollbackLines).toBe(2_500)
    expect(snapshot.terminal.minColumnWidth).toBe(450)
    expect(snapshot.editor.preset).toBe("vscode")
    expect(snapshot.editor.commandTemplate).toBe("cursor {path}")
    expect(snapshot.providerDefaults.codex.modelOptions.fastMode).toBe(true)
    expect(nextPayload.analyticsUserId).toBe(initialPayload.analyticsUserId)
    expect(nextPayload.theme).toBe("dark")
    expect(nextPayload.chatSoundId).toBe("glass")
    expect(nextPayload.chatBrowserNotificationPreference).toBe("unfocused")

    manager.dispose()
  })

  test("persists the composer's queue-or-steer default, and ignores junk", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)
    await manager.initialize()

    expect(manager.getSnapshot().submitWhileRunning).toBe("queue")
    expect((await manager.writePatch({ submitWhileRunning: "steer" })).submitWhileRunning).toBe("steer")

    const payload = JSON.parse(await readFile(filePath, "utf8")) as { submitWhileRunning: string }
    expect(payload.submitWhileRunning).toBe("steer")

    // Anything unrecognised falls back to queueing rather than to the more
    // disruptive action.
    await writeFile(filePath, JSON.stringify({ submitWhileRunning: "yolo" }), "utf8")
    await manager.reload()
    expect(manager.getSnapshot().submitWhileRunning).toBe("queue")

    manager.dispose()
  })

  test("Delegator mode is on unless turned off, and is written only when off", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)
    await manager.initialize()

    expect(manager.getSnapshot()).not.toHaveProperty("delegatorMode")
    expect((await manager.writePatch({ delegatorMode: false })).delegatorMode).toBe(false)
    expect((JSON.parse(await readFile(filePath, "utf8")) as { delegatorMode?: boolean }).delegatorMode).toBe(false)
    expect(await manager.writePatch({ delegatorMode: true })).not.toHaveProperty("delegatorMode")
    expect(JSON.parse(await readFile(filePath, "utf8"))).not.toHaveProperty("delegatorMode")

    // Anything but false is on.
    await writeFile(filePath, JSON.stringify({ delegatorMode: "no" }), "utf8")
    await manager.reload()
    expect(manager.getSnapshot()).not.toHaveProperty("delegatorMode")

    manager.dispose()
  })

  test("Relevant is shown unless turned off, and is written only when off", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)
    await manager.initialize()

    // The snapshot always says, which is how a client knows this server has the setting.
    expect(manager.getSnapshot().relevantSectionEnabled).toBe(true)
    expect(JSON.parse(await readFile(filePath, "utf8"))).not.toHaveProperty("relevantSectionEnabled")
    expect((await manager.writePatch({ relevantSectionEnabled: false })).relevantSectionEnabled).toBe(false)
    expect((JSON.parse(await readFile(filePath, "utf8")) as { relevantSectionEnabled?: boolean }).relevantSectionEnabled).toBe(false)
    // Off survives a restart, and a write of something else.
    const restarted = new AppSettingsManager(filePath)
    await restarted.initialize()
    expect((await restarted.writePatch({ theme: "dark" })).relevantSectionEnabled).toBe(false)
    expect((await restarted.writePatch({ relevantSectionEnabled: true })).relevantSectionEnabled).toBe(true)
    expect(JSON.parse(await readFile(filePath, "utf8"))).not.toHaveProperty("relevantSectionEnabled")

    manager.dispose()
    restarted.dispose()
  })

  test("Disable pre-configured MCP is off unless turned on, and is written only when on", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)
    await manager.initialize()

    expect(manager.getSnapshot()).not.toHaveProperty("disablePreconfiguredMcp")
    expect((await manager.writePatch({ disablePreconfiguredMcp: true })).disablePreconfiguredMcp).toBe(true)
    expect((JSON.parse(await readFile(filePath, "utf8")) as { disablePreconfiguredMcp?: boolean }).disablePreconfiguredMcp).toBe(true)
    expect(await manager.writePatch({ disablePreconfiguredMcp: false })).not.toHaveProperty("disablePreconfiguredMcp")
    expect(JSON.parse(await readFile(filePath, "utf8"))).not.toHaveProperty("disablePreconfiguredMcp")

    // Anything but true is off.
    await writeFile(filePath, JSON.stringify({ disablePreconfiguredMcp: "yes" }), "utf8")
    await manager.reload()
    expect(manager.getSnapshot()).not.toHaveProperty("disablePreconfiguredMcp")

    manager.dispose()
  })

  test("the Kanna Cloud setup prompt shows unless dismissed, and the flag is written only when set", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)
    await manager.initialize()

    expect(manager.getSnapshot()).not.toHaveProperty("cloudSetupDismissed")
    expect((await manager.writePatch({ cloudSetupDismissed: true })).cloudSetupDismissed).toBe(true)
    expect((JSON.parse(await readFile(filePath, "utf8")) as { cloudSetupDismissed?: boolean }).cloudSetupDismissed).toBe(true)
    expect(await manager.writePatch({ cloudSetupDismissed: false })).not.toHaveProperty("cloudSetupDismissed")
    expect(JSON.parse(await readFile(filePath, "utf8"))).not.toHaveProperty("cloudSetupDismissed")

    // Anything but true shows the prompt.
    await writeFile(filePath, JSON.stringify({ cloudSetupDismissed: "yes" }), "utf8")
    await manager.reload()
    expect(manager.getSnapshot()).not.toHaveProperty("cloudSetupDismissed")

    manager.dispose()
  })

  test("keeps pane visibility per chat by default, and patches one pane without the other", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)
    await manager.initialize()

    expect(manager.getSnapshot().paneVisibility).toEqual({ widgets: "chat", terminal: "chat" })
    const next = await manager.writePatch({ paneVisibility: { terminal: "project" } })
    expect(next.paneVisibility).toEqual({ widgets: "chat", terminal: "project" })

    await writeFile(filePath, JSON.stringify({ paneVisibility: { widgets: "tab", terminal: "project" } }), "utf8")
    await manager.reload()
    expect(manager.getSnapshot().paneVisibility).toEqual({ widgets: "chat", terminal: "project" })

    manager.dispose()
  })

  test("does not rewrite a settings file that already carries the composer default", async () => {
    // Every field the file payload has must be in the comparison too, or the
    // file is rewritten on every launch for no change.
    const filePath = await createTempFilePath()
    const first = new AppSettingsManager(filePath)
    await first.initialize()
    await first.writePatch({ submitWhileRunning: "steer" })
    first.dispose()
    const written = await readFile(filePath, "utf8")

    const second = new AppSettingsManager(filePath)
    await second.initialize()
    second.dispose()

    expect(await readFile(filePath, "utf8")).toBe(written)
  })

  test("normalizes GPT-5.6 reasoning levels when settings are written", async () => {
    const filePath = await createTempFilePath()
    const manager = new AppSettingsManager(filePath)
    await manager.initialize()

    const sol = await manager.writePatch({
      providerDefaults: {
        codex: { model: "gpt-5.6-sol", modelOptions: { reasoningEffort: "ultra" } },
      },
    })
    expect(sol.providerDefaults.codex.modelOptions.reasoningEffort).toBe("ultra")

    const terra = await manager.writePatch({
      providerDefaults: {
        codex: { model: "gpt-5.6-terra", modelOptions: { reasoningEffort: "max" } },
      },
    })
    expect(terra.providerDefaults.codex.modelOptions.reasoningEffort).toBe("max")

    const luna = await manager.writePatch({
      providerDefaults: {
        codex: { model: "gpt-5.6-luna", modelOptions: { reasoningEffort: "ultra" } },
      },
    })
    expect(luna.providerDefaults.codex.modelOptions.reasoningEffort).toBe("max")

    const legacy = await manager.writePatch({
      providerDefaults: {
        codex: { model: "gpt-5.5", modelOptions: { reasoningEffort: "xhigh" } },
      },
    })
    expect(legacy.providerDefaults.codex).toMatchObject({
      model: "gpt-5.5",
      modelOptions: { reasoningEffort: "xhigh", fastMode: false },
    })

    manager.dispose()
  })
})
