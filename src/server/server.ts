import { homedir } from "node:os"
import { PerformanceLog } from "./performance-log"
import path from "node:path"
import { readFile, stat } from "node:fs/promises"
import { APP_NAME, getDataDir, getDataRootDir, getDataRootDirDisplay, getRuntimeProfile, LOG_PREFIX } from "../shared/branding"
import type { ChatAttachment } from "../shared/types"
import type { ShareMode } from "../shared/share"
import { servedFileHeaders } from "../shared/served-files"
import {
  CLOUD_BROWSER_PATH_PREFIX,
  CLOUD_FLEET_PATH,
  CLOUD_PAIR_SESSION_PATH,
  CLOUD_WS_ENDPOINT_PATH,
  PEER_CALLER_HEADER,
  PEER_SOCKET_MIN_API,
  type CloudWsEndpointResponse,
} from "../shared/cloud-api"
import { createAuthManager } from "./auth"
import { classifyCloudRequest, isAllowedCloudWsUpgrade, type CloudRequestClass } from "./cloud/guard"
import type { ConnectGrant } from "./cloud/connect-token"
import { createCloudRuntime, type CloudRuntime } from "./cloud"
import { createFleetCache } from "./cloud/fleet"
import { writeCloudIdentity } from "./cloud/identity"
import { createPairSessionManager, type PairSessionSnapshot } from "./cloud/pair-session"
import { EventStore } from "./event-store"
import { AgentCoordinator, type AgentCoordinatorArgs } from "./agent"
import { createKannaToolGateway } from "./kanna-tool-gateway"
import { CodexAppServerManager } from "./codex-app-server"
import { isAnalyticsDisabledByEnv, KannaAnalyticsReporter, NoopAnalyticsReporter } from "./analytics"
import { AppSettingsManager } from "./app-settings"
import { refreshInstalledEditors } from "./editor-detection"
import { refreshInstalledTerminals } from "./terminal-detection"
import { UsageLimitsManager } from "./usage-limits"
import { DiffStore } from "./diff-store"
import { WorktreeProbe } from "./worktree-probe"
import { TurnFileTracker } from "./worktree-snapshot"
import { backfillTouchedFileBases } from "./touched-file-backfill"
import { resumeInterruptedTurns } from "./resume-turns"
import { ChatOrchestrator } from "./orchestrator"
import { createChatCommands } from "./chat-commands"
import { createPeerClient, FLEET_UNAVAILABLE_ERROR } from "./peer-client"
import { createPeerSocketPool } from "./peer-socket-pool"
import { createPeerRelay, handleRelayedFile } from "./peer-relay"
import { createPeerHandler, PEER_PATH_PREFIX } from "./peer-handler"
import { discoverProjects, type DiscoveredProject } from "./discovery"
import { KeybindingsManager } from "./keybindings"
import { PROJECT_ICON_URL_PREFIX, ProjectIcons, resolveProjectIconPath } from "./project-icons"
import { clearGitHubRepoCache } from "./github"
import { readLlmProviderSnapshot, validateLlmProviderCredentials, writeLlmProviderSnapshot } from "./llm-provider"
import { handleTranscribe } from "./transcribe"
import { handleChatWindow } from "./chat-window-route"
import { handleVisualizationHeights } from "./visualization-heights"
import { applyPiFaveModels } from "./provider-catalog"
import { ProviderModelCache } from "./provider-model-cache"
import { createProcessAuthDeps, ProviderAuthManager } from "./provider-auth"
import { fetchLatestPackageVersion } from "./cli-runtime"
import { getMachineDisplayName, getMachineHostNames } from "./machine-name"
import { checkRequest, createHostAllowlist, createRefusalLog, isLoopbackBind, parseAllowedHostsFile, refusalResponse } from "./request-guard"
import { PortTunnelManager } from "./port-tunnels"
import { TerminalManager } from "./terminal-manager"
import { UpdateManager } from "./update-manager"
import type { UpdateInstallAttemptResult } from "./cli-runtime"
import { fetchMainCommitSha, type NightlyInstallResult } from "./nightly"
import { createWsRouter, type ClientState } from "./ws-router"
import { instanceFingerprint } from "./instance"
import { deleteProjectUpload, inferAttachmentContentType, inferProjectFileContentType, persistProjectUpload } from "./uploads"
import { getProjectUploadDir } from "./paths"
import { zipPreviewResponse } from "./zip-preview"
import { inheritShellPath } from "./process-utils"
import { PeerFileError, resolveProjectFile, transcriptMediaHeaders } from "./peer-files"

const MAX_UPLOAD_FILES = 50
// Lower than an agent's attachments (kanna-display-tools.ts) for two reasons.
// Cloudflare rejects request bodies over 100 MB, and cloud and --share uploads
// ride its tunnel. And `req.formData()` holds the whole body in memory, inside
// Bun's default 128 MB `maxRequestBodySize`. Raising it means streaming the body.
const MAX_UPLOAD_SIZE_BYTES = 100 * 1024 * 1024
const STALE_EMPTY_CHAT_PRUNE_INTERVAL_MS = 60 * 1000
const STALE_CHAT_AUTO_ARCHIVE_INTERVAL_MS = 6 * 60 * 60 * 1000
const STALE_CHAT_DELETE_INTERVAL_MS = 24 * 60 * 60 * 1000
// T3 Code's provider re-check cadence: every 5 minutes, and 30 seconds
// after a failure. A tick probes only when no list arrived in the interval.
const CLAUDE_MODEL_REFRESH_INTERVAL_MS = 5 * 60 * 1000
const CLAUDE_MODEL_RETRY_MS = 30 * 1000

async function withOriginAgentCluster(response: Response | Promise<Response> | undefined) {
  const resolved = await response
  // Chrome groups localhost ports into one site. Origin-keying reduces the
  // chance that a busy preview shares Kanna's renderer.
  resolved?.headers.set("Origin-Agent-Cluster", "?1")
  return resolved
}

export async function persistUploadedFiles(args: {
  projectId: string
  localPath: string
  files: File[]
  persistUpload?: typeof persistProjectUpload
}): Promise<ChatAttachment[]> {
  const persistUpload = args.persistUpload ?? persistProjectUpload
  const attachments: ChatAttachment[] = []

  try {
    for (const file of args.files) {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const attachment = await persistUpload({
        projectId: args.projectId,
        localPath: args.localPath,
        fileName: file.name,
        bytes,
        fallbackMimeType: file.type || undefined,
      })
      attachments.push(attachment)
    }
  } catch (error) {
    await Promise.allSettled(
      attachments.map((attachment) => deleteProjectUpload({
        localPath: args.localPath,
        storedName: path.basename(attachment.absolutePath),
      }))
    )
    throw error
  }

  return attachments
}

export interface StartKannaServerOptions {
  port?: number
  host?: string
  openBrowser?: boolean
  share?: ShareMode
  dataDir?: string
  password?: string | null
  strictPort?: boolean
  /**
   * When true, the auth layer trusts X-Forwarded-Proto for CSRF origin
   * checks, redirect URLs, and the Secure cookie flag. The hostname still
   * comes from the request URL / Host header. Only enable when the server is
   * reachable solely through a trusted reverse proxy such as cloudflared.
   */
  trustProxy?: boolean
  /**
   * Cloud runtime shell (kanna.sh pairing). When set, requests are classified
   * (proxied / local / untrusted raw-tunnel) before any other handling:
   * proxied requests count as authenticated (the kanna.sh proxy gates them by
   * account session), untrusted ones only see /health and the token-gated
   * /ws upgrade.
   */
  cloud?: CloudRuntime | null
  /**
   * Names this server answers to beyond loopback names, IP addresses and the
   * machine's own (`--allow-host`). See request-guard.ts.
   */
  allowedHosts?: string[]
  /**
   * The server is behind a Cloudflare tunnel whose public hostname it does
   * not know. Requests the tunnel forwards are answered under any Host.
   */
  tunnelHostUnknown?: boolean
  /**
   * Offer device-code pairing from the sidebar (`/api/cloud/pair-session`).
   * Set by the CLI when this run could host a cloud machine but isn't paired
   * yet; claiming attaches the runtime in place, with no restart.
   */
  allowCloudPairing?: boolean
  /**
   * This machine is a cloud dev-box (`kanna --cloud`). Surfaced to the client
   * through the app-settings snapshot to unlock dev-box-only UI.
   */
  directCloud?: boolean
  /**
   * What the server reaches outside its data dir for: the agent CLIs and
   * Claude sessions it starts, the login shell it takes PATH from, and the
   * LLM provider file. Each defaults to this machine's real one. Booting
   * runs `claude`, `codex`, `cursor-agent` and `grok` for their model lists and seeds
   * Pi's picker from the file, all into the process-wide provider catalog, so
   * tests pass stand-ins (`__fixtures__/test-server.ts`).
   */
  machine?: Pick<AgentCoordinatorArgs, "codexManager" | "cursorManager" | "grokManager" | "antigravityManager" | "piManager" | "startClaudeSession" | "probeClaudeModels" | "secrets"> & {
    inheritShellPath?: () => Promise<void>
    llmProviderFile?: string
    /** Defaults to `<data root>/allowed-hosts`. */
    allowedHostsFile?: string
  }
  /** The built web client. Defaults to `dist/client`; tests point it at a fixture. */
  clientDistDir?: string
  onMigrationProgress?: (message: string) => void
  update?: {
    version: string
    fetchLatestVersion: (packageName: string) => Promise<string>
    installVersion: (packageName: string, version: string) => UpdateInstallAttemptResult
    installNightly?: () => Promise<NightlyInstallResult>
    /** Fire-and-forget cloudflared update, run next to each update check. */
    checkCloudflared?: () => void
  }
}

export async function startKannaServer(options: StartKannaServerOptions = {}) {
  const port = options.port ?? 3210
  const hostname = options.host ?? "127.0.0.1"
  const strictPort = options.strictPort ?? false
  const runtimeProfile = getRuntimeProfile()
  // Runs alongside the store setup below (~0.5 s for a zsh with nvm) and is
  // awaited before anything can start an agent.
  const machine = options.machine ?? {}
  const shellPathReady = (machine.inheritShellPath ?? inheritShellPath)()
  const readLlmProvider = () => readLlmProviderSnapshot(machine.llmProviderFile)
  const writeLlmProvider = (value: Parameters<typeof writeLlmProviderSnapshot>[0]) =>
    writeLlmProviderSnapshot(value, machine.llmProviderFile)
  const auth = options.password ? createAuthManager(options.password, { trustProxy: options.trustProxy ?? false }) : null
  // The names this server answers to (request-guard.ts). The file is for a
  // server nobody passes flags to: the one Kanna for Mac starts.
  const allowedHostsFile = machine.allowedHostsFile ?? path.join(getDataRootDir(homedir()), "allowed-hosts")
  const allowedHostsFileDisplay = machine.allowedHostsFile ?? `${getDataRootDirDisplay()}/allowed-hosts`
  const hosts = createHostAllowlist({
    bindHost: hostname,
    // Asking macOS for the Bonjour name runs a command, so only when it counts.
    machineNames: isLoopbackBind(hostname) ? [] : getMachineHostNames(),
    extra: [
      ...(options.allowedHosts ?? []),
      ...parseAllowedHostsFile(await readFile(allowedHostsFile, "utf8").catch(() => "")),
    ],
  })
  const logRefusal = createRefusalLog((message) => console.warn(`${LOG_PREFIX} ${message}`))
  const diagnostics = new PerformanceLog(options.dataDir ?? getDataDir(homedir()), undefined, options.update?.version)
  const store = new EventStore(options.dataDir, diagnostics)
  const diffStore = new DiffStore(store.dataDir)
  const machineDisplayName = getMachineDisplayName()
  // Mutable: device-code pairing can attach a cloud runtime mid-flight, and
  // every request path below reads the current value.
  let cloud: CloudRuntime | null = options.cloud ?? null
  /** Only set when *this* process paired; the CLI owns a handed-in runtime. */
  let selfPairedCloud: CloudRuntime | null = null
  await store.initialize()
  await diffStore.initialize()
  await store.migrateLegacyTranscripts(options.onMigrationProgress)
  // Not awaited: this streams every transcript once per data dir, which on a
  // machine with a few 100 MB chats takes longer than a boot should. The
  // store queues each rewrite behind appends, so serving can start now.
  void store.slimTranscripts({ onProgress: options.onMigrationProgress }).catch((error) => {
    console.warn(`${LOG_PREFIX} transcript slim failed:`, error)
  })
  let discoveredProjects: DiscoveredProject[] = []

  async function refreshDiscovery() {
    discoveredProjects = await discoverProjects()
    return discoveredProjects
  }

  await refreshDiscovery()

  let server: ReturnType<typeof Bun.serve<ClientState>>
  let router: ReturnType<typeof createWsRouter>
  // Feeds the sidebar's muted "relevant to uncommitted work" dot. Derived and
  // in-memory; see worktree-probe.ts for why there's no `git status` sweep.
  const worktreeProbe = new WorktreeProbe(
    () => store.state,
    () => {
      void router.broadcastSidebar()
    }
  )
  const projectIcons = new ProjectIcons(
    store.dataDir,
    () => [...store.state.projectsById.values()].filter((project) => !project.deletedAt).map((project) => project.localPath),
    () => {
      void router.broadcastSidebar()
    }
  )
  // Free updates: `performRefresh` already stats every dirty file, so the
  // client's active project stays current at no extra git cost — and the dot
  // clears the instant a commit goes through Kanna's git panel.
  diffStore.onWorkingTreeProbe = (projectId, probe) => {
    worktreeProbe.recordExternalProbe(projectId, probe)
  }
  // Snapshot the worktree either side of a turn and record what changed, so
  // the sidebar can ask "did this chat touch a file that's still uncommitted?"
  // instead of comparing timestamps. See worktree-snapshot.ts.
  const turnFiles = new TurnFileTracker({
    resolveChatPath: (chatId) => {
      const chat = store.state.chatsById.get(chatId)
      const project = chat ? store.state.projectsById.get(chat.projectId) : undefined
      return project?.localPath ?? null
    },
    recordFiles: (chatId, files) => store.recordFilesTouched(chatId, files),
  })
  store.onTurnStarted = (chatId) => {
    turnFiles.beginTurn(chatId)
    orchestrator.handleTurnStarted(chatId)
  }
  // A finished turn is the likeliest moment for the dirty set to have changed,
  // so probe that one project then — after recording the turn's own files, so
  // the broadcast that follows already reflects them.
  store.onTurnEnded = (chatId) => {
    void turnFiles.endTurn(chatId).finally(() => worktreeProbe.refreshForChat(chatId))
  }
  const terminals = new TerminalManager()
  const portTunnels = new PortTunnelManager({
    log: (message) => console.log(`${LOG_PREFIX} ${message}`),
  })
  const keybindings = new KeybindingsManager()
  // Dev-box UI flag: the real thing is `kanna --cloud`; KANNA_DEVBOX_UI=1 is
  // the dev-mode override (`bun run dev:cloud`) so the UI is developable
  // without a cloud identity.
  const devboxUi = Boolean(options.directCloud) || process.env.KANNA_DEVBOX_UI === "1"
  const appSettings = new AppSettingsManager(path.join(store.dataDir, "settings.json"), { devbox: devboxUi })
  await appSettings.initialize()
  // Which editors and terminals this machine has, for the "Open in…" menus.
  // Deliberately not awaited: it shells out per app, and the menus render
  // fine (nothing greyed out) until the result lands.
  void refreshInstalledEditors(appSettings)
  void refreshInstalledTerminals(appSettings)
  await keybindings.initialize()
  const analytics = isAnalyticsDisabledByEnv()
    ? NoopAnalyticsReporter
    : new KannaAnalyticsReporter({
      settings: appSettings,
      currentVersion: options.update?.version ?? "unknown",
      environment: runtimeProfile === "dev" ? "dev" : "prod",
    })
  const updateManager = options.update
    ? new UpdateManager({
      currentVersion: options.update.version,
      fetchLatestVersion: options.update.fetchLatestVersion,
      fetchLatestNightlySha: fetchMainCommitSha,
      installVersion: options.update.installVersion,
      installNightly: options.update.installNightly,
      devMode: runtimeProfile === "dev",
      trackEvent: analytics.track.bind(analytics),
      onCheck: options.update.checkCloudflared,
    })
    : null
  const codexManager = machine.codexManager ?? new CodexAppServerManager()
  // `kanna <tool>` in an agent's shell reaches its chat's tools here.
  const toolGateway = createKannaToolGateway({ isLive: (chatId) => Boolean(store.getChat(chatId)) })
  // Last boot's live model lists, applied before the first snapshot goes out;
  // the probes below refresh them.
  const modelCache = new ProviderModelCache(path.join(store.dataDir, "provider-models.json"))
  await modelCache.load()
  // The account's machines, as kanna.sh lists them: for the sidebar's picker
  // (`CLOUD_FLEET_PATH`) and for delegation, which asks it who is main.
  const fleet = createFleetCache()
  // Delegation to the account's other machines. The identity is read each
  // time, since pairing can attach one after boot (`pairSession` below).
  const peer = createPeerClient({ identity: () => cloud?.identity ?? null, fleet })
  // This machine's read-only sockets on its workers, for the delegated turns
  // and the pages watching their chats (peer-socket-pool.ts). A worker the
  // fleet does not list at peerApi 2 or more, or any worker while this
  // machine is not main, gets no socket: the turns read on a timer instead.
  const peerSockets = createPeerSocketPool({
    endpoint: (machine) => peer.peerSocketEndpoint(machine),
    supports: async (machine) => {
      const known = await peer.fleet()
      if (known.unavailable) throw new Error(FLEET_UNAVAILABLE_ERROR)
      return known.targets.some((target) => target.subdomain === machine && (target.peerApi ?? 0) >= PEER_SOCKET_MIN_API)
    },
    log: (message) => console.warn(`${LOG_PREFIX} ${message}`),
  })
  // The pages here showing a chat that runs on a worker (peer-relay.ts).
  const relay = createPeerRelay({
    store,
    pool: peerSockets,
    appOrigin: async (machine) => (await fleet.get(cloud?.identity ?? null)).machines.find((each) => each.subdomain === machine)?.appOrigin,
    onChange: (chatId) => router.scheduleChatStateBroadcast(chatId),
  })
  const agent = new AgentCoordinator({
    store,
    toolGateway,
    peer,
    peerSockets,
    analytics,
    modelCache,
    codexManager,
    cursorManager: machine.cursorManager,
    grokManager: machine.grokManager,
    antigravityManager: machine.antigravityManager,
    piManager: machine.piManager,
    startClaudeSession: machine.startClaudeSession,
    probeClaudeModels: machine.probeClaudeModels,
    secrets: machine.secrets,
    disablePreconfiguredMcp: () => appSettings.getSnapshot().disablePreconfiguredMcp === true,
    onStateChange: (chatId?: string, options?: { immediate?: boolean }) => {
      if (chatId) {
        if (options?.immediate) {
          void router.broadcastChatStateImmediately(chatId)
          return
        }
        router.scheduleChatStateBroadcast(chatId)
        return
      }
      router.scheduleBroadcast()
    },
  })
  // The agents' side of chat management: sub-chats, their reports, schedules.
  // Its pushes go through `router`, which exists by the time anything can fire.
  // One set of chat actions for both callers: the router runs them for the
  // user, the orchestrator for an agent.
  const chatCommands = createChatCommands({
    store,
    agent,
    analytics,
    delegatorMode: () => appSettings.getSnapshot().delegatorMode !== false,
  })
  const orchestrator = new ChatOrchestrator({
    store,
    agent,
    commands: chatCommands,
    push: (change) => {
      void router.broadcastChatChange(change)
    },
    onError: (message) => console.warn(`${LOG_PREFIX} ${message}`),
    peer,
    secrets: () => agent.secrets,
  })
  // The other end of delegation: the chat tools this machine runs for the
  // account's main one.
  const handlePeerRequest = createPeerHandler({
    store,
    orchestrator,
    commands: chatCommands,
    identity: () => cloud?.identity ?? null,
    machineName: machineDisplayName,
    push: (change) => {
      void router.broadcastChatChange(change)
    },
    secrets: () => agent.secrets,
    // Main hears of a secret a chat here waits on over its socket, at once.
    onPull: (chatId) => router.pushPeerTurnState(chatId),
  })
  // A chat another machine started here can use that machine's secrets for
  // its sender: the handler is how one is asked for (`secret-chain.ts`).
  agent.secretChain.remote = handlePeerRequest.lender
  agent.orchestration = orchestrator
  agent.onChatSettled = (chatId) => orchestrator.handleChatSettled(chatId)
  agent.onChatStopped = (chatId) => orchestrator.handleChatStopped(chatId)
  const usageLimits = new UsageLimitsManager(path.join(store.dataDir, "usage-limits.json"), {
    fetchClaudeUsage: () => agent.fetchClaudeUsage(),
    fetchCodexRateLimits: () => agent.fetchCodexRateLimits(),
    fetchGrokUsage: () => agent.fetchGrokUsage(),
    fetchAntigravityUsage: () => agent.fetchAntigravityUsage(),
  })
  await usageLimits.initialize()
  agent.setClaudeRateLimitListener((info) => usageLimits.recordClaudeRateLimitPush(info))
  codexManager.setRateLimitsListener((snapshot) => usageLimits.recordCodexRateLimitPush(snapshot))

  const providerAuth = new ProviderAuthManager({
    ...createProcessAuthDeps(),
    readLlmProvider,
    writeLlmProvider,
    fetchLatestNpmVersion: fetchLatestPackageVersion,
    trackEvent: analytics.track.bind(analytics),
    onSignedIn: (service) => {
      // A fresh sign-in unlocks usage limits (claude/codex empty-state cards
      // flip from auth → usage) and the live Cursor/Codex model catalogs.
      void usageLimits.refresh({ force: true }).catch(() => undefined)
      if (service === "claude") {
        void agent.probeClaudeModelCatalog()
      }
      if (service === "cursor") {
        void agent.refreshCursorModelCatalog()
      }
      if (service === "grok") {
        void agent.refreshGrokModelCatalog()
      }
      if (service === "antigravity") {
        void agent.refreshAntigravityModelCatalog()
      }
      if (service === "codex") {
        void agent.refreshCodexModelCatalog()
      }
      if (service === "gh") {
        // Never let a cached "unauthenticated" repo list outlive the sign-in
        // (clone palette / home repos section fetch through this cache).
        clearGitHubRepoCache()
      }
    },
  })

  router = createWsRouter({
    diagnostics,
    store,
    diffStore,
    worktreeProbe,
    projectIcons,
    agent,
    chatCommands,
    terminals,
    portTunnels,
    keybindings,
    appSettings,
    analytics,
    usageLimits,
    llmProvider: {
      read: readLlmProvider,
      write: writeLlmProvider,
      validate: validateLlmProviderCredentials,
    },
    refreshDiscovery,
    refreshInstalledApps: () => {
      void refreshInstalledEditors(appSettings)
      void refreshInstalledTerminals(appSettings)
    },
    getDiscoveredProjects: () => discoveredProjects,
    machineDisplayName,
    updateManager,
    providerAuth,
    peerTurnState: handlePeerRequest.turnState,
    relay,
  })
  // Overlay the account's live model lists on the cached or static catalog
  // (no-op when the CLI is missing or logged out); broadcasts on change.
  void agent.refreshCursorModelCatalog()
  void agent.refreshCodexModelCatalog()
  void agent.refreshGrokModelCatalog()
  void agent.refreshAntigravityModelCatalog()
  // Claude's first probe waits for the login shell's PATH, which is where
  // `claude` is found; startClaudeModelRefresh keeps it current after that.
  const stopClaudeModelRefresh = agent.startClaudeModelRefresh({
    intervalMs: CLAUDE_MODEL_REFRESH_INTERVAL_MS,
    retryMs: CLAUDE_MODEL_RETRY_MS,
    ready: shellPathReady,
    log: process.env.KANNA_LOG_MODEL_REFRESH === "1"
      ? (outcome) => console.log(`${LOG_PREFIX} [claude-models] refresh: ${outcome}`)
      : undefined,
  })
  // Seed the pi provider's model picker from saved fave models before the
  // first snapshots go out.
  void readLlmProvider()
    .then((snapshot) => {
      if (applyPiFaveModels(snapshot.faveModels)) {
        return router.broadcastSnapshots()
      }
    })
    .catch(() => undefined)

  // Chat garbage collection, three tiers measured against the user's latest
  // chat activity: empty drafts are hard-deleted after 5 idle minutes, chats
  // 30+ days behind are auto-archived, and 90+ days behind are hard-deleted.
  const runPruneStaleEmptyChats = () => {
    void router.pruneStaleEmptyChats()
      .then((prunedChatIds) => {
        if (prunedChatIds.length > 0) {
          return router.broadcastSnapshots()
        }
      })
  }
  const runAutoArchiveStaleChats = () => {
    void router.autoArchiveStaleChats()
      .then((archivedChatIds) => {
        if (archivedChatIds.length > 0) {
          return router.broadcastSnapshots()
        }
      })
  }
  // Secrets held for drafts that were never sent (`SecretsService.stage`).
  const runSweepStagedSecrets = () => {
    void agent.sweepStagedSecrets().catch(() => {
      console.warn(`${LOG_PREFIX} could not clear the secrets of abandoned drafts`)
    })
  }
  const runDeleteStaleChats = () => {
    runSweepStagedSecrets()
    void router.deleteStaleChats()
      .then((deletedChatIds) => {
        if (deletedChatIds.length > 0) {
          return router.broadcastSnapshots()
        }
      })
  }

  // All three run once at startup — a long-idle instance gets cleaned
  // immediately, not minutes or hours later. Lifecycle order: prune empties,
  // hard-delete 90d+ (so they aren't pointlessly archived first), then
  // archive 30d+. One broadcast at the end covers all changes.
  const runStartupGc = async () => {
    const pruned = await router.pruneStaleEmptyChats().catch(() => [])
    const deleted = await router.deleteStaleChats().catch(() => [])
    const archived = await router.autoArchiveStaleChats().catch(() => [])
    if (pruned.length + deleted.length + archived.length > 0) {
      await router.broadcastSnapshots()
    }
  }
  await shellPathReady
  // After the shell path: an overdue schedule or a report held over from the
  // last run starts an agent straight away.
  orchestrator.start()
  // Chats that were mid-turn when Kanna last exited pick up where they left
  // off. Not awaited — each resume starts a harness process, and boot should
  // not wait on them; chained onto the GC sweep so a chat about to be archived
  // or deleted for staleness isn't resumed on its way out.
  runSweepStagedSecrets()
  void runStartupGc()
    .then(() => resumeInterruptedTurns({
      store,
      agent,
      onError: (chatId, error) => {
        console.warn(`${LOG_PREFIX} could not resume chat ${chatId} after restart:`, error)
      },
    }))
    .then(async (resumedChatIds) => {
      if (resumedChatIds.length > 0) {
        console.log(`${LOG_PREFIX} resumed ${resumedChatIds.length} chat(s) interrupted by the last shutdown`)
        await router.broadcastSnapshots()
      }
    })
    .catch((error) => {
      console.warn(`${LOG_PREFIX} resuming interrupted chats failed:`, error)
    })

  // Then keep sweeping for the lifetime of the (potentially months-long)
  // process: empties every minute, deletes daily, archives every 6 hours.
  const staleEmptyChatPruneInterval = setInterval(runPruneStaleEmptyChats, STALE_EMPTY_CHAT_PRUNE_INTERVAL_MS)
  const staleChatAutoArchiveInterval = setInterval(runAutoArchiveStaleChats, STALE_CHAT_AUTO_ARCHIVE_INTERVAL_MS)
  const staleChatDeleteInterval = setInterval(runDeleteStaleChats, STALE_CHAT_DELETE_INTERVAL_MS)
  worktreeProbe.start()
  projectIcons.start()
  // Claims recorded before base blobs never expire on their own, so a chat
  // whose work shipped months ago keeps returning to Relevant on someone
  // else's edit. Dating them is two git calls per affected chat and only
  // happens once, so it runs in the background rather than delaying boot.
  void backfillTouchedFileBases(store, { onProgress: (message) => console.log(message) })
    .then((result) => {
      if (result.chats > 0) void router.broadcastSidebar()
    })
    .catch((error) => {
      console.warn(`${LOG_PREFIX} touched-file backfill failed:`, error)
    })

  const distDir = options.clientDistDir ?? path.join(import.meta.dir, "..", "..", "dist", "client")

  const MAX_PORT_ATTEMPTS = 20
  let actualPort = port

  // One-click cloud setup: the sidebar asks for a claim URL, the user opens
  // it (or scans it) on any device, and pairing lands back here — credentials
  // to ~/.kanna/cloud.json and the tunnel up, without restarting kanna.
  const pairSession =
    options.allowCloudPairing && !cloud
      ? createPairSessionManager({
          machineName: machineDisplayName,
          log: (message) => console.log(`${LOG_PREFIX} ${message}`),
          warn: (message) => console.warn(`${LOG_PREFIX} ${message}`),
          onPaired: async (identity) => {
            await writeCloudIdentity(identity)
            const runtime = createCloudRuntime(identity)
            cloud = runtime
            selfPairedCloud = runtime
            runtime.start({
              // Byte-identical to the CLI's launch URL for a paired machine
              // (cli-runtime builds `http://localhost:<port>`; pairing is only
              // offered when we're bound to 127.0.0.1). The control plane
              // re-syncs the tunnel's remote ingress whenever the reported
              // local service changes, so a different spelling here would cost
              // a pointless Cloudflare round-trip on the next boot.
              localUrl: `http://localhost:${actualPort}`,
              log: (message) => console.log(`${LOG_PREFIX} ${message}`),
              warn: (message) => console.warn(`${LOG_PREFIX} ${message}`),
            })
          },
        })
      : null

  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt++) {
    try {
      server = Bun.serve<ClientState>({
        port: actualPort,
        hostname,
        // Bun's default is 10s, which reaps tunneled requests riding out a
        // Cloudflare edge blip (and coincides exactly with the tunnel
        // supervisor's self-ping timeout). 60s stays under Cloudflare's
        // ~100s origin read timeout so the edge gives up first.
        idleTimeout: 60,
        // Backstop: a request Bun idle-timed-out can leave its async fetch
        // handler rejecting later on a dead socket. Without this handler
        // that rejection escapes and can take the process down.
        error(err) {
          console.error(`${LOG_PREFIX} http handler error:`, err)
          return new Response("Internal server error", { status: 500 })
        },
        async fetch(req, serverInstance) {
          const url = new URL(req.url)
          const requestClass: CloudRequestClass = cloud
            ? classifyCloudRequest(req, cloud.identity.proxySecret)
            : "local"

          // Before any route, so a new one cannot be reached around it: the
          // Host and Origin rules that keep a web page on another site, or
          // one whose DNS name was pointed here, from driving this server.
          const refusal = checkRequest(req, {
            requestClass,
            hosts,
            appOrigin: cloud?.identity.appOrigin,
            tunnelHostUnknown: options.tunnelHostUnknown,
            trustProxy: options.trustProxy,
          })
          if (refusal) {
            logRefusal(refusal, allowedHostsFileDisplay)
            return withOriginAgentCluster(refusalResponse(refusal, url.pathname, allowedHostsFileDisplay))
          }

          // The proxy answers /__cloud/* itself and never forwards it; the
          // machine 404s the prefix explicitly so the client can
          // feature-detect cloud mode (the SPA fallback would otherwise
          // return index.html with a 200).
          if (url.pathname === CLOUD_BROWSER_PATH_PREFIX || url.pathname.startsWith(`${CLOUD_BROWSER_PATH_PREFIX}/`)) {
            return withOriginAgentCluster(Response.json({ error: "Not found" }, { status: 404 }))
          }

          // The peer tools answer for themselves, whatever the request's
          // class, and before any branch below can: an unserved path under
          // the prefix would otherwise reach `serveStatic` for a local or
          // proxied request and come back as index.html with a 200.
          if (url.pathname.startsWith(PEER_PATH_PREFIX)) {
            const caller = peerCallerOf(req, requestClass)
            if (caller) router.peerCallerSeen(caller)
            return withOriginAgentCluster(await handlePeerRequest(req, url, requestClass))
          }

          // The connect token's grant, once `allowCloudWsUpgrade` has spent
          // it: a token minted for the main machine opens a read-only socket
          // (peer-socket.ts), and the socket learns so from its data.
          let wsGrant: ConnectGrant | null = null
          const upgradeWebSocket = () => {
            const upgraded = serverInstance.upgrade(req, {
              data: {
                subscriptions: new Map(),
                snapshotSignatures: new Map(),
                ...(wsGrant?.peerCaller ? { peer: { caller: wsGrant.peerCaller, mintedAt: wsGrant.mintedAt } } : {}),
              },
            })
            return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 })
          }

          const allowCloudWsUpgrade = () => {
            if (cloud === null) return false
            wsGrant = isAllowedCloudWsUpgrade(req, {
              appOrigin: cloud.identity.appOrigin,
              validateToken: cloud.connectTokens.validate,
            })
            return wsGrant !== null
          }

          // Raw tunnel traffic (not through the kanna.sh proxy, not local):
          // expose only the public health check and the token-gated WS
          // upgrade. Everything else 404s so the rotating tunnel URL leaks no
          // surface.
          if (requestClass === "untrusted") {
            if (url.pathname === "/health") {
              return withOriginAgentCluster(Response.json({ ok: true, port: actualPort }))
            }
            if (url.pathname === "/ws") {
              if (allowCloudWsUpgrade()) {
                return withOriginAgentCluster(upgradeWebSocket())
              }
              return withOriginAgentCluster(new Response("Unauthorized", { status: 401 }))
            }
            return withOriginAgentCluster(new Response("Not found", { status: 404 }))
          }

          if (url.pathname === "/auth/status") {
            return withOriginAgentCluster(auth
              ? auth.handleStatus(req)
              : Response.json({ enabled: false, authenticated: true }))
          }

          if (url.pathname === "/auth/logout") {
            if (req.method !== "POST") {
              return withOriginAgentCluster(new Response(null, { status: 405, headers: { Allow: "POST" } }))
            }

            return withOriginAgentCluster(auth
              ? auth.handleLogout(req)
              : Response.json({ ok: true }))
          }

          // Proxied requests skip password auth: the kanna.sh proxy already
          // gated them by account session before forwarding.
          if (auth && requestClass !== "proxied") {
            if (url.pathname === "/auth/login") {
              if (req.method === "GET") {
                return withOriginAgentCluster(auth.redirectToApp(req))
              }
              if (req.method === "POST") {
                // Through a tunnel every request arrives from cloudflared on
                // loopback, and the visitor's address is the one it reports.
                const clientAddress = (options.trustProxy ? req.headers.get("cf-connecting-ip") : null)
                  ?? serverInstance.requestIP(req)?.address
                return withOriginAgentCluster(auth.handleLogin(req, "/", clientAddress))
              }
              return withOriginAgentCluster(new Response(null, { status: 405, headers: { Allow: "GET, POST" } }))
            }

            if (url.pathname === "/ws") {
              // A valid cloud connect token is an alternative WS credential
              // (minted through the proxied /api/cloud/ws-endpoint call).
              if (!allowCloudWsUpgrade()) {
                if (!auth.validateOrigin(req)) {
                  return withOriginAgentCluster(new Response("Forbidden", { status: 403 }))
                }
                if (!auth.isAuthenticated(req)) {
                  return withOriginAgentCluster(new Response("Unauthorized", { status: 401 }))
                }
              }
            } else if (url.pathname.startsWith("/api/") && !auth.isAuthenticated(req)) {
              return withOriginAgentCluster(Response.json({ error: "Unauthorized" }, { status: 401 }))
            }
          }

          if (url.pathname === "/ws") {
            return withOriginAgentCluster(upgradeWebSocket())
          }

          if (url.pathname === "/api/diagnostics/client") {
            if (req.method !== "POST") return new Response(null, { status: 405 })
            if (!req.headers.get("content-type")?.startsWith("application/json")) return new Response(null, { status: 415 })
            const reader = req.body?.getReader()
            if (!reader) return new Response(null, { status: 400 })
            let bytes = 0
            const chunks: Uint8Array[] = []
            try {
              while (true) {
                const { done, value } = await reader.read()
                if (done) break
                bytes += value.length
                if (bytes > 8192) {
                  await reader.cancel()
                  return new Response(null, { status: 413 })
                }
                chunks.push(value)
              }
              const summary = JSON.parse(Buffer.concat(chunks).toString("utf8"))
              diagnostics.mergeClientSummary(summary?.metrics, typeof summary?.clientId === "string" ? summary.clientId : undefined)
              return new Response(null, { status: 204 })
            } catch {
              return new Response(null, { status: 400 })
            } finally { reader.releaseLock() }
          }

          if (url.pathname === "/health") {
            // `instance` lets a second `kanna` invocation detect that this
            // data dir is already being served (single-instance guard). Only
            // exposed on local/proxied requests — the raw-tunnel /health
            // above stays minimal.
            return withOriginAgentCluster(Response.json({ ok: true, port: actualPort, instance: instanceFingerprint(store.dataDir) }))
          }

          if (url.pathname === CLOUD_PAIR_SESSION_PATH) {
            // Local requests only: claiming a machine is something you do at
            // the keyboard, never through the proxy or the raw tunnel.
            if (requestClass !== "local") {
              return withOriginAgentCluster(Response.json({ error: "Not found" }, { status: 404 }))
            }
            const respond = (snapshot: PairSessionSnapshot | { status: "unsupported" }) =>
              Response.json(snapshot, { headers: { "Cache-Control": "no-store" } })

            if (cloud) {
              return withOriginAgentCluster(respond({ status: "paired", appOrigin: cloud.identity.appOrigin }))
            }
            if (!pairSession) {
              return withOriginAgentCluster(respond({ status: "unsupported" }))
            }
            if (req.method === "POST") {
              return withOriginAgentCluster(respond(await pairSession.start()))
            }
            if (req.method === "GET") {
              return withOriginAgentCluster(respond(pairSession.status()))
            }
            return withOriginAgentCluster(new Response(null, { status: 405, headers: { Allow: "GET, POST" } }))
          }

          // The account's machines, asked for with this machine's own
          // credentials (see cloud/fleet.ts). Through the proxy the page asks
          // kanna.sh instead, but answering there too costs nothing.
          if (url.pathname === CLOUD_FLEET_PATH) {
            if (req.method !== "GET") {
              return withOriginAgentCluster(new Response(null, { status: 405, headers: { Allow: "GET" } }))
            }
            return withOriginAgentCluster(Response.json(await fleet.get(cloud?.identity ?? null), {
              headers: { "Cache-Control": "no-store" },
            }))
          }

          if (url.pathname === CLOUD_WS_ENDPOINT_PATH) {
            if (req.method !== "GET") {
              return withOriginAgentCluster(new Response(null, { status: 405, headers: { Allow: "GET" } }))
            }
            // Proxied requests get the machine's tunnel WS URL + a short-lived
            // token so the browser's WebSocket bypasses the proxy entirely.
            // Local requests get null → same-origin connect. The host is the
            // identity's, which a heartbeat can move (cloud/index.ts).
            if (cloud && requestClass === "proxied") {
              // kanna.sh asking for the main machine: a token for a
              // read-only socket, bound to that caller, which says so in the
              // answer. kanna.sh passes a token on only when it does.
              const peerCaller = peerCallerOf(req, requestClass)
              if (peerCaller) router.peerCallerSeen(peerCaller)
              const minted = cloud.connectTokens.mint(peerCaller ? { peerCaller } : undefined)
              const payload: CloudWsEndpointResponse = {
                wsUrl: `wss://${cloud.identity.tunnelHost}/ws`,
                connectToken: minted.token,
                expiresInMs: minted.expiresInMs,
                ...(peerCaller ? { peerCaller } : {}),
              }
              return withOriginAgentCluster(Response.json(payload, { headers: { "Cache-Control": "no-store" } }))
            }
            const payload: CloudWsEndpointResponse = { wsUrl: null }
            return withOriginAgentCluster(Response.json(payload, { headers: { "Cache-Control": "no-store" } }))
          }

          const uploadResponse = await handleProjectUpload(req, url, store)
          if (uploadResponse) {
            return withOriginAgentCluster(uploadResponse)
          }

          const transcribeResponse = await handleTranscribe(req, url, readLlmProvider)
          if (transcribeResponse) {
            return withOriginAgentCluster(transcribeResponse)
          }

          const deleteUploadResponse = await handleProjectUploadDelete(req, url, store)
          if (deleteUploadResponse) {
            return withOriginAgentCluster(deleteUploadResponse)
          }

          const attachmentContentResponse = await handleAttachmentContent(req, url, store)
          if (attachmentContentResponse) {
            return withOriginAgentCluster(attachmentContentResponse)
          }

          const visualizationHeightsResponse = await handleVisualizationHeights(req, url, store)
          if (visualizationHeightsResponse) {
            return withOriginAgentCluster(visualizationHeightsResponse)
          }

          const relayedFileResponse = await handleRelayedFile(req, url, relay)
          if (relayedFileResponse) {
            return withOriginAgentCluster(relayedFileResponse)
          }

          const transcriptMediaResponse = await handleTranscriptMediaContent(req, url, store)
          if (transcriptMediaResponse) {
            return withOriginAgentCluster(transcriptMediaResponse)
          }

          const projectIconResponse = await handleProjectIcon(req, url, store.dataDir)
          if (projectIconResponse) {
            return withOriginAgentCluster(projectIconResponse)
          }

          const projectFileContentResponse = await handleProjectFileContent(req, url, store)
          if (projectFileContentResponse) {
            return withOriginAgentCluster(projectFileContentResponse)
          }

          const chatWindowResponse = await handleChatWindow(req, url, { store, agent, appSettings, relay })
          if (chatWindowResponse) {
            return withOriginAgentCluster(chatWindowResponse)
          }

          return withOriginAgentCluster(serveStatic(distDir, url.pathname))
        },
        websocket: {
          // Negotiated per connection: browsers opt in and get 8-12x smaller
          // snapshots over the tunnel; the iOS app's URLSession never offers
          // it and keeps raw frames. The router compresses only frames worth
          // it (see `send` in ws-router.ts), so localhost pays close to nothing.
          //
          // Server-to-client only. With decompression on, in any mode, Safari
          // never settled the socket while Chrome was fine: Bun cannot inflate
          // the frames WebKit sends (the handshake was not the problem; the
          // "dedicated" reply is a bare `permessage-deflate` and Safari still
          // failed). Client frames are commands and pings, a few hundred
          // bytes, so nothing is lost by taking them raw. "dedicated" rather
          // than the shared compressor: one deflate context per socket, a few
          // hundred KB each, and a reply Safari accepts.
          perMessageDeflate: { compress: "dedicated", decompress: "disable" },
          open(ws) {
            router.handleOpen(ws)
          },
          message(ws, raw) {
            void router.handleMessage(ws, raw).catch(error => {
              diagnostics.record("socket_handler_errors")
              console.error("[ws-router] Handler failed:", error instanceof Error ? error.message : String(error))
            })
          },
          close(ws) {
            router.handleClose(ws)
          },
        },
      })
      break
    } catch (err: unknown) {
      const isAddrInUse =
        err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "EADDRINUSE"
      if (!isAddrInUse || strictPort || attempt === MAX_PORT_ATTEMPTS - 1) {
        throw err
      }
      console.log(`Port ${actualPort} is in use, trying ${actualPort + 1}...`)
      actualPort++
    }
  }

  analytics.trackLaunch({
    port: actualPort,
    host: hostname,
    openBrowser: options.openBrowser ?? true,
    share: options.share ?? false,
    password: options.password ?? null,
    strictPort,
    cloud: Boolean(options.cloud),
  })

  diagnostics.start(() => ({
    ...store.getResourceCounts(),
    ...router.getResourceCounts(),
    ...agent.getResourceCounts(),
    ...terminals.getResourceCounts(),
    ...diffStore.getResourceCounts(),
  }))

  const shutdown = async () => {
    pairSession?.stop()
    // A runtime handed in by the CLI is stopped by the CLI; one this process
    // attached at pair time is ours to take down.
    await selfPairedCloud?.stop()
    clearInterval(staleEmptyChatPruneInterval)
    clearInterval(staleChatAutoArchiveInterval)
    clearInterval(staleChatDeleteInterval)
    stopClaudeModelRefresh()
    worktreeProbe.stop()
    projectIcons.stop()
    // Cancels every in-flight turn *and* marks its chat, so the next boot
    // restarts the work instead of leaving it interrupted (see resume-turns.ts).
    orchestrator.dispose()
    try { await agent.interruptForShutdown() } finally { agent.dispose() }
    toolGateway.close()
    relay.dispose()
    peerSockets.dispose()
    router.dispose()
    providerAuth.dispose()
    usageLimits.dispose()
    appSettings.dispose()
    keybindings.dispose()
    // Waits for shells that were sent SIGHUP to exit (or be killed after the
    // grace period), so none outlive the process.exit() that follows.
    await terminals.closeAll()
    portTunnels.stopAll()
    await store.compact()
    await diagnostics.stop()
    server.stop(true)
  }

  return {
    port: actualPort,
    store,
    diffStore,
    updateManager,
    analytics,
    stop: shutdown,
    /** A share tunnel's public hostname, known only once the tunnel is up. */
    allowHost: (name: string) => hosts.add(name),
    /** For the single-instance lock's status (instance-socket.ts), which the
     *  Mac app's quit dialog shows. */
    state: () => ({ runningChats: agent.activeTurns.size, cloud: Boolean(options.cloud ?? selfPairedCloud) }),
  }
}

function describeUploadError(error: unknown) {
  if (!(error instanceof Error)) {
    return String(error)
  }
  const cause = error.cause === undefined ? "" : `\ncause: ${String(error.cause)}`
  return `${error.name}: ${error.message}${cause}\n${error.stack ?? "(no stack)"}`
}

async function handleProjectUpload(req: Request, url: URL, store: EventStore) {
  if (req.method !== "POST") {
    return null
  }

  const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/uploads$/)
  if (!match) {
    return null
  }

  const project = store.getProject(match[1])
  if (!project) {
    return Response.json({ error: "Project not found" }, { status: 404 })
  }

  // Parsing is its own failure mode, so it gets its own report. A drag-sourced
  // File on iOS is backed by a temporary drag-session file. If the system
  // releases it before the client reads it, Safari sends a multipart header
  // with an empty body (Content-Length: 0) and parsing throws here. The
  // client copies dropped files into memory during the drop event to avoid
  // this; see src/client/lib/snapshotDroppedFiles.ts.
  let formData: FormData
  try {
    formData = await req.formData()
  } catch (error) {
    return Response.json({
      error: "The server could not read the upload request body.",
      stage: "parse-form-data",
      detail: describeUploadError(error),
      contentType: req.headers.get("content-type"),
      contentLength: req.headers.get("content-length"),
    }, { status: 400 })
  }

  const files = formData
    .getAll("files")
    .filter((value): value is File => value instanceof File)

  if (files.length === 0) {
    return Response.json({
      error: "No files uploaded",
      stage: "read-files",
      detail: `The request parsed, but it carried no file parts.\nform fields: ${[...new Set(formData.keys())].join(", ") || "(none)"}`,
      contentLength: req.headers.get("content-length"),
    }, { status: 400 })
  }

  // The client reports each file's size before sending it. A shortfall here
  // means the body was truncated in transit, which the parser cannot see.
  const clientSizes = formData.getAll("clientFileSizes")
  if (clientSizes.length === files.length) {
    const truncated = files
      .map((file, index) => ({ file, expected: Number(clientSizes[index]) }))
      .filter((entry) => Number.isFinite(entry.expected) && entry.expected !== entry.file.size)
    if (truncated.length > 0) {
      return Response.json({
        error: "The uploaded file arrived incomplete.",
        stage: "size-mismatch",
        detail: truncated
          .map((entry) => `${entry.file.name}: client sent ${entry.expected} bytes, server received ${entry.file.size} bytes`)
          .join("\n"),
        contentLength: req.headers.get("content-length"),
      }, { status: 400 })
    }
  }

  if (files.length > MAX_UPLOAD_FILES) {
    return Response.json({ error: `You can upload up to ${MAX_UPLOAD_FILES} files at a time.` }, { status: 400 })
  }

  for (const file of files) {
    if (file.size > MAX_UPLOAD_SIZE_BYTES) {
      return Response.json(
        { error: `File "${file.name}" exceeds the ${Math.floor(MAX_UPLOAD_SIZE_BYTES / (1024 * 1024))} MB limit.` },
        { status: 413 }
      )
    }
  }

  try {
    const attachments = await persistUploadedFiles({
      projectId: project.id,
      localPath: project.localPath,
      files,
    })
    return Response.json({ attachments })
  } catch (error) {
    console.error("[uploads] Upload failed:", error)
    return Response.json({
      error: "The server could not save the uploaded files.",
      stage: "persist",
      detail: describeUploadError(error),
      files: files.map((file) => ({ name: file.name, size: file.size, type: file.type })),
    }, { status: 500 })
  }
}

async function handleAttachmentContent(req: Request, url: URL, store: EventStore) {
  const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/uploads\/([^/]+)\/content$/)
  if (!match) {
    return null
  }

  if (req.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: {
        Allow: "GET",
      },
    })
  }

  const project = store.getProject(match[1])
  if (!project) {
    return Response.json({ error: "Project not found" }, { status: 404 })
  }

  const storedName = decodeURIComponent(match[2])
  if (!storedName || storedName.includes("/") || storedName.includes("\\") || storedName === "." || storedName === "..") {
    return Response.json({ error: "Invalid attachment path" }, { status: 400 })
  }

  const filePath = path.join(getProjectUploadDir(project.localPath), storedName)
  const file = Bun.file(filePath)
  try {
    const info = await stat(filePath)
    if (!info.isFile()) {
      return Response.json({ error: "Attachment not found" }, { status: 404 })
    }
  } catch {
    return Response.json({ error: "Attachment not found" }, { status: 404 })
  }

  // A zip's listing or one of its text files, past the same checks.
  const zipResponse = await zipPreviewResponse(url, filePath)
  if (zipResponse) return zipResponse

  return new Response(file, {
    headers: servedFileHeaders(inferAttachmentContentType(storedName, file.type)),
  })
}

/**
 * Images the store moved out of tool results (`transcript-media.ts`). The
 * name embeds the entry id and never changes, so the browser may cache it
 * for as long as it likes.
 */
async function handleTranscriptMediaContent(req: Request, url: URL, store: EventStore) {
  const match = url.pathname.match(/^\/api\/chats\/([^/]+)\/media\/([^/]+)$/)
  if (!match) {
    return null
  }

  if (req.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET" } })
  }

  const filePath = store.resolveTranscriptMediaPath(url.pathname)
  if (!filePath) {
    return Response.json({ error: "Media not found" }, { status: 404 })
  }

  const file = Bun.file(filePath)
  try {
    const info = await stat(filePath)
    if (!info.isFile()) {
      return Response.json({ error: "Media not found" }, { status: 404 })
    }
  } catch {
    return Response.json({ error: "Media not found" }, { status: 404 })
  }

  // A zip's listing or one of its text files, past the same checks.
  const zipResponse = await zipPreviewResponse(url, filePath)
  if (zipResponse) return zipResponse

  // PDFs show inline too: the viewer draws one in an iframe, and with the
  // download headers that iframe stayed empty. Uploads serve PDFs the same way.
  return new Response(file, {
    headers: { ...transcriptMediaHeaders(file.type), "Cache-Control": "private, max-age=31536000, immutable" },
  })
}

/**
 * A project's stored icon (`project-icons.ts`). The name carries a hash of
 * the source file's path, size and time, so a changed icon is a new URL and
 * this one never changes.
 */
async function handleProjectIcon(req: Request, url: URL, dataDir: string) {
  if (!url.pathname.startsWith(PROJECT_ICON_URL_PREFIX)) {
    return null
  }

  if (req.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET" } })
  }

  const filePath = resolveProjectIconPath(dataDir, url.pathname)
  const file = filePath ? Bun.file(filePath) : null
  if (!file || !(await file.exists())) {
    return Response.json({ error: "Icon not found" }, { status: 404 })
  }

  return new Response(file, {
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      // An SVG is a copy of a file from the project. Drawn by an <img> it
      // can't run script; opened in a tab of its own it could, so it is
      // sandboxed there.
      "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      "Cache-Control": "private, max-age=31536000, immutable",
    },
  })
}

async function handleProjectFileContent(req: Request, url: URL, store: EventStore) {
  const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/files\/([^/]+)\/content$/)
  if (!match) {
    return null
  }

  if (req.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: {
        Allow: "GET",
      },
    })
  }

  const project = store.getProject(match[1])
  if (!project) {
    return Response.json({ error: "Project not found" }, { status: 404 })
  }

  let resolved: Awaited<ReturnType<typeof resolveProjectFile>>
  try {
    resolved = await resolveProjectFile(project.localPath, decodeURIComponent(match[2]))
  } catch (error) {
    if (!(error instanceof PeerFileError)) throw error
    return Response.json({ error: error.message }, { status: error.status })
  }
  const { filePath, relativePath } = resolved
  const file = Bun.file(filePath)

  return new Response(file, {
    headers: servedFileHeaders(inferProjectFileContentType(relativePath, file.type)),
  })
}

async function handleProjectUploadDelete(req: Request, url: URL, store: EventStore) {
  if (req.method !== "DELETE") {
    return null
  }

  const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/uploads\/([^/]+)$/)
  if (!match) {
    return null
  }

  const project = store.getProject(match[1])
  if (!project) {
    return Response.json({ error: "Project not found" }, { status: 404 })
  }

  const storedName = decodeURIComponent(match[2])
  if (!storedName || storedName.includes("/") || storedName.includes("\\") || storedName === "." || storedName === "..") {
    return Response.json({ error: "Invalid attachment path" }, { status: 400 })
  }

  const deleted = await deleteProjectUpload({
    localPath: project.localPath,
    storedName,
  })

  return Response.json({ ok: deleted })
}

async function serveStatic(distDir: string, pathname: string) {
  const requestedPath = pathname === "/" ? "/index.html" : pathname
  const filePath = path.join(distDir, requestedPath)
  const indexPath = path.join(distDir, "index.html")

  const file = Bun.file(filePath)
  if (await file.exists()) {
    return new Response(file, {
      headers: getStaticHeaders(requestedPath),
    })
  }

  const indexFile = Bun.file(indexPath)
  if (await indexFile.exists()) {
    return new Response(indexFile, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    })
  }

  return new Response(
    `${APP_NAME} client bundle not found. Run \`bun run build\` inside workbench/ first.`,
    { status: 503 }
  )
}

function getStaticHeaders(requestedPath: string) {
  if (requestedPath.endsWith(".html")) {
    return {
      "Cache-Control": "no-store",
    }
  }

  // Vite emits content-hashed filenames under /assets/ — safe to cache
  // forever. Matters most in cloud mode, where every uncached asset request
  // pays proxy + D1 + tunnel latency on top of the local read.
  if (requestedPath.startsWith("/assets/")) {
    return {
      "Cache-Control": "public, max-age=31536000, immutable",
    }
  }

  return undefined
}

/** A DNS label, as kanna.sh's subdomains are. */
const PEER_CALLER = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * The main machine kanna.sh names on a request it sent, or null. Believed
 * only beside the proxy secret and with no Origin: kanna.sh's own requests
 * carry none, and the browser proxy strips the header from a page's.
 */
function peerCallerOf(req: Request, requestClass: CloudRequestClass) {
  if (requestClass !== "proxied" || req.headers.get("origin") !== null) return null
  const caller = req.headers.get(PEER_CALLER_HEADER)?.trim().toLowerCase() ?? ""
  return PEER_CALLER.test(caller) ? caller : null
}
