import type { ReplyFile } from "./reply-files"
import type { TerminalPreset } from "./terminal-presets"
import type { AttachedSecret, RequestSecretsInput, RequestSecretsToolResult } from "./secrets"

export type { TerminalPreset }
export const STORE_VERSION = 2 as const
export const PROTOCOL_VERSION = 1 as const

export type AgentProvider = "claude" | "codex" | "cursor" | "grok" | "antigravity" | "pi"
export type LlmProviderKind = "openai" | "openrouter" | "custom"
export type AppThemePreference = "light" | "dark" | "system"
export type ChatSoundPreference = "never" | "unfocused" | "always"
/** Same gates as the chime, applied to system notifications. Off by default: it needs a permission prompt. */
export type ChatBrowserNotificationPreference = ChatSoundPreference
export type ChatSoundId = "blow" | "bottle" | "frog" | "funk" | "glass" | "ping" | "pop" | "purr" | "tink"
export type DefaultProviderPreference = "last_used" | AgentProvider
/**
 * What pressing Enter does while a turn is running: hold the message until the
 * turn ends, or interrupt and deliver it now. The modifier (⌘/Ctrl+Enter) always
 * does the other one, so either is one keystroke away whatever the default.
 */
export type SubmitWhileRunning = "queue" | "steer"
/**
 * Whose open/closed state a pane beside the chat follows: each chat keeps its
 * own, or every chat in a project shares one.
 */
export type PaneVisibilityScope = "chat" | "project"
export type EditorPreset = "cursor" | "vscode" | "zed" | "xcode" | "windsurf" | "custom"
export const DEFAULT_OPENAI_SDK_MODEL = "gpt-5.4-mini"
export const DEFAULT_OPENROUTER_SDK_MODEL = "moonshotai/kimi-k2.5:nitro"

/** `secret` is a reference to a secret the user attached: its name or description, never its value. */
export type AttachmentKind = "image" | "file" | "secret"
export type StandaloneTranscriptAttachmentMode = "metadata" | "bundle"
export type StandaloneTranscriptTheme = "light" | "dark"

export interface SkillSearchResult {
  id: string
  skillId: string
  name: string
  installs: number
  source: string
}

export interface SkillSearchSnapshot {
  query: string
  searchType: string
  skills: SkillSearchResult[]
  count: number
  duration_ms: number
}

export interface SkillInstallResult {
  source: string
  skillId: string
  command: string[]
  cwd: string
  stdout: string
  stderr: string
}

export interface SkillUninstallResult {
  skillId: string
  command: string[]
  cwd: string
  stdout: string
  stderr: string
}

export interface InstalledSkillSummary {
  name: string
  source: string
  sourceType: string
  sourceUrl: string
  skillPath?: string
  installedAt: string
  updatedAt: string
  pluginName?: string
}

export interface InstalledSkillsSnapshot {
  lockFilePath: string
  skills: InstalledSkillSummary[]
}

/**
 * A skill found in one of the user-level ("global") skill roots, attributed to
 * the harnesses that read that root:
 *   ~/.agents/skills — codex, cursor, grok, antigravity, pi
 *   ~/.claude/skills — claude
 *   ~/.cursor/skills — cursor
 *   ~/.grok/skills   — grok
 *   ~/.gemini/config/skills — antigravity
 *   ~/.codex/skills  — codex (deprecated root, still scanned by codex)
 * The same name in multiple roots merges into one entry with the provider union.
 */
export interface GlobalSkillSummary {
  name: string
  description: string
  /** Harnesses that can invoke this skill (ordered claude, codex, cursor, grok, antigravity, pi). */
  providers: AgentProvider[]
  /** Absolute SKILL.md paths where the skill was found (one per root). */
  paths: string[]
  /** skills-CLI lock file source (owner/repo) when the skill was installed via the marketplace. */
  source?: string
}

export interface GlobalSkillsSnapshot {
  skills: GlobalSkillSummary[]
}

/**
 * A user-invocable skill/command surfaced by a harness, normalized across
 * providers for the composer's "/" menu:
 *   - claude: built-in commands, .claude/commands, .claude/skills, plugins
 *   - codex:  agent skills (skills/list)
 *   - cursor: SKILL.md dirs scanned from disk (no enumeration protocol)
 *   - grok:   grok inspect --json, falling back to ~/.grok/skills + .agents
 *   - antigravity: the commands its last session announced, falling back to .agents
 *   - pi:     prompt templates + skills from the resource loader
 */
export type HarnessSkillSource = "builtin" | "command" | "skill" | "plugin" | "extension"

export interface HarnessSkill {
  /** Invoked as `/name` (already namespaced, e.g. "skill:foo" for pi skills, "plugin:cmd" for claude plugins). */
  name: string
  description: string
  argumentHint?: string
  source: HarnessSkillSource
  /** Absolute path to the backing SKILL.md / command markdown, when one exists. */
  path?: string
}

export interface ChatSkillsSnapshot {
  provider: AgentProvider
  skills: HarnessSkill[]
  /** "live" = enumerated from the running harness; "filesystem" = Kanna's own disk scan (cold start / fallback). */
  origin: "live" | "filesystem"
}

export interface ChatAttachment {
  id: string
  kind: AttachmentKind
  displayName: string
  absolutePath: string
  relativePath: string
  contentUrl: string
  mimeType: string
  size: number
  /** Only on a `secret`, whose paths and URL are empty: there is no file. */
  secret?: AttachedSecret
}

export interface StandaloneTranscriptBundle {
  /** Source Kanna origin for recognizing absolute chat references in exports. */
  sourceOrigin?: string
  version: 1
  chatId: string
  title: string
  localPath: string
  exportedAt: string
  viewerVersion: string
  theme: StandaloneTranscriptTheme
  attachmentMode: StandaloneTranscriptAttachmentMode
  messages: TranscriptEntry[]
}

export interface StandaloneTranscriptExportResult {
  ok: true
  outputDir: string
  indexHtmlPath: string
  transcriptJsonPath: string
  attachmentMode: StandaloneTranscriptAttachmentMode
  totalAttachmentCount: number
  bundledAttachmentCount: number
  shareSlug: string
  shareUrl: string
  uploadedFileCount: number
}

export interface StandaloneTranscriptExportFailureResult {
  ok: false
  error: string
  outputDir: string
  transcriptJsonPath: string
  transcriptFileName: string
  transcriptJson: string
  shareSlug: string
  shareUrl: string
}

export type StandaloneTranscriptExportCommandResult =
  | StandaloneTranscriptExportResult
  | StandaloneTranscriptExportFailureResult

/**
 * Who sent a message, when it was not typed into the composer. Absent means
 * the user. Carried from the queue onto the transcript's `user_prompt`, so a
 * client can show an agent's message as something other than the user's own.
 */
export type MessageSource =
  /** Another chat's agent sent it (`send_message`, or the first message of a chat it created). */
  | { kind: "agent"; chatId: string }
  /** Sub-chats reporting their results to the chat that started them. */
  | { kind: "report"; chatIds: string[] }
  /** A schedule fired. */
  | { kind: "schedule"; scheduleId: string }

export interface QueuedChatMessage {
  id: string
  content: string
  attachments: ChatAttachment[]
  createdAt: number
  provider?: AgentProvider
  model?: string
  modelOptions?: ModelOptions
  /** Kept from the sender so a queued message runs with the effort it was sent with. */
  effort?: string
  planMode?: boolean
  autoPlan?: boolean
  source?: MessageSource
}

/** When a schedule sends its message. Wall-clock times are in the server's time zone. */
export type ScheduleTrigger =
  | { kind: "once"; at: number }
  | { kind: "interval"; everyMs: number }
  /** `weekdays` uses 0 for Sunday. Omitted means every day. */
  | { kind: "daily"; timeOfDay: string; weekdays?: number[] }

/**
 * A stored trigger that sends a message later: into an existing chat, or into
 * a new chat it creates for each run.
 */
export interface ChatSchedule {
  id: string
  name: string
  content: string
  /**
   * `delegator` on a new chat target: what each chat it makes is. The agent
   * that made the schedule chose it; absent on schedules from before it was
   * asked, whose chats follow Delegator mode.
   */
  target: { kind: "chat"; chatId: string } | { kind: "new_chat"; projectId: string; delegator?: boolean }
  trigger: ScheduleTrigger
  provider?: AgentProvider
  model?: string
  effort?: string
  planMode?: boolean
  enabled: boolean
  createdAt: number
  updatedAt: number
  /** The chat whose agent created it. Absent when a user did. */
  createdByChatId?: string
  /**
   * Set when a sub-chat scheduled this for itself in a turn its parent was
   * owed a report for. Every run in a sub-chat is reported to its parent;
   * this one is more of the work the parent asked for, so the parent waits
   * on it as on the rest of that work. Another schedule's run only wakes
   * the parent (`ChatRecord.reportScheduleId` on the server).
   */
  reportsToParent?: true
  /** Null once nothing is left to run: a one-shot that fired, or `maxRuns` reached. */
  nextRunAt: number | null
  lastRunAt?: number
  /** The chat the last run went to. For a `new_chat` target, the chat it created. */
  lastRunChatId?: string
  runCount: number
  maxRuns?: number
  /** The latest runs, oldest first. Capped, so a schedule that fires for months stays small. */
  runs?: ScheduleRun[]
}

export interface ScheduleRun {
  at: number
  /** `skipped`: the previous run was still going. `failed`: the message could not be sent. */
  outcome: "sent" | "skipped" | "failed"
  /** The chat the message went to, when it was sent. */
  chatId?: string
}

export interface ProviderModelOption {
  id: string
  label: string
  supportsEffort: boolean
  aliases?: readonly string[]
  supportedReasoningEfforts?: readonly CodexReasoningEffortOption[]
  defaultReasoningEffort?: CodexReasoningEffort
  supportsFastMode?: boolean
  /** The model's context window in tokens. Drives the input-footer meter. */
  contextWindowTokens?: number
  /**
   * Appended to the model id when spawning, for a family whose 1M window is
   * opt-in on the wire ("opus" → "opus[1m]"). See resolveClaudeApiModelId.
   */
  apiModelSuffix?: string
  supportsMaxReasoningEffort?: boolean
}

export interface ProviderEffortOption {
  id: string
  label: string
  description?: string
}

// The known efforts are listed for autocomplete only. The real set per model
// comes from the app-server at runtime (`model/list` → applyCodexModels), so
// any non-empty string is a valid effort and the model's own list decides.
export type CodexReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | (string & {})

export interface CodexReasoningEffortOption extends ProviderEffortOption {
  id: CodexReasoningEffort
}

/**
 * Efforts from lightest to heaviest. When a persisted effort is not in a
 * model's list, normalizeCodexReasoningEffort snaps it to the nearest one
 * here (ties go lighter): "minimal" → "low", "ultra" → "max".
 */
export const CODEX_REASONING_EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const

const CODEX_REASONING_EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
}

/** Picker label for an effort id the app-server reports ("xhigh" → "Extra High"). */
export function codexReasoningEffortLabel(effort: string): string {
  return CODEX_REASONING_EFFORT_LABELS[effort] ?? titleCaseWord(effort)
}

export const CLAUDE_REASONING_OPTIONS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "max", label: "Max" },
] as const satisfies readonly ProviderEffortOption[]

export const CODEX_REASONING_OPTIONS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
  { id: "max", label: "Max" },
  {
    id: "ultra",
    label: "Ultra",
    description: "Delegates to subagents more",
  },
] as const satisfies readonly CodexReasoningEffortOption[]

// Pi's standardized thinking levels (mapped by pi-ai to each provider's native
// reasoning parameter — for OpenRouter that's `reasoning: { effort }`).
export const PI_REASONING_OPTIONS = [
  { id: "off", label: "Off" },
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
] as const satisfies readonly ProviderEffortOption[]

export const GROK_REASONING_OPTIONS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
] as const satisfies readonly ProviderEffortOption[]

// Static fallback. Each Antigravity model has its own thinking levels, read
// from `agy models` at runtime (applyAntigravityModels), so like Codex any
// non-empty string is a valid effort and the model's own list decides.
export const ANTIGRAVITY_REASONING_OPTIONS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
] as const satisfies readonly ProviderEffortOption[]

export type PiReasoningEffort = (typeof PI_REASONING_OPTIONS)[number]["id"]
export type GrokReasoningEffort = (typeof GROK_REASONING_OPTIONS)[number]["id"]
export type AntigravityReasoningEffort = "low" | "medium" | "high" | "xhigh" | (string & {})

export type ClaudeReasoningEffort = (typeof CLAUDE_REASONING_OPTIONS)[number]["id"]
export type ServiceTier = "fast"

export interface ClaudeModelOptions {
  reasoningEffort: ClaudeReasoningEffort
  fastMode: boolean
}

export interface CodexModelOptions {
  reasoningEffort: CodexReasoningEffort
  fastMode: boolean
}

export interface CursorModelOptions {
  fastMode: boolean
}

export interface PiModelOptions {
  reasoningEffort: PiReasoningEffort
}

export interface GrokModelOptions {
  reasoningEffort: GrokReasoningEffort
}

export interface AntigravityModelOptions {
  reasoningEffort: AntigravityReasoningEffort
}

export interface ProviderModelOptionsByProvider {
  claude: ClaudeModelOptions
  codex: CodexModelOptions
  cursor: CursorModelOptions
  grok: GrokModelOptions
  antigravity: AntigravityModelOptions
  pi: PiModelOptions
}

export interface ProviderPreference<TModelOptions> {
  model: string
  modelOptions: TModelOptions
  planMode: boolean
  /**
   * "Auto Plan": leave the EnterPlanMode tool in the harness's toolset so the
   * agent may decide on its own to plan first. Orthogonal to {@link planMode},
   * which forces the session to *start* in plan mode. Claude-only — every
   * other provider normalizes this to false (see provider-preferences.ts).
   */
  autoPlan: boolean
}

/**
 * The user-facing three-way mode, derived from the (planMode, autoPlan) pair.
 * Kept as a derived value rather than a stored field so the two server-side
 * concerns stay independent: planMode maps to the SDK's permissionMode (
 * swappable at runtime), autoPlan maps to the session's tool allowlist (fixed
 * at session creation).
 */
export type ChatMode = "full-access" | "plan" | "auto-plan"

export function chatModeFromFlags(planMode: boolean, autoPlan: boolean): ChatMode {
  // planMode wins: a user who explicitly asked to start in plan mode sees
  // "Plan Mode" even while autoPlan is held underneath.
  return planMode ? "plan" : autoPlan ? "auto-plan" : "full-access"
}

export function chatModeToFlags(
  mode: ChatMode,
  currentAutoPlan: boolean
): { planMode: boolean; autoPlan: boolean } {
  switch (mode) {
    case "plan":
      // Preserve autoPlan so approving a plan (which clears planMode) returns
      // an Auto Plan user to Auto Plan rather than dropping them to Full Access.
      return { planMode: true, autoPlan: currentAutoPlan }
    case "auto-plan":
      return { planMode: false, autoPlan: true }
    case "full-access":
      return { planMode: false, autoPlan: false }
  }
}

export type ChatProviderPreferences = {
  claude: ProviderPreference<ClaudeModelOptions>
  codex: ProviderPreference<CodexModelOptions>
  cursor: ProviderPreference<CursorModelOptions>
  grok: ProviderPreference<GrokModelOptions>
  antigravity: ProviderPreference<AntigravityModelOptions>
  pi: ProviderPreference<PiModelOptions>
}

export type ModelOptions = Partial<{
  [K in AgentProvider]: Partial<ProviderModelOptionsByProvider[K]>
}>

export const DEFAULT_CLAUDE_MODEL_OPTIONS = {
  reasoningEffort: "high",
  fastMode: false,
} as const satisfies ClaudeModelOptions

export const DEFAULT_CODEX_MODEL_OPTIONS = {
  reasoningEffort: "medium",
  fastMode: false,
} as const satisfies CodexModelOptions

export const DEFAULT_CURSOR_MODEL_OPTIONS = {
  fastMode: false,
} as const satisfies CursorModelOptions

export const DEFAULT_PI_MODEL = "~anthropic/claude-fable-latest"
export const DEFAULT_GROK_MODEL = "grok-4.6"
export const DEFAULT_ANTIGRAVITY_MODEL = "gemini-4-neon"

export const DEFAULT_PI_MODEL_OPTIONS = {
  reasoningEffort: "medium",
} as const satisfies PiModelOptions

export const DEFAULT_GROK_MODEL_OPTIONS = {
  reasoningEffort: "high",
} as const satisfies GrokModelOptions

export const DEFAULT_ANTIGRAVITY_MODEL_OPTIONS = {
  reasoningEffort: "high",
} as const satisfies AntigravityModelOptions

export function isClaudeReasoningEffort(value: unknown): value is ClaudeReasoningEffort {
  return CLAUDE_REASONING_OPTIONS.some((option) => option.id === value)
}

export function isPiReasoningEffort(value: unknown): value is PiReasoningEffort {
  return PI_REASONING_OPTIONS.some((option) => option.id === value)
}

export function normalizePiReasoningEffort(effort?: unknown): PiReasoningEffort {
  return isPiReasoningEffort(effort) ? effort : DEFAULT_PI_MODEL_OPTIONS.reasoningEffort
}

export function isGrokReasoningEffort(value: unknown): value is GrokReasoningEffort {
  return GROK_REASONING_OPTIONS.some((option) => option.id === value)
}

export function normalizeGrokReasoningEffort(effort?: unknown): GrokReasoningEffort {
  return isGrokReasoningEffort(effort) ? effort : DEFAULT_GROK_MODEL_OPTIONS.reasoningEffort
}

export function normalizeGrokModelId(modelId?: unknown, fallbackModelId = DEFAULT_GROK_MODEL): string {
  const trimmed = typeof modelId === "string" ? modelId.trim() : ""
  return trimmed || fallbackModelId
}

// The real list comes from `agy models` at runtime, so unknown ids pass through.
export function normalizeAntigravityModelId(modelId?: unknown, fallbackModelId = DEFAULT_ANTIGRAVITY_MODEL): string {
  const trimmed = typeof modelId === "string" ? modelId.trim() : ""
  return trimmed || fallbackModelId
}

// Pi accepts any OpenRouter model id verbatim — unlike the other providers there
// is no catalog clamp, the catalog entries are just suggestions.
export function normalizePiModelId(modelId?: unknown, fallbackModelId = DEFAULT_PI_MODEL): string {
  const trimmed = typeof modelId === "string" ? modelId.trim() : ""
  return trimmed || fallbackModelId
}

// Any non-empty string: the model's live effort list is the real gate (see
// normalizeCodexReasoningEffort), so a new effort the app-server reports is
// never rejected before it reaches that check.
export function isCodexReasoningEffort(value: unknown): value is CodexReasoningEffort {
  return typeof value === "string" && value.trim().length > 0
}

const LEGACY_CODEX_REASONING_OPTIONS = [
  { id: "minimal", label: "Minimal" },
  ...CODEX_REASONING_OPTIONS.filter((option) => option.id !== "max" && option.id !== "ultra"),
] as const satisfies readonly ProviderEffortOption[]

const GPT_5_6_REASONING_OPTIONS = [...CODEX_REASONING_OPTIONS]
const GPT_5_6_LUNA_REASONING_OPTIONS = CODEX_REASONING_OPTIONS.filter((option) => option.id !== "ultra")

/** Catalog fields for a family that runs at 1M through the "[1m]" model id. */
export const CLAUDE_1M_CONTEXT = { contextWindowTokens: 1_000_000, apiModelSuffix: "[1m]" } as const

function titleCaseWord(value: string) {
  return value.length === 0 ? value : `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`
}

export function deriveClaudeModelLabel(modelId: string): string {
  const parts = modelId.replace(/^claude-/, "").split("-").filter(Boolean)
  if (parts.length === 0) return modelId
  return titleCaseWord(parts[0] ?? modelId)
}

// Well-known acronyms kept fully uppercase when deriving labels from model ids.
const MODEL_LABEL_ACRONYMS = new Set(["gpt", "glm"])

/**
 * Derive a display label from a bare model id when no catalog or fave record
 * names it. The id is stripped down (vendor prefix, a trailing context-window
 * marker like `[1m]`, a `:variant` suffix) then title-cased word by word. A
 * leading "claude" segment is dropped — the family name (Fable, Opus, Sonnet…)
 * already identifies the model — and a trailing build/date stamp (a long run of
 * digits) is dropped too. Consecutive bare integers collapse into a dotted
 * version so `4-8` reads as `4.8`. Nothing is hardcoded per-model.
 *
 *   lab/kimi-k2.5:nitro       → Kimi K2.5
 *   gpt-5.6-sol               → GPT 5.6 Sol
 *   openai/gpt-5.6            → GPT 5.6
 *   claude-fable-5            → Fable 5
 *   claude-opus-4-8[1m]       → Opus 4.8
 *   claude-opus-4-8           → Opus 4.8
 *   claude-haiku-4-5-20251001 → Haiku 4.5
 */
export function deriveModelLabel(modelId: string): string {
  const base = modelId.split("/").pop() ?? modelId
  // Drop a trailing context-window marker like "[1m]" and any ":variant" suffix.
  const withoutMarkers = (base.replace(/\[[^\]]*\]\s*$/, "").split(":")[0] ?? base)
  const words = withoutMarkers.split("-").filter(Boolean)
  // The provider column already names the family, so drop a leading "claude".
  if (words[0]?.toLowerCase() === "claude") words.shift()
  // Drop a trailing build/date stamp (a long run of digits, e.g. "20251001").
  while (words.length > 1 && /^\d{5,}$/.test(words[words.length - 1] ?? "")) words.pop()
  if (words.length === 0) return modelId
  const isVersionNumber = (word: string) => /^\d+$/.test(word)
  return words.reduce((label, word, index) => {
    const rendered = MODEL_LABEL_ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : titleCaseWord(word)
    if (index === 0) return rendered
    // Consecutive bare integers form a dotted version: "opus-4-8" → "Opus 4.8".
    const joiner = isVersionNumber(word) && isVersionNumber(words[index - 1] ?? "") ? "." : " "
    return label + joiner + rendered
  }, "")
}

/**
 * Human-readable label for a model id: prefer the catalog entry's label
 * (matching by id or alias), otherwise derive one from the id. This is the
 * single naming transform shared by the chat input's model picker trigger and
 * the transcript's session rows.
 */
export function resolveModelLabel(models: ReadonlyArray<ProviderModelOption> | undefined, modelId: string): string {
  const catalogEntry = models?.find(
    (candidate) => candidate.id === modelId || candidate.aliases?.includes(modelId)
  )
  return catalogEntry?.label ?? deriveModelLabel(modelId)
}

export interface ProviderCatalogEntry {
  id: AgentProvider
  label: string
  defaultModel: string
  defaultEffort?: string
  supportsPlanMode: boolean
  /** Whether the provider offers the third "Auto Plan" mode. Claude only. */
  supportsAutoPlanMode: boolean
  models: ProviderModelOption[]
  efforts: ProviderEffortOption[]
}

/**
 * The default Model Registry models for pi: `~vendor/model-latest` registry
 * aliases that track the latest release of each family. This is the canonical
 * list — the pi catalog, the Default Models settings, and the chat-input model
 * picker all derive from it (overridden by the user's fave models when set).
 */
export const DEFAULT_PI_FAVE_MODELS: FaveModel[] = [
  "~anthropic/claude-fable-latest",
  "~anthropic/claude-opus-latest",
  "~anthropic/claude-sonnet-latest",
  "~openai/gpt-latest",
  "~moonshotai/kimi-latest",
  "~x-ai/grok-latest",
  "~google/gemini-flash-latest",
].map((id) => ({ id, label: deriveModelLabel(id) }))

/** Map fave models (Default Models settings) into pi catalog picker entries. */
export function piModelOptionsFromFaves(faveModels: ReadonlyArray<FaveModel>): ProviderModelOption[] {
  return faveModels.map((fave) => ({
    id: fave.id,
    label: fave.label || deriveModelLabel(fave.id),
    supportsEffort: true,
  }))
}

/**
 * Return the catalog with pi's picker replaced by the user's fave models (the
 * first fave becomes the default model). An empty list leaves the built-in
 * defaults in place. Pure — used by the server catalog and by clients that
 * render outside a chat snapshot, so both always show the same list.
 */
export function withPiFaveModels(
  providers: ProviderCatalogEntry[],
  faveModels: ReadonlyArray<FaveModel>
): ProviderCatalogEntry[] {
  if (faveModels.length === 0) return providers
  return providers.map((provider) => (
    provider.id === "pi"
      ? {
        ...provider,
        defaultModel: faveModels[0]!.id,
        models: piModelOptionsFromFaves(faveModels),
      }
      : provider
  ))
}

export const PROVIDERS: ProviderCatalogEntry[] = [
  {
    id: "claude",
    label: "Claude Code",
    defaultModel: "sonnet",
    defaultEffort: "high",
    supportsPlanMode: true,
    supportsAutoPlanMode: true,
    // Claude ids are family aliases ("opus"), never version-pinned ids
    // ("claude-opus-4-8"): the harness resolves each alias to its latest
    // release, so new model versions apply without a Kanna update. This static
    // list is only a cold-start fallback — the real picker is rebuilt at
    // runtime from the SDK's supportedModels (applyClaudeSdkModels), labeled
    // from each row's resolved wire id. Persisted version-pinned ids from
    // older Kanna versions fold into their family alias in
    // normalizeProviderModelId.
    models: [
      {
        id: "fable",
        label: deriveModelLabel("fable"),
        supportsEffort: true,
        // Fable runs at 1M without the "[1m]" id. The SDK reports a 2M window
        // for it, so pin the meter to the real 1M ceiling here.
        contextWindowTokens: 1_000_000,
        // Fable 5.2 runs fast (the SDK reports supportsFastMode for it).
        supportsFastMode: true,
      },
      {
        id: "opus",
        label: deriveModelLabel("opus"),
        supportsEffort: true,
        ...CLAUDE_1M_CONTEXT,
        supportsMaxReasoningEffort: true,
        // Fast mode is available on the Opus family. The SDK confirms this at
        // runtime via supportedModels() (see applyClaudeSdkModels).
        supportsFastMode: true,
      },
      {
        id: "sonnet",
        label: deriveModelLabel("sonnet"),
        supportsEffort: true,
        ...CLAUDE_1M_CONTEXT,
      },
      {
        id: "haiku",
        label: deriveModelLabel("haiku"),
        supportsEffort: true,
      },
    ],
    efforts: [...CLAUDE_REASONING_OPTIONS],
  },
  {
    // Static fallback only — the real list is discovered at runtime via the
    // app-server's `model/list` (see applyCodexModels in provider-catalog).
    // Keep the aliases here: they migrate persisted ids ("gpt-5.6" → sol).
    id: "codex",
    label: "Codex",
    defaultModel: "gpt-5.6-sol",
    defaultEffort: "medium",
    supportsPlanMode: true,
    supportsAutoPlanMode: false,
    models: [
      {
        id: "gpt-5.6-sol",
        label: "GPT-5.6 Sol",
        supportsEffort: true,
        aliases: ["gpt-5.6"],
        supportedReasoningEfforts: GPT_5_6_REASONING_OPTIONS,
        defaultReasoningEffort: "medium",
        supportsFastMode: true,
      },
      {
        id: "gpt-5.6-terra",
        label: "GPT-5.6 Terra",
        supportsEffort: true,
        supportedReasoningEfforts: GPT_5_6_REASONING_OPTIONS,
        defaultReasoningEffort: "medium",
        supportsFastMode: true,
      },
      {
        id: "gpt-5.6-luna",
        label: "GPT-5.6 Luna",
        supportsEffort: true,
        supportedReasoningEfforts: GPT_5_6_LUNA_REASONING_OPTIONS,
        defaultReasoningEffort: "medium",
        supportsFastMode: true,
      },
      {
        id: "gpt-5.5",
        label: "GPT-5.5",
        supportsEffort: true,
        supportedReasoningEfforts: LEGACY_CODEX_REASONING_OPTIONS,
        defaultReasoningEffort: "medium",
        supportsFastMode: true,
      },
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        supportsEffort: true,
        supportedReasoningEfforts: LEGACY_CODEX_REASONING_OPTIONS,
        defaultReasoningEffort: "medium",
        supportsFastMode: true,
      },
      {
        id: "gpt-5.3-codex",
        label: "GPT-5.3 Codex",
        supportsEffort: true,
        aliases: ["gpt-5-codex"],
        supportedReasoningEfforts: LEGACY_CODEX_REASONING_OPTIONS,
        defaultReasoningEffort: "high",
        // Fast mode supports GPT-5.6/5.5/5.4 only (docs: /codex/speed).
        supportsFastMode: false,
      },
      {
        id: "gpt-5.3-codex-spark",
        label: "GPT-5.3 Codex Spark",
        supportsEffort: true,
        supportedReasoningEfforts: LEGACY_CODEX_REASONING_OPTIONS,
        defaultReasoningEffort: "high",
        supportsFastMode: false,
      },
    ],
    efforts: [...CODEX_REASONING_OPTIONS],
  },
  {
    id: "cursor",
    label: "Cursor",
    defaultModel: "composer-2.5",
    supportsPlanMode: false,
    supportsAutoPlanMode: false,
    // Static fallback only — the real list is discovered at runtime via
    // `cursor-agent --list-models` (see applyCursorModels in provider-catalog).
    models: [
      { id: "composer-2.5", label: "Composer 2.5", supportsEffort: false, supportsFastMode: true },
    ],
    efforts: [],
  },
  {
    id: "grok",
    label: "Grok Build",
    defaultModel: DEFAULT_GROK_MODEL,
    defaultEffort: "high",
    supportsPlanMode: true,
    supportsAutoPlanMode: false,
    // Static fallback — the real list is discovered at runtime via `grok models`
    // (see applyGrokModels in provider-catalog). Both current models support
    // reasoning effort and a 500k window (models_cache.json).
    models: [
      {
        id: "grok-4.6",
        label: deriveModelLabel("grok-4.6"),
        supportsEffort: true,
        contextWindowTokens: 500_000,
      },
      {
        id: "grok-4.5",
        label: deriveModelLabel("grok-4.5"),
        supportsEffort: true,
        contextWindowTokens: 500_000,
      },
    ],
    efforts: [...GROK_REASONING_OPTIONS],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    defaultModel: DEFAULT_ANTIGRAVITY_MODEL,
    defaultEffort: "high",
    supportsPlanMode: true,
    supportsAutoPlanMode: false,
    // Static fallback: the real list, and each model's thinking levels, come
    // from `agy models` at runtime (applyAntigravityModels in
    // provider-catalog). The ids are models without a level; the level is the
    // effort, and the two are joined again when a turn starts
    // (resolveAntigravityWireModel). Every model reports a 1M window.
    models: [
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        supportsEffort: true,
        supportedReasoningEfforts: [...ANTIGRAVITY_REASONING_OPTIONS],
        defaultReasoningEffort: "high",
        contextWindowTokens: 1_048_576,
      },
      {
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon",
        supportsEffort: true,
        supportedReasoningEfforts: ANTIGRAVITY_REASONING_OPTIONS.filter((option) => option.id !== "xhigh"),
        defaultReasoningEffort: "medium",
        contextWindowTokens: 1_048_576,
      },
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        supportsEffort: true,
        supportedReasoningEfforts: [...ANTIGRAVITY_REASONING_OPTIONS],
        defaultReasoningEffort: "high",
        contextWindowTokens: 1_048_576,
      },
    ],
    efforts: [...ANTIGRAVITY_REASONING_OPTIONS],
  },
  {
    // Pi (badlogic's pi-coding-agent) runs in-process against the Model
    // Registry. The catalog is DEFAULT_PI_FAVE_MODELS until the user edits
    // their Default Models — any registry model id remains valid (see
    // normalizePiModelId).
    id: "pi",
    label: "Pi",
    defaultModel: DEFAULT_PI_MODEL,
    defaultEffort: "medium",
    supportsPlanMode: false,
    supportsAutoPlanMode: false,
    models: piModelOptionsFromFaves(DEFAULT_PI_FAVE_MODELS),
    efforts: [...PI_REASONING_OPTIONS],
  },
]

export function getProviderCatalog(provider: AgentProvider): ProviderCatalogEntry {
  const entry = PROVIDERS.find((candidate) => candidate.id === provider)
  if (!entry) {
    throw new Error(`Unknown provider: ${provider}`)
  }
  return entry
}

function getProviderModelMatch(provider: AgentProvider, modelId?: string): ProviderModelOption | undefined {
  if (!modelId) return undefined

  return getProviderCatalog(provider).models.find((candidate) =>
    candidate.id === modelId || candidate.aliases?.includes(modelId)
  )
}

/**
 * The family word of a Claude-style model id: "claude-opus-4-8[1m]" → "opus",
 * "sonnet" → "sonnet". Used to fold version-pinned ids into the alias-keyed
 * catalog (migration of persisted ids) and to match SDK model rows to catalog
 * entries (server provider-catalog).
 */
export function modelIdFamily(modelId: string): string {
  const match = modelId.match(/^(?:claude-)?([a-z]+)(?:[-[]|$)/i)
  return match?.[1]?.toLowerCase() ?? modelId.toLowerCase()
}

export function normalizeProviderModelId(
  provider: AgentProvider,
  modelId?: string,
  fallbackModelId?: string
): string {
  if (provider === "pi") {
    return normalizePiModelId(modelId, fallbackModelId ?? getProviderCatalog(provider).defaultModel)
  }
  if (provider === "cursor") {
    return normalizeCursorModelId(modelId, fallbackModelId ?? getProviderCatalog(provider).defaultModel)
  }
  if (provider === "grok") {
    return normalizeGrokModelId(modelId, fallbackModelId ?? getProviderCatalog(provider).defaultModel)
  }
  if (provider === "antigravity") {
    return normalizeAntigravityModelId(modelId, fallbackModelId ?? getProviderCatalog(provider).defaultModel)
  }
  const match = getProviderModelMatch(provider, modelId)
  if (match) return match.id
  if (provider === "claude" && modelId) {
    // Claude catalog ids are family aliases; persisted version-pinned ids from
    // older Kanna versions ("claude-opus-4-8", "claude-haiku-4-5-20251001")
    // migrate here by folding into their family's alias entry.
    const familyMatch = getProviderModelMatch(provider, modelIdFamily(modelId))
    if (familyMatch) return familyMatch.id
  }
  // The static catalog is only a cold-start picker — the real list comes from
  // the harness at runtime (applyClaudeSdkModels / applyCodexModels), so like
  // cursor/pi, unknown ids pass through for it to validate. Clamping here
  // would turn a model the account just gained back into the old default.
  const trimmed = modelId?.trim()
  if (trimmed) return trimmed
  return fallbackModelId ?? getProviderCatalog(provider).defaultModel
}

export function normalizeClaudeModelId(modelId?: string, fallbackModelId = "opus"): string {
  return normalizeProviderModelId("claude", modelId, fallbackModelId)
}

export function normalizeCodexModelId(modelId?: string, fallbackModelId = "gpt-5.6-sol"): string {
  return normalizeProviderModelId("codex", modelId, fallbackModelId)
}

// Cursor's real model list is discovered at runtime (`cursor-agent
// --list-models` → applyCursorModels in the server catalog), so like pi,
// unknown ids pass through instead of clamping to the static catalog. Kanna
// tracks "fast" as a separate toggle (CursorModelOptions.fastMode) — a
// trailing "-fast" folds back into the base id so the id and toggle can't
// disagree (the suffix is re-applied at spawn time by cursorModelIdForOptions).
export function normalizeCursorModelId(modelId?: string, fallbackModelId = "composer-2.5"): string {
  const trimmed = typeof modelId === "string" ? modelId.trim() : ""
  const base = trimmed.endsWith("-fast") ? trimmed.slice(0, -"-fast".length) : trimmed
  return base || fallbackModelId
}

export function getProviderModelOption(provider: AgentProvider, modelId: string): ProviderModelOption | undefined {
  const normalizedModelId = normalizeProviderModelId(provider, modelId)
  return getProviderCatalog(provider).models.find((candidate) => candidate.id === normalizedModelId)
}

export function getClaudeModelOption(modelId: string): ProviderModelOption | undefined {
  return getProviderModelOption("claude", modelId)
}

/**
 * The catalog row for a Codex model. `models` is the live list when the
 * caller has one (a chat snapshot's `availableProviders`, or the server
 * catalog); the static list is the cold-start fallback.
 */
export function getCodexModelOption(
  modelId: string,
  models?: ReadonlyArray<ProviderModelOption>,
): ProviderModelOption | undefined {
  const normalizedModelId = normalizeCodexModelId(modelId)
  return (models ?? getProviderCatalog("codex").models).find((candidate) => candidate.id === normalizedModelId)
}

export function getCodexReasoningOptions(
  modelId: string,
  models?: ReadonlyArray<ProviderModelOption>,
): readonly CodexReasoningEffortOption[] {
  return getCodexModelOption(modelId, models)?.supportedReasoningEfforts ?? CODEX_REASONING_OPTIONS
}

/**
 * Clamp an effort to what the model supports. A known effort the model lacks
 * snaps to the nearest one in CODEX_REASONING_EFFORT_ORDER (ties go lighter),
 * so a persisted "ultra" survives a switch to a model that stops at "max".
 * Anything else falls back to the model's default.
 */
export function normalizeCodexReasoningEffort(
  modelId: string,
  effort?: unknown,
  models?: ReadonlyArray<ProviderModelOption>,
): CodexReasoningEffort {
  const model = getCodexModelOption(modelId, models)
  const supported = model?.supportedReasoningEfforts ?? CODEX_REASONING_OPTIONS
  const fallback = model?.defaultReasoningEffort ?? DEFAULT_CODEX_MODEL_OPTIONS.reasoningEffort

  if (!isCodexReasoningEffort(effort)) return fallback
  if (supported.some((option) => option.id === effort)) return effort

  const order = CODEX_REASONING_EFFORT_ORDER as readonly string[]
  const wanted = order.indexOf(effort)
  if (wanted === -1) return fallback
  let nearest: { id: CodexReasoningEffort; distance: number } | undefined
  for (const option of supported) {
    const index = order.indexOf(option.id)
    if (index === -1) continue
    const distance = Math.abs(index - wanted)
    // Strictly closer wins; on a tie the earlier (lighter) option stays.
    if (!nearest || distance < nearest.distance) nearest = { id: option.id, distance }
  }
  return nearest?.id ?? fallback
}

/**
 * The thinking levels an Antigravity model offers. `models` is the live list
 * when the caller has one; the static list is the cold-start fallback. A model
 * neither lists gets the shared set, and one listed with none (the
 * orchestrators) has no effort control at all.
 */
export function getAntigravityReasoningOptions(
  modelId: string,
  models?: ReadonlyArray<ProviderModelOption>,
): readonly ProviderEffortOption[] {
  const model = (models ?? getProviderCatalog("antigravity").models).find((candidate) => candidate.id === modelId)
  if (!model) return ANTIGRAVITY_REASONING_OPTIONS
  return model.supportedReasoningEfforts ?? []
}

/** Clamp an effort to what the model offers: the model's default when it lacks the one asked for. */
export function normalizeAntigravityReasoningEffort(
  modelId: string,
  effort?: unknown,
  models?: ReadonlyArray<ProviderModelOption>,
): AntigravityReasoningEffort {
  const model = (models ?? getProviderCatalog("antigravity").models).find((candidate) => candidate.id === modelId)
  const supported = getAntigravityReasoningOptions(modelId, models)
  if (typeof effort === "string" && supported.some((option) => option.id === effort)) return effort
  // An unlisted model keeps the effort as given; the CLI's own list decides when the turn starts.
  if (!model && typeof effort === "string" && effort.trim()) return effort
  return model?.defaultReasoningEffort ?? supported[0]?.id ?? DEFAULT_ANTIGRAVITY_MODEL_OPTIONS.reasoningEffort
}

export function supportsClaudeMaxReasoningEffort(modelId: string): boolean {
  return Boolean(getClaudeModelOption(modelId)?.supportsMaxReasoningEffort)
}

/**
 * Whether a chat on this provider is handed the Kanna tools, which a
 * delegator hands work off with. Grok's CLI is not given them, so a Grok chat
 * is never made a delegator.
 */
export function providerHasKannaTools(provider: AgentProvider | null | undefined): boolean {
  return provider !== "grok"
}

export function supportsProviderFastMode(provider: AgentProvider, modelId: string): boolean {
  return Boolean(getProviderModelOption(provider, modelId)?.supportsFastMode)
}

export function supportsClaudeFastMode(modelId: string): boolean {
  return supportsProviderFastMode("claude", modelId)
}

/**
 * The static catalog only knows the alias families. A model it doesn't list
 * (Mythos, keyed "claude-mythos-5-2") keeps the choice as given: the picker
 * offers Fast only where the live catalog says so, and the server checks the
 * live catalog again at spawn (normalizeClaudeModelOptions). Clearing it here
 * would switch Fast back off on every edit of the web composer.
 */
export function normalizeClaudeFastMode(modelId: string, fastMode?: unknown): boolean {
  if (fastMode !== true) return false
  return getClaudeModelOption(modelId) ? supportsClaudeFastMode(modelId) : true
}

// A Claude model with a 1M window always runs at it.
export function resolveClaudeApiModelId(modelId: string): string {
  return `${modelId}${getClaudeModelOption(modelId)?.apiModelSuffix ?? ""}`
}

// Context window (in tokens) for the input-footer meter. A model the catalog
// gives no window runs at the standard 200k.
export function resolveClaudeContextWindowMaxTokens(modelId: string): number {
  return getClaudeModelOption(modelId)?.contextWindowTokens ?? 200_000
}

/** Version strings stamped by nightly builds ("0.56.7-nightly.abc1234"). */
export function isNightlyVersion(version: string): boolean {
  return version.includes("-nightly.")
}

/**
 * `waiting_on_subagent` is a chat whose own turn has ended while work it
 * handed to another agent is still going: its provider's (a subagent, a
 * workflow) or a Kanna sub-chat. That work comes back and starts the chat's
 * next turn, so the chat has not finished. A shell or a monitor it left
 * running is not that: a dev server is not something a chat is waiting for,
 * and such a chat reads as its last turn ended.
 * A chat whose turn is still running reads `running`, whatever it handed off.
 */
export type KannaStatus =
  | "idle"
  | "starting"
  | "running"
  | "waiting_for_user"
  | "waiting_on_subagent"
  | "failed"

/**
 * What a chat reading `waiting_on_subagent` is waiting on, counted by the rule
 * that gives it the status, so a line that says how many never disagrees with
 * it. `chats` are the Kanna sub-chats holding it: working, or with a report on
 * its way. `agents` are its provider's own (a subagent, a workflow, a Codex
 * agent), which are not chats and cannot be opened.
 */
export interface WaitingOn {
  chats: number
  agents: number
}

/**
 * Work is still going in the chat without needing the user: a turn in flight,
 * or handed-off work the chat is waiting on. Such a chat is in progress, not
 * ready to review, however its last turn ended.
 */
export function isWorkingStatus(status?: string | null): boolean {
  return status === "starting" || status === "running" || status === "waiting_on_subagent"
}

export interface ProjectSummary {
  id: string
  localPath: string
  title: string
  createdAt: number
  updatedAt: number
}

export interface SidebarChatRow {
  _id: string
  _creationTime: number
  chatId: string
  title: string
  status: KannaStatus
  /**
   * Its last turn ended and the user has not opened it since. Always false on
   * a sub-chat, whose parent reports what it did, unless it is an adopted chat
   * still listed in the sidebar (`tracksUnread` in src/server/events.ts).
   */
  unread: boolean
  /** User marked the chat done (board Done column). Cleared when a new turn starts. */
  done?: boolean
  /** When the chat was marked done. Set iff `done` is true. */
  doneAt?: number
  localPath: string
  provider: AgentProvider | null
  /**
   * Model id the chat's most recent turn ran with. Absent on chats that have
   * never run a turn, and on turns recorded before the field existed — the
   * hover card names the harness alone in that case.
   */
  model?: string
  lastMessageAt?: number
  /** When the most recent turn started; with `lastTurnEndedAt`, how long it took. */
  lastTurnStartedAt?: number
  /** When the last turn ended (agent response received). Drives Review/In Progress ordering. */
  lastTurnEndedAt?: number
  /**
   * How many turns the chat has run in total — the size of the conversation,
   * as against `lastTurn*`, which describe only the most recent one. Absent on
   * chats whose turns all predate the counter.
   */
  turnCount?: number
  /**
   * When the agent last produced something — assistant text, a tool call, or a
   * tool result. Unlike `lastTurnEndedAt` this advances *during* a turn, so a
   * chat parked mid-turn (plan mode / a permission prompt, which end no turn)
   * still sorts by when it actually started asking for you rather than by when
   * you last hit send. Drives sidebar recency alongside `lastMessageAt`.
   *
   * Coarse on purpose: the server floors it to `SIDEBAR_ACTIVITY_RESOLUTION_MS`
   * buckets (read-models.ts) so a streaming turn serializes to identical
   * snapshots between real changes and the push dedupe can drop them. Do not
   * compare it against millisecond timestamps expecting exact ordering.
   */
  lastAgentMessageAt?: number
  /**
   * @deprecated No longer sent. The previews live in `ChatPreview`, fetched by
   * `chat.getPreview` when a hover card opens. Carrying them here changed the
   * sidebar snapshot on every assistant message, which defeated the push
   * dedupe and re-derived the whole sidebar for text only a hover card reads.
   */
  lastUserMessagePreview?: string
  /** @deprecated See `lastUserMessagePreview`. */
  lastAgentMessagePreview?: string
  /** @deprecated See `lastUserMessagePreview`. */
  lastAgentMessagePreviewAt?: number
  /** Tool kind the chat is waiting on when status is waiting_for_user (e.g. "ask_user_question"). */
  pendingToolKind?: string
  /**
   * The question or plan summary behind `pendingToolKind`, so a system
   * notification can quote it. Only set while the chat is waiting; message
   * previews stay out of the sidebar (see `chat.getPreview`).
   */
  pendingUserInputPreview?: string
  /**
   * Best-effort hint that this chat is relevant to the project's uncommitted
   * work: its last turn ended after the working tree became dirty. Project-
   * scoped, so every chat active since the dirt appeared is flagged — not just
   * whichever one caused it. Drives the muted (non-pulsing) sidebar dot.
   */
  uncommittedWork?: boolean
  /**
   * When the chat was archived. Set only on rows in `archivedChats`, and only
   * the archive list reads it — sorting "recently archived" by last message
   * would order by the conversation's age instead of by when it was put away.
   */
  archivedAt?: number
  pinnedAt?: number
  hasAutomation: boolean
  canFork?: boolean
  /**
   * The chat whose agent started this one as a sub-chat, or adopted it. What
   * it reports to and what stopping cascades along. Whether lists show the
   * chat is `hidden`'s to say, not this link's.
   */
  parentChatId?: string
  /**
   * Set when `parentChatId` came from the parent adopting the chat, not
   * starting it. Never false; absent on every other row.
   */
  adopted?: true
  /**
   * Whether lists of chats leave this one out: the sidebar, the palette and a
   * project's page. A hidden chat is shown with its parent, the way a
   * subagent is, and is never unread. It stays in `chats` so anything that
   * looks a chat up by id still finds it. See `ChatRecord.hidden`.
   *
   * The server states it on every row. Optional for a server that predates
   * it, which a client of its own version never meets: such a server meant
   * `parentChatId != null && !adopted`, the rule the field replaced.
   */
  hidden?: boolean
  /**
   * Set on a delegator: a chat that hands work to the chats under it instead
   * of doing it. Never false; absent on every other row.
   */
  delegator?: true
  /** With `status: "waiting_on_subagent"`, and only then: how many of what. */
  waitingOn?: WaitingOn
  /**
   * The subdomain of the account's machine this chat runs on, when that is
   * not this one: a chat started with `machine` (`ChatRecord.remote`).
   */
  remoteMachine?: string
  /**
   * With `remoteMachine`: the chat's id on that machine, once its first turn
   * has started there. A link to the chat ("Copy Link") opens it there,
   * where the work runs, and not this machine's mirror of it.
   */
  remoteChatId?: string
  /**
   * The subdomain of the machine this chat stands for: the link chat through
   * which another machine's chats start chats here (`ChatRecord.peerMachine`).
   */
  peerMachine?: string
}

/**
 * One file behind a chat's claim on your uncommitted work — a file it changed
 * that is *still* uncommitted. The hover card lists these as the evidence for
 * why the chat is in Relevant at all.
 *
 * Only live claims appear. Committing a file answers "why is this chat here?"
 * with "it isn't any more", so the row goes with it; a chat with nothing
 * outstanding has an empty list rather than a history of what it once did.
 *
 * Fetched per chat rather than carried on `SidebarChatRow`: a chat can hold
 * hundreds of touched paths, and the sidebar snapshot is serialized in full on
 * every broadcast to dedupe it.
 */
export interface ChatTouchedFile {
  /** Repo-root-relative, as git reports it. */
  path: string
  /**
   * Lines the chat wrote here across all its turns — not the file's current
   * diff against HEAD. Absent for binary files and for anything it changed
   * before turn-level counts were recorded; the server drops those rows rather
   * than list a filename with nothing to say.
   */
  additions?: number
  deletions?: number
}

/**
 * The text a hover card shows for a chat, fetched when the card opens.
 *
 * `lastAgentMessagePreviewAt` dates the words. `lastAgentMessageAt` on the
 * sidebar row is advanced by tool calls too, so the card needs this one to
 * tell a reply to the latest prompt from one carried over from the turn before.
 */
export interface ChatPreview {
  lastUserMessagePreview?: string
  lastAgentMessagePreview?: string
  lastAgentMessagePreviewAt?: number
}

export interface ChatTouchedFilesResult {
  /** Ranked and capped by the server; `totalCount` says what was left out. */
  files: ChatTouchedFile[]
  totalCount: number
}

/** See `SidebarProjectGroup.gitState`. */
export interface SidebarProjectGitState {
  /** A tracked file is changed, staged or not. Untracked files don't count. */
  dirty: boolean
  /**
   * Commits on the current branch its upstream lacks, as of the last fetch or
   * push. 0 for a branch with no upstream: local-only isn't "unpushed".
   */
  ahead: number
  /** The only changes are untracked files: not `dirty`, but not clean either. */
  untrackedOnly: boolean
}

export interface SidebarProjectGroup {
  groupKey: string
  title: string
  realTitle: string
  sidebarTitle?: string
  /**
   * When the project was pinned in the Channels view (epoch ms). Absent when
   * it isn't. Pinned projects are listed in the order they were pinned.
   */
  pinnedAt?: number
  /**
   * Basename of the git repo root, absent when the project isn't in a repo.
   * Not always the project's folder name — a project can be a subdirectory of
   * its repo. Together with `branchName` this is the New Sidebar's `repo/branch`
   * label; best-effort, so treat "absent" as "not known yet", not "not a repo".
   */
  repoName?: string
  /**
   * Whether the project is in a git repo at all, once we've looked. Absent
   * means "not looked yet" — the thing `repoName` alone can't distinguish, and
   * the reason this exists: only a definite `false` should offer to `git init`
   * the folder.
   */
  hasGitRepo?: boolean
  /**
   * The repo's state as far as the Channels view's Relevant section asks it:
   * work not yet committed, or committed and not yet pushed. Absent until the
   * server has probed the repo, and for a project not in one.
   */
  gitState?: SidebarProjectGitState
  /** Current branch of `repoName`'s repo; absent on a detached HEAD. */
  branchName?: string
  /**
   * Owner segment of the `origin` remote (`owner` in `owner/repo`), absent when
   * there's no origin or its URL doesn't carry one. Purely for display — the
   * sidebar's branch tooltip qualifies the repo with it — so a missing owner
   * degrades to the bare `repoName`, never to an error.
   */
  repoOwner?: string
  /**
   * The `origin` remote as a browsable https page (`https://host/owner/repo`),
   * absent when there's no origin or it doesn't resolve to one. Carries the
   * *host*, which is the part `repoOwner` throws away and the client can't
   * reconstruct — this is what "Open on GitHub" opens, and what tells a GitLab
   * repo apart from a GitHub one.
   */
  repoUrl?: string
  /**
   * The project's own icon, found in its files and stored small (see
   * `project-icons.ts`). The file name changes with the icon, so the URL can
   * be cached forever. Absent when the project has none, or it hasn't been
   * looked for yet: draw the monogram.
   */
  iconUrl?: string
  localPath: string
  chats: SidebarChatRow[]
  previewChats: SidebarChatRow[]
  olderChats: SidebarChatRow[]
  archivedChats?: SidebarChatRow[]
  defaultCollapsed: boolean
}

export interface SidebarData {
  projectGroups: SidebarProjectGroup[]
}

export interface LocalProjectSummary {
  localPath: string
  title: string
  sidebarTitle?: string
  source: "saved" | "discovered"
  lastOpenedAt?: number
  folderModifiedAt?: number
  chatCount: number
}

export interface LocalProjectsSnapshot {
  machine: {
    id: "local"
    displayName: string
    platform: NodeJS.Platform
  }
  projects: LocalProjectSummary[]
}

export interface FsDirEntry {
  name: string
  kind: "dir" | "file"
}

export interface FsListResult {
  /** Resolved absolute path of the listed directory. */
  path: string
  /** Absolute path of the parent directory, or null at the filesystem root. */
  parentPath: string | null
  /** The server user's home directory, for `~` display. */
  homePath: string
  /** True when the listed directory contains a `.git` entry. */
  isGitRepo: boolean
  /** Directories first, then files, each sorted case-insensitively. */
  entries: FsDirEntry[]
  /** True when entries were capped at the server-side limit. */
  truncated: boolean
  /**
   * Set when a nearest-existing lookup fell back to an ancestor: the
   * relative remainder from `path` to the directory that was requested.
   */
  missingSuffix?: string
}

/** Default for `newProjectsDirectory` — expanded server-side at use time. */
export const DEFAULT_NEW_PROJECTS_DIRECTORY = "~/Kanna"

/** One repository from the signed-in user's GitHub account (via the local `gh` CLI). */
export interface GitHubRepoSummary {
  /** e.g. "owner/repo". */
  nameWithOwner: string
  description: string | null
  /** ISO 8601 timestamp of the last push, or null when unknown. */
  pushedAt: string | null
  isPrivate: boolean
  owner: string
}

export interface GitHubRecentReposResult {
  /** False when the `gh` CLI is missing or unauthenticated. */
  available: boolean
  /** Active gh account login, when known. */
  login?: string
  /** Flat list across personal + org repos, sorted by recency (most recent push first). */
  repos: GitHubRepoSummary[]
}

export interface AppSettingsSnapshot {
  analyticsEnabled: boolean
  browserSettingsMigrated: boolean
  theme: AppThemePreference
  chatSoundPreference: ChatSoundPreference
  chatSoundId: ChatSoundId
  chatBrowserNotificationPreference: ChatBrowserNotificationPreference
  terminal: {
    scrollbackLines: number
    minColumnWidth: number
    /** Labs: render the embedded terminal with xterm's WebGL renderer instead of the DOM one. */
    webglRenderer: boolean
  }
  editor: {
    preset: EditorPreset
    commandTemplate: string
  }
  transcript: {
    /**
     * How many assistant messages a chat opens on, and how many each "load
     * earlier" adds. See shared/transcript-window.ts for why it is counted
     * this way.
     */
    windowAssistantMessages: number
  }
  defaultProvider: DefaultProviderPreference
  /** Default action for Enter while a turn is running. ⌘Enter does the other. */
  submitWhileRunning: SubmitWhileRunning
  /** Whether the widget column and the terminal open and close per chat or per project. */
  paneVisibility: {
    widgets: PaneVisibilityScope
    terminal: PaneVisibilityScope
  }
  providerDefaults: ChatProviderPreferences
  /** Labs: the tabbed Chats/Projects "New Sidebar". On by default; false opts back into the legacy sidebar. */
  newSidebarEnabled: boolean
  /**
   * Draw each chat's project icon in the sidebar's Chats view, where the
   * agent's icon otherwise sits. On unless false, and absent when on.
   */
  projectIconsInChats?: boolean
  /**
   * Show the "Relevant" section in lists of chats and of channels. Off, what
   * it would hold is listed by date with the rest. On unless false. Absent
   * from older servers, where there is no switch to offer.
   */
  relevantSectionEnabled?: boolean
  /**
   * Delegator mode: a chat the user starts (one with no parent) is made a
   * delegator (`ChatRecord.delegator`). It decides only when a chat is made,
   * so turning it off leaves every existing delegator one. On unless false,
   * and absent when on.
   */
  delegatorMode?: boolean
  /**
   * Show the chats you have open as tabs in the chat's title bar, in place of
   * the one chat's title. Off unless true, and absent when off. The tabs
   * themselves are each browser's own; this is only whether to show them.
   */
  chatTabsEnabled?: boolean
  /**
   * Show the closed widget column over the chat while the mouse is at the
   * window's right edge (the peek, as the collapsed sidebar has on the left).
   * Off unless true, and absent when off.
   */
  widgetsPeekEnabled?: boolean
  /**
   * Start agents without the MCP servers the user configured outside Kanna
   * (Claude's `~/.claude.json`, `.mcp.json`, plugins and claude.ai connectors;
   * Codex's `mcp_servers`, plugin servers and apps). Kanna's own tools stay.
   * Read when a turn starts. Off unless true, and absent when off.
   */
  disablePreconfiguredMcp?: boolean
  /**
   * Hide the sidebar's "Setup Kanna Cloud" prompt, for installs where Kanna
   * Cloud isn't allowed. Pairing stays reachable from Settings. Off unless
   * true, and absent when off.
   */
  cloudSetupDismissed?: boolean
  /** Base directory where cloned and newly created projects are placed. */
  newProjectsDirectory: string
  /**
   * Setup-wizard progress. Persisted per machine (not per browser) so signing
   * in from a second browser — locally or through the cloud tunnel — never
   * re-runs onboarding that was already finished or dismissed here.
   */
  setupShown: boolean
  setupCompleted: boolean
  setupDismissed: boolean
  warning: string | null
  filePathDisplay: string
  /**
   * Server-computed, never persisted: this machine is a cloud dev-box
   * (`kanna --cloud`, or KANNA_DEVBOX_UI=1 in dev). Unlocks dev-box-only UI
   * like the full-screen home Terminal page.
   */
  devbox: boolean
  /**
   * Server-computed, never persisted: the server takes `secrets.stage`, so
   * the composer can offer "Add Secret". Absent from older servers.
   */
  attachSecrets?: boolean
  /**
   * Server-computed, never persisted: the live provider catalog, the same
   * list chat snapshots carry. Pickers outside a chat (new-chat composer,
   * settings defaults) read it so runtime-discovered models show there too.
   * Absent from older servers; clients fall back to the static PROVIDERS.
   */
  availableProviders?: ProviderCatalogEntry[]
  /**
   * Server-computed, never persisted: which editors are actually installed on
   * this machine, so the "Open in…" menus can grey out the rest instead of
   * offering a click that fails. `null` while detection is still running (and
   * from servers too old to send it) — treat that as "assume everything
   * works" rather than disabling the whole menu.
   */
  installedEditors: EditorPreset[] | null
  /**
   * Server-computed, never persisted: the terminal emulators found on this
   * machine, so "Open in…" offers the one you actually use. `null` while
   * detection runs, and from servers too old to send it — in which case the
   * menu falls back to the single system-default Terminal entry.
   */
  installedTerminals: TerminalPreset[] | null
}

export interface AppSettingsPatch {
  analyticsEnabled?: boolean
  browserSettingsMigrated?: boolean
  theme?: AppThemePreference
  chatSoundPreference?: ChatSoundPreference
  chatSoundId?: ChatSoundId
  chatBrowserNotificationPreference?: ChatBrowserNotificationPreference
  submitWhileRunning?: SubmitWhileRunning
  newSidebarEnabled?: boolean
  projectIconsInChats?: boolean
  relevantSectionEnabled?: boolean
  delegatorMode?: boolean
  chatTabsEnabled?: boolean
  widgetsPeekEnabled?: boolean
  disablePreconfiguredMcp?: boolean
  cloudSetupDismissed?: boolean
  newProjectsDirectory?: string
  setupShown?: boolean
  setupCompleted?: boolean
  setupDismissed?: boolean
  terminal?: Partial<AppSettingsSnapshot["terminal"]>
  editor?: Partial<AppSettingsSnapshot["editor"]>
  transcript?: Partial<AppSettingsSnapshot["transcript"]>
  paneVisibility?: Partial<AppSettingsSnapshot["paneVisibility"]>
  defaultProvider?: DefaultProviderPreference
  providerDefaults?: {
    claude?: Partial<Omit<ProviderPreference<ClaudeModelOptions>, "modelOptions">> & {
      modelOptions?: Partial<ClaudeModelOptions>
    }
    codex?: Partial<Omit<ProviderPreference<CodexModelOptions>, "modelOptions">> & {
      modelOptions?: Partial<CodexModelOptions>
    }
    cursor?: Partial<ProviderPreference<CursorModelOptions>>
    grok?: Partial<Omit<ProviderPreference<GrokModelOptions>, "modelOptions">> & {
      modelOptions?: Partial<GrokModelOptions>
    }
    antigravity?: Partial<Omit<ProviderPreference<AntigravityModelOptions>, "modelOptions">> & {
      modelOptions?: Partial<AntigravityModelOptions>
    }
    pi?: Partial<Omit<ProviderPreference<PiModelOptions>, "modelOptions">> & {
      modelOptions?: Partial<PiModelOptions>
    }
  }
}

// ---------------------------------------------------------------------------
// Usage limits (subscription rate-limit utilization per harness)
// ---------------------------------------------------------------------------

/**
 * Where a usage number came from, so the UI can show honest staleness:
 * - `on_demand`: a fresh probe/read at page load or manual refresh
 * - `turn_push`: piggybacked on a turn event (may only cover one window)
 * - `cache`: loaded from the persisted last-known snapshot after a restart
 */
export type UsageLimitSource = "on_demand" | "turn_push" | "cache"

/** One rolling rate-limit window (e.g. Claude 5-hour, Codex weekly). */
export interface UsageLimitWindow {
  /** Stable id within a provider (e.g. "five_hour", "seven_day_opus", "codex:primary"). */
  id: string
  /** Human label for the bar (e.g. "5-hour session", "Weekly · Opus"). */
  label: string
  /** Percentage of the window consumed, 0–100, or null when unknown. */
  usedPercent: number | null
  /** ISO 8601 timestamp when this window resets, or null when unknown. */
  resetsAt: string | null
  /** When this specific window value was recorded (ISO 8601). */
  recordedAt: string
  /** Source of this window's value. */
  source: UsageLimitSource
}

/** Pay-per-use credit balance (Codex PAYG, Claude extra usage). */
export interface UsageLimitCredits {
  /** Human label (e.g. "Credits", "Extra usage"). */
  label: string
  /** Percentage consumed of a cap, 0–100, or null when there is no cap/unknown. */
  usedPercent: number | null
  /** Amount consumed in major currency units (dollars), or null when unknown. */
  usedAmount: number | null
  /** Spend cap in major currency units (dollars), or null when there is no cap. */
  limitAmount: number | null
  /** ISO 4217 currency code for the amounts (e.g. "USD"), or null when unknown. */
  currency: string | null
  /** Free-form fallback description when amounts aren't numeric (e.g. "Unlimited"). */
  detail: string | null
  /** The cap's real next reset, ISO 8601, when the provider reports one (Codex). */
  resetsAt?: string | null
  /** The provider says the cap is hit, whatever the percent reads. */
  limitReached?: boolean
  recordedAt: string
  source: UsageLimitSource
}

export type UsageLimitStatus =
  // Windows present and meaningful.
  | "ok"
  // Provider auth doesn't expose limits (API key / Bedrock / Vertex, or logged out).
  | "unavailable"
  // Provider has no subscription limits by design (pi passthrough).
  | "not_applicable"
  // We haven't fetched anything yet for this provider.
  | "unknown"

/** Per-provider usage snapshot rendered as a card on the Usage page. */
export interface ProviderUsageSnapshot {
  provider: AgentProvider
  status: UsageLimitStatus
  /** Plan / subscription label when known (e.g. "max", "pro", "Ultra"). */
  plan: string | null
  /** Rate-limit windows to render as horizontal bars. */
  windows: UsageLimitWindow[]
  /** Optional credit balance row. */
  credits: UsageLimitCredits | null
  /** Human explanation shown when status !== "ok" (e.g. "Sign in to Codex to see limits"). */
  detail: string | null
  /** Latest recordedAt across all windows/credits, ISO 8601, or null when never fetched. */
  updatedAt: string | null
}

export interface UsageLimitsSnapshot {
  providers: ProviderUsageSnapshot[]
}

// ---------------------------------------------------------------------------
// Provider auth: installed/version/signed-in state + headless login flows for
// the coding-agent CLIs (claude, codex, cursor-agent), gh, and OpenRouter.
// ---------------------------------------------------------------------------

export type AuthServiceId = "claude" | "codex" | "cursor" | "grok" | "antigravity" | "gh" | "openrouter"

export const AUTH_SERVICE_ORDER: AuthServiceId[] = ["claude", "codex", "cursor", "grok", "antigravity", "gh", "openrouter"]

export const AUTH_SERVICE_LABELS: Record<AuthServiceId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok Build",
  antigravity: "Antigravity",
  gh: "GitHub",
  openrouter: "OpenRouter",
}

export type AuthServiceStatus =
  // Not probed yet.
  | "unknown"
  | "not_installed"
  | "signed_out"
  | "signed_in"
  // Installed, but too old for the commands Kanna drives (e.g. a Claude Code
  // that predates `auth status --json`). Updating is the only way forward.
  | "outdated"
  // The probe itself failed (binary present but errored unexpectedly).
  | "error"

export type AuthLoginFlowState =
  | { phase: "idle" }
  | { phase: "starting" }
  // codex / cursor / gh: user opens a link (and enters a code for codex/gh);
  // the server polls until the provider reports approval.
  | {
      phase: "waiting_for_approval"
      verificationUrl: string
      userCode: string | null
      startedAt: number
      expiresAt: number | null
    }
  // claude: user opens a link, signs in, then pastes the resulting code back.
  | { phase: "waiting_for_code_entry"; verificationUrl: string; startedAt: number }
  // Approval/code received; finishing up (token exchange / re-probe).
  | { phase: "finishing" }
  | { phase: "error"; message: string; hint: string | null }

export interface AuthServiceSnapshot {
  service: AuthServiceId
  label: string
  /** openrouter is not a CLI — always true there. */
  installed: boolean
  version: string | null
  latestVersion: string | null
  updateAvailable: boolean
  authStatus: AuthServiceStatus
  /** Account identifier when cheap to read (gh login, cursor email, plan). */
  account: string | null
  /** Human-readable probe detail (e.g. why status is "error"). */
  statusDetail: string | null
  login: AuthLoginFlowState
  installState: "idle" | "installing" | "error"
  installError: string | null
  checkedAt: number | null
}

export interface ProviderAuthSnapshot {
  services: AuthServiceSnapshot[]
}

/**
 * The auth service gating a harness, or null when the harness has no
 * sign-in of its own (pi runs through the Model Registry, which may be any
 * OpenAI-compatible endpoint — don't conflate it with the OpenRouter card).
 */
export function authServiceForProvider(provider: AgentProvider): AuthServiceId | null {
  if (
    provider === "claude" || provider === "codex" || provider === "cursor"
    || provider === "grok" || provider === "antigravity"
  ) return provider
  return null
}

/** A user-curated model shortcut shown in Pi's model picker. */
export interface FaveModel {
  label: string
  id: string
}

// The Model Registry: one OpenAI-compatible connection (OpenRouter, OpenAI, or
// a custom base URL) used by Pi and for background quick responses (chat
// naming, commit messages). Kept as "LlmProvider" internally / on disk for
// backwards compatibility with existing ~/.kanna/llm-provider.json files.
export interface LlmProviderFile {
  provider?: LlmProviderKind
  apiKey?: string
  model?: string
  baseUrl?: string | null
  faveModels?: FaveModel[]
}

export interface LlmProviderSnapshot {
  provider: LlmProviderKind
  apiKey: string
  model: string
  baseUrl: string
  resolvedBaseUrl: string
  faveModels: FaveModel[]
  enabled: boolean
  warning: string | null
  filePathDisplay: string
}

export interface LlmProviderValidationResult {
  ok: boolean
  error: unknown | null
}

export type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "up_to_date"
  | "updating"
  | "restart_pending"
  | "error"

export interface UpdateSnapshot {
  currentVersion: string
  latestVersion: string | null
  status: UpdateStatus
  updateAvailable: boolean
  lastCheckedAt: number | null
  error: string | null
  installAction: "restart" | "reload"
  reloadRequestedAt: number | null
  /** GitHub commit check, separate from the npm release check. */
  nightly?: {
    status: "checking" | "up_to_date" | "available" | "error"
    latestCommitSha: string | null
    lastCheckedAt: number | null
    error: string | null
  }
}

export type UpdateInstallErrorCode =
  | "version_not_live_yet"
  | "install_failed"
  | "command_missing"

export interface UpdateInstallResult {
  ok: boolean
  action: "restart" | "reload"
  errorCode: UpdateInstallErrorCode | null
  userTitle: string | null
  userMessage: string | null
}

export type KeybindingAction =
  | "toggleEmbeddedTerminal"
  | "toggleRightSidebar"
  | "openInFinder"
  | "openInEditor"
  | "addSplitTerminal"
  | "jumpToSidebarChat"
  | "createChatInCurrentProject"
  | "openAddProject"
  | "openCommandPalette"
  | "toggleFocusMode"

export const DEFAULT_KEYBINDINGS: Record<KeybindingAction, string[]> = {
  toggleEmbeddedTerminal: ["cmd+j", "ctrl+`"],
  toggleRightSidebar: ["cmd+b", "ctrl+b"],
  openInFinder: ["cmd+alt+f", "ctrl+alt+f"],
  openInEditor: ["cmd+shift+o", "ctrl+shift+o"],
  addSplitTerminal: ["cmd+/", "ctrl+/"],
  jumpToSidebarChat: ["cmd+alt"],
  createChatInCurrentProject: ["cmd+alt+n"],
  openAddProject: ["cmd+alt+o"],
  openCommandPalette: ["cmd+k", "ctrl+k"],
  toggleFocusMode: ["cmd+shift+f", "ctrl+shift+f"],
}

export interface KeybindingsSnapshot {
  bindings: Record<KeybindingAction, string[]>
  warning: string | null
  filePathDisplay: string
}

export interface McpServerInfo {
  name: string
  status: string
  error?: string
}

export interface AccountInfo {
  email?: string
  organization?: string
  subscriptionType?: string
  tokenSource?: string
  apiKeySource?: string
}

export interface AskUserQuestionOption {
  label: string
  description?: string
}

export interface AskUserQuestionItem {
  id?: string
  question: string
  header?: string
  options?: AskUserQuestionOption[]
  multiSelect?: boolean
}

export type AskUserQuestionAnswerMap = Record<string, string[]>

export interface TodoItem {
  content: string
  status: "pending" | "in_progress" | "completed"
  activeForm: string
  /** The harness's own row id, when it sends one; Grok's merge patches address rows by it. */
  id?: string
}

interface TranscriptEntryBase {
  _id: string
  messageId?: string
  createdAt: number
  hidden?: boolean
  debugRaw?: string
  /**
   * Set on entries a subagent produced: the `toolId` of the `subagent_task`
   * call that spawned it (the SDK's `parent_tool_use_id`). Absent on the
   * main thread.
   *
   * The Claude SDK streams a subagent's text and tool calls on the same
   * iterator as the main thread, so without this they read as the main
   * agent's own work: an Explore agent's forty Greps and its findings sat
   * inline in the chat, and the findings then arrived a second time as the
   * Agent tool's result. Readers fold entries with this set under their
   * parent row, and skip them where the main thread alone matters (sidebar
   * previews, handoff, the transcript window count).
   */
  parentToolUseId?: string
  /**
   * Set when this entry is in header form: its unbounded tool payload fields
   * are in the server's payload sidecar (`server/transcript-payloads.ts`), to
   * be fetched with `chat.getToolEntries` if the row is opened.
   *
   * This is how the entry sits in the transcript file and on the wire. Never
   * present in `getMessages()` results or in export bundles, which merge the
   * payload back. Absent also means "nothing was dropped", so a reader can
   * treat presence as "fetching will reveal more".
   */
  trimmed?: true
}

interface ToolCallBase<TKind extends string, TInput> {
  kind: "tool"
  toolKind: TKind
  toolName: string
  toolId: string
  input: TInput
  rawInput?: Record<string, unknown>
}

export interface AskUserQuestionToolCall
  extends ToolCallBase<"ask_user_question", { questions: AskUserQuestionItem[] }> { }

export interface ExitPlanModeToolCall
  extends ToolCallBase<"exit_plan_mode", { plan?: string; summary?: string }> { }

/**
 * Kanna's `request_secrets`: a form for the user, whose values go to the
 * keychain and never to the transcript. See shared/secrets.ts.
 */
export interface RequestSecretsToolCall
  extends ToolCallBase<"request_secrets", RequestSecretsInput> { }

export interface TodoWriteToolCall
  extends ToolCallBase<"todo_write", { todos: TodoItem[] }> { }

export interface SkillToolCall
  extends ToolCallBase<"skill", { skill: string }> { }

export interface GlobToolCall
  extends ToolCallBase<"glob", { pattern: string }> { }

export interface GrepToolCall
  extends ToolCallBase<"grep", { pattern: string; outputMode?: string }> { }

export interface BashToolCall
  extends ToolCallBase<"bash", { command: string; description?: string; timeoutMs?: number; runInBackground?: boolean }> { }

export interface WebSearchToolCall
  extends ToolCallBase<"web_search", { query: string }> { }

export interface ReadFileToolCall
  extends ToolCallBase<"read_file", { filePath: string }> { }

export interface WriteFileToolCall
  extends ToolCallBase<"write_file", { filePath: string; content?: string }> { }

export interface EditFileToolCall
  extends ToolCallBase<"edit_file", { filePath: string; oldString?: string; newString?: string }> { }

export interface DeleteFileToolCall
  extends ToolCallBase<"delete_file", { filePath: string; content?: string }> { }

export interface SubagentTaskToolCall
  extends ToolCallBase<"subagent_task", {
    subagentType?: string
    /** The short label the caller gave the task; the row's title. */
    description?: string
    /** The full task text. Unbounded, so it lives in the payload sidecar. */
    prompt?: string
  }> { }

export interface McpGenericToolCall
  extends ToolCallBase<"mcp_generic", { server: string; tool: string; payload?: Record<string, unknown> }> { }

export interface DisplayToolCall
  extends ToolCallBase<"display", { payload: Record<string, unknown> }> { }

export interface UnknownToolCall
  extends ToolCallBase<"unknown_tool", { payload?: Record<string, unknown> }> { }

/**
 * A Kanna tool that started another chat or sent one a message (`create_chat`,
 * `fork_chat`, `send_message`). Drawn inline as a card for that chat, so its
 * input and result travel with the transcript like a display tool's.
 */
export interface ChatToolCall
  extends ToolCallBase<"chat", { payload: Record<string, unknown> }> { }

/**
 * A Kanna tool that set, changed or deleted a schedule (`set_schedule`,
 * `delete_schedule`). Drawn inline as a card for that schedule, like a chat
 * tool's card for its chat.
 */
export interface ScheduleToolCall
  extends ToolCallBase<"schedule", { payload: Record<string, unknown> }> { }

export type NormalizedToolCall =
  | AskUserQuestionToolCall
  | ExitPlanModeToolCall
  | RequestSecretsToolCall
  | TodoWriteToolCall
  | SkillToolCall
  | GlobToolCall
  | GrepToolCall
  | BashToolCall
  | WebSearchToolCall
  | ReadFileToolCall
  | WriteFileToolCall
  | EditFileToolCall
  | DeleteFileToolCall
  | SubagentTaskToolCall
  | McpGenericToolCall
  | UnknownToolCall
  | DisplayToolCall
  | ChatToolCall
  | ScheduleToolCall

export interface ToolResultEntry extends TranscriptEntryBase {
  kind: "tool_result"
  toolId: string
  content: unknown
  isError?: boolean
  /**
   * `tool_use_result` from the provider, present only for the tool kinds that
   * render it (`ask_user_question`, `exit_plan_mode`).
   *
   * Persisted at write time. Tool results used to carry the whole raw
   * provider message in `debugRaw` just so this one field could be lifted
   * out of it. That copy duplicated `content`, and for a screenshot read it
   * duplicated 600 KB of base64, which is how chats grew past 100 MB on disk.
   * Older transcripts still hold `debugRaw` here until `slimTranscripts`
   * rewrites them; the wire clone lifts from either.
   */
  structuredResult?: unknown
}

export interface UserPromptEntry extends TranscriptEntryBase {
  kind: "user_prompt"
  content: string
  attachments?: ChatAttachment[]
  steered?: boolean
  /** Set when something other than the user sent it. See `MessageSource`. */
  source?: MessageSource
}

export interface SystemInitEntry extends TranscriptEntryBase {
  kind: "system_init"
  provider: AgentProvider
  model: string
  tools: string[]
  agents: string[]
  slashCommands: string[]
  mcpServers: McpServerInfo[]
}

export interface AccountInfoEntry extends TranscriptEntryBase {
  kind: "account_info"
  accountInfo: AccountInfo
}

export interface AssistantTextEntry extends TranscriptEntryBase {
  kind: "assistant_text"
  text: string
  /** Copies of the local files the text shows or links to in Markdown. */
  files?: ReplyFile[]
}

export interface ToolCallEntry extends TranscriptEntryBase {
  kind: "tool_call"
  tool: NormalizedToolCall
}

export interface ResultEntry extends TranscriptEntryBase {
  kind: "result"
  subtype: "success" | "error" | "cancelled"
  isError: boolean
  durationMs: number
  result: string
  costUsd?: number
}

export interface StatusEntry extends TranscriptEntryBase {
  kind: "status"
  status: string
}

export interface ContextWindowUsageSnapshot {
  usedTokens: number
  totalProcessedTokens?: number
  maxTokens?: number
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  reasoningOutputTokens?: number
  lastUsedTokens?: number
  lastInputTokens?: number
  lastCachedInputTokens?: number
  lastOutputTokens?: number
  lastReasoningOutputTokens?: number
  toolUses?: number
  durationMs?: number
  compactsAutomatically: boolean
}

export interface ChatDiffFile {
  path: string
  changeType: "added" | "deleted" | "modified" | "renamed"
  isUntracked: boolean
  additions: number
  deletions: number
  patchDigest: string
  mimeType?: string
  size?: number
  /**
   * Binary content by git's own test (a NUL in the first 8000 bytes, or
   * numstat's "-"): no line counts, and no text diff worth drawing.
   */
  binary?: boolean
}

export type ChatCommitChecksState = "pending" | "success" | "failure"

/** GitHub check rollup for one commit, shown beside it in the History tab. */
export interface ChatCommitChecks {
  state: ChatCommitChecksState
  /** Checks that finished successfully. Skipped checks do not count. */
  passed: number
  total: number
  /** Actions run to open on click. Absent when GitHub reports no link. */
  url?: string
}

/** A single check's outcome. `skipped` and `neutral` count neither way. */
export type ChatCheckRunState = "pending" | "success" | "failure" | "skipped" | "neutral"

/**
 * One check behind a rollup (an Actions job or a commit status), for the
 * hover cards. Kept off `ChatCommitChecks` so the History snapshot, pushed on
 * every refresh, carries only the counts.
 */
export interface ChatCheckRun {
  name: string
  /** The Actions workflow the job ran in ("CI"). Unset for a commit status. */
  workflowName?: string
  state: ChatCheckRunState
  startedAt?: string
  completedAt?: string
  /** The job's page, or a status's target. */
  url?: string
  /** A commit status's own line ("Deployment has completed"). */
  description?: string
}

export interface ChatBranchHistoryEntry {
  sha: string
  summary: string
  description: string
  authorName?: string
  authoredAt: string
  tags: string[]
  githubUrl?: string
  checks?: ChatCommitChecks
}

export interface ChatBranchHistorySnapshot {
  entries: ChatBranchHistoryEntry[]
}

/** One file a commit touched, against its first parent. */
export interface ChatCommitFile {
  path: string
  /** Set when git saw a rename. */
  previousPath?: string
  additions: number
  deletions: number
  /** Git sees binary content: no line counts, no text diff. */
  binary?: boolean
}

/**
 * What a History row's hover card shows beyond the row: who committed it,
 * whether it merged anything, and the files it changed. Fetched per commit
 * when the card opens; the row itself stays on `ChatBranchHistoryEntry`.
 */
export interface ChatCommitDetails {
  sha: string
  authorEmail?: string
  /** Set only when someone other than the author committed it. */
  committerName?: string
  committedAt?: string
  parentCount: number
  /** Capped by the server; `totalFileCount` says what was left out. */
  files: ChatCommitFile[]
  totalFileCount: number
  additions: number
  deletions: number
  /** Every check GitHub ran on the commit. Unset when it has none or GitHub can't be read. */
  checkRuns?: ChatCheckRun[]
}

export type ChatBranchListEntryKind = "local" | "remote" | "pull_request"

/** A branch chosen in the UI, as sent to branch preview/merge/checkout commands. */
export type SelectedBranch =
  | { kind: "local"; name: string }
  | { kind: "remote"; name: string; remoteRef: string }
  | {
      kind: "pull_request"
      name: string
      prNumber: number
      headRefName: string
      headRepoCloneUrl?: string
      isCrossRepository?: boolean
      remoteRef?: string
    }

/** A branch's latest commit, for its hover card. */
export interface ChatBranchTipCommit {
  sha: string
  summary: string
  authorName?: string
  authoredAt: string
}

/** Commits on one side and not the other of two refs. */
export interface ChatBranchDivergence {
  /** The ref compared against: the default branch, or an upstream. */
  name: string
  ahead: number
  behind: number
}

/** A pull request, read on its own for its hover card (the list carries less). */
export interface ChatPullRequestDetails {
  number: number
  title: string
  body?: string
  url: string
  authorLogin?: string
  isDraft: boolean
  baseRefName?: string
  createdAt?: string
  updatedAt?: string
  additions?: number
  deletions?: number
  changedFiles?: number
  commits?: number
  comments?: number
  /** GitHub's word for it: `clean`, `dirty` (conflicts), `blocked`, `behind`, `unstable`… */
  mergeableState?: string
  checks?: ChatCommitChecks
  /** The checks behind `checks`, on the PR's head commit. */
  checkRuns?: ChatCheckRun[]
  labels: string[]
}

/**
 * What a branch picker row's hover card shows: the branch's tip and where it
 * stands against the default branch and its upstream, or, for a pull request,
 * the PR as GitHub has it. Fetched when the card opens.
 */
export interface ChatBranchDetails {
  lastCommit?: ChatBranchTipCommit
  /** Against the default branch. Unset on the default branch itself. */
  base?: ChatBranchDivergence
  /** A local branch's upstream. */
  upstream?: ChatBranchDivergence & { gone: boolean }
  /** A remote branch you already have locally, by that local name. */
  localBranchName?: string
  pullRequest?: ChatPullRequestDetails
}

export interface ChatBranchListEntry {
  id: string
  kind: ChatBranchListEntryKind
  name: string
  displayName: string
  updatedAt?: string
  description?: string
  remoteRef?: string
  prNumber?: number
  prTitle?: string
  /** A pull request's author, by GitHub login. */
  authorLogin?: string
  /** That author's display name on GitHub, when they've set one. */
  authorName?: string
  headRefName?: string
  headLabel?: string
  headRepoCloneUrl?: string
  isCrossRepository?: boolean
}

export interface ChatBranchListResult {
  currentBranchName?: string
  defaultBranchName?: string
  recent: ChatBranchListEntry[]
  local: ChatBranchListEntry[]
  remote: ChatBranchListEntry[]
  pullRequests: ChatBranchListEntry[]
  pullRequestsStatus: "available" | "unavailable" | "error"
  pullRequestsError?: string
}

export interface GitHubPublishInfo {
  ghInstalled: boolean
  authenticated: boolean
  activeAccountLogin?: string
  owners: string[]
  suggestedRepoName: string
}

export interface GitHubRepoAvailabilityResult {
  available: boolean
  message: string
}

export interface BranchMetadata {
  branchName?: string
  defaultBranchName?: string
  hasOriginRemote?: boolean
  originRepoSlug?: string
  hasUpstream?: boolean
}

export interface UpstreamStatus {
  aheadCount?: number
  behindCount?: number
  lastFetchedAt?: string
}

/** The open pull request whose head is the checked-out branch, as the Branch card pins it. */
export interface ChatBranchPullRequest {
  number: number
  title: string
  url: string
  isDraft: boolean
  /** Moves on a push or an edit, so a card's cached details know to read again. */
  updatedAt?: string
}

export interface ChatDiffSnapshot extends BranchMetadata, UpstreamStatus {
  status: "unknown" | "ready" | "no_repo"
  /** Set when the checked-out branch is a pull request checked out through Kanna. */
  checkedOutPrNumber?: number
  files: ChatDiffFile[]
  branchHistory?: ChatBranchHistorySnapshot
  /**
   * The checked-out branch's open PR on GitHub, when there is one. Read in the
   * background and attached from cache, so it can land a poll or two late.
   */
  branchPullRequest?: ChatBranchPullRequest
}

export interface BranchActionSuccess {
  ok: true
  branchName?: string
  snapshotChanged: boolean
}

export interface BranchActionFailure {
  ok: false
  title: string
  message: string
  detail?: string
  cancelled?: boolean
  snapshotChanged?: boolean
}

export type ChatSyncSuccess = BranchActionSuccess & {
  action: "fetch" | "pull" | "push" | "publish"
  aheadCount?: number
  behindCount?: number
}

export type ChatSyncFailure = BranchActionFailure & {
  action: "fetch" | "pull" | "push" | "publish"
}

export type ChatSyncResult = ChatSyncSuccess | ChatSyncFailure

export type DiffCommitMode = "commit_and_push" | "commit_only"

export type ChatCheckoutBranchSuccess = BranchActionSuccess
export type ChatCheckoutBranchFailure = BranchActionFailure
export type ChatCheckoutBranchResult = ChatCheckoutBranchSuccess | ChatCheckoutBranchFailure

export type ChatCreateBranchSuccess = BranchActionSuccess & { branchName: string }
export type ChatCreateBranchFailure = BranchActionFailure
export type ChatCreateBranchResult = ChatCreateBranchSuccess | ChatCreateBranchFailure

export type ChatMergePreviewStatus = "up_to_date" | "mergeable" | "conflicts" | "error"

export interface ChatMergePreviewResult {
  currentBranchName?: string
  targetBranchName: string
  targetDisplayName: string
  status: ChatMergePreviewStatus
  commitCount: number
  hasConflicts: boolean
  message: string
  detail?: string
}

export type ChatMergeBranchSuccess = BranchActionSuccess
export type ChatMergeBranchFailure = BranchActionFailure
export type ChatMergeBranchResult = ChatMergeBranchSuccess | ChatMergeBranchFailure

export type DiffCommitSuccess = BranchActionSuccess & {
  mode: DiffCommitMode
  pushed: boolean
  /**
   * Selected paths that had stopped being changed by the time the commit ran,
   * so they were left out of it. Empty for the ordinary case.
   */
  skippedPaths?: string[]
}

export type DiffCommitFailure = BranchActionFailure & {
  mode: DiffCommitMode
  phase: "commit" | "push"
  localCommitCreated?: boolean
}

export type DiffCommitResult = DiffCommitSuccess | DiffCommitFailure

export interface ContextWindowUpdatedEntry extends TranscriptEntryBase {
  kind: "context_window_updated"
  usage: ContextWindowUsageSnapshot
}

export interface CompactBoundaryEntry extends TranscriptEntryBase {
  kind: "compact_boundary"
}

export interface CompactSummaryEntry extends TranscriptEntryBase {
  kind: "compact_summary"
  summary: string
}

export interface ContextClearedEntry extends TranscriptEntryBase {
  kind: "context_cleared"
}

export interface InterruptedEntry extends TranscriptEntryBase {
  kind: "interrupted"
}

/**
 * Marks a mid-conversation harness switch. The old provider session is gone
 * (session token cleared); the next turn starts a fresh session on
 * `toProvider` with a handoff context block prepended on the wire.
 */
export interface HandoffBoundaryEntry extends TranscriptEntryBase {
  kind: "handoff_boundary"
  fromProvider: AgentProvider
  toProvider: AgentProvider
  /** Debug metadata about the handoff context built for the new harness. */
  stats?: {
    totalEntries: number
    includedEntries: number
    elidedToolResults: number
    approxTokens: number
  }
}

/**
 * Marks a same-provider session recovery. The chat's native session could not
 * be resumed (e.g. the coding-agent CLI garbage-collected its session file);
 * the next turn starts a fresh session on the same `provider` with the
 * conversation rebuilt from Kanna's saved transcript on the wire.
 */
export interface SessionRestoredEntry extends TranscriptEntryBase {
  kind: "session_restored"
  provider: AgentProvider
  /** Debug metadata about the restore context built for the new session. */
  stats?: HandoffBoundaryEntry["stats"]
}

export type TranscriptEntry =
  | UserPromptEntry
  | SystemInitEntry
  | AccountInfoEntry
  | AssistantTextEntry
  | ToolCallEntry
  | ToolResultEntry
  | ResultEntry
  | StatusEntry
  | ContextWindowUpdatedEntry
  | CompactBoundaryEntry
  | CompactSummaryEntry
  | ContextClearedEntry
  | InterruptedEntry
  | HandoffBoundaryEntry
  | SessionRestoredEntry

export interface HydratedToolCallBase<TKind extends string, TInput, TResult> {
  id: string
  messageId?: string
  hidden?: boolean
  kind: "tool"
  toolKind: TKind
  toolName: string
  toolId: string
  input: TInput
  result?: TResult
  rawResult?: unknown
  isError?: boolean
  /**
   * `_id` of the `tool_result` entry this row's result was hydrated from, or
   * undefined while the call is still pending.
   *
   * Transcript entries are append-only and immutable, so this plus the row's
   * own `id` (the `tool_call` entry) pins `input`/`result`/`rawResult` exactly.
   * Equality checks compare these ids instead of deep-comparing the payloads —
   * the results carry megabytes of tool output and the comparison runs per row
   * on every snapshot push.
   */
  resultEntryId?: string
  /**
   * The wire left this call's unbounded input fields behind; fetching the entry
   * by `id` reveals them. Absent means what is here is all there is.
   */
  inputTrimmed?: boolean
  /** As `inputTrimmed`, for the result body — fetch by `resultEntryId`. */
  resultTrimmed?: boolean
  timestamp: string
  /**
   * When the `tool_result` entry was written, as `timestamp` is for the call.
   * Set with `resultEntryId`; the two stamps are how long the call took.
   */
  resultTimestamp?: string
  /**
   * What a subagent did, in order: the entries stamped with this call's
   * `toolId` as `parentToolUseId`, hydrated the same way as the main thread.
   * Only ever set on a `subagent_task` call. Absent when the agent has not
   * produced anything yet, or the provider does not stream sidechains.
   */
  children?: HydratedTranscriptMessage[]
}

export interface AskUserQuestionToolResult {
  answers: AskUserQuestionAnswerMap
  discarded?: boolean
}

export interface ExitPlanModeToolResult {
  confirmed?: boolean
  clearContext?: boolean
  message?: string
  discarded?: boolean
}

/** Per-kind hydrated result payloads; kinds not listed hydrate with `unknown`. */
interface HydratedToolResultOverrides {
  ask_user_question: AskUserQuestionToolResult
  exit_plan_mode: ExitPlanModeToolResult
  request_secrets: RequestSecretsToolResult
  read_file: ReadFileToolResult | string
}

/** Hydrated counterpart of the NormalizedToolCall member with kind `K`. */
export type HydratedToolCallOf<K extends NormalizedToolCall["toolKind"]> = HydratedToolCallBase<
  K,
  Extract<NormalizedToolCall, { toolKind: K }>["input"],
  K extends keyof HydratedToolResultOverrides ? HydratedToolResultOverrides[K] : unknown
>

export type HydratedAskUserQuestionToolCall = HydratedToolCallOf<"ask_user_question">
export type HydratedExitPlanModeToolCall = HydratedToolCallOf<"exit_plan_mode">
export type HydratedRequestSecretsToolCall = HydratedToolCallOf<"request_secrets">
export type HydratedTodoWriteToolCall = HydratedToolCallOf<"todo_write">
export type HydratedSkillToolCall = HydratedToolCallOf<"skill">
export type HydratedGlobToolCall = HydratedToolCallOf<"glob">
export type HydratedGrepToolCall = HydratedToolCallOf<"grep">
export type HydratedBashToolCall = HydratedToolCallOf<"bash">
export type HydratedWebSearchToolCall = HydratedToolCallOf<"web_search">

export interface ReadFileTextBlock {
  type: "text"
  text: string
}

/** Inline base64 (`data`) or a file stored beside the transcript (`url`). */
export interface ReadFileImageBlock {
  type: "image"
  data?: string
  url?: string
  mimeType?: string
}

export interface ReadFileToolResult {
  content: string
  blocks?: Array<ReadFileTextBlock | ReadFileImageBlock>
}

export type HydratedReadFileToolCall = HydratedToolCallOf<"read_file">
export type HydratedWriteFileToolCall = HydratedToolCallOf<"write_file">
export type HydratedEditFileToolCall = HydratedToolCallOf<"edit_file">
export type HydratedDeleteFileToolCall = HydratedToolCallOf<"delete_file">
export type HydratedSubagentTaskToolCall = HydratedToolCallOf<"subagent_task">
export type HydratedMcpGenericToolCall = HydratedToolCallOf<"mcp_generic">
export type HydratedUnknownToolCall = HydratedToolCallOf<"unknown_tool">

/** Distributive union of HydratedToolCallOf over every NormalizedToolCall kind. */
export type HydratedToolCall = {
  [K in NormalizedToolCall["toolKind"]]: HydratedToolCallOf<K>
}[NormalizedToolCall["toolKind"]]

export type HydratedTranscriptMessage =
  | ({ kind: "user_prompt"; content: string; attachments?: ChatAttachment[]; steered?: boolean; source?: MessageSource; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "system_init"; model: string; tools: string[]; agents: string[]; slashCommands: string[]; mcpServers: McpServerInfo[]; provider: AgentProvider; id: string; messageId?: string; timestamp: string; hidden?: boolean; debugRaw?: string })
  | ({ kind: "account_info"; accountInfo: AccountInfo; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "assistant_text"; text: string; files?: ReplyFile[]; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "result"; success: boolean; cancelled?: boolean; result: string; durationMs: number; costUsd?: number; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "status"; status: string; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "context_window_updated"; usage: ContextWindowUsageSnapshot; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "compact_boundary"; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "compact_summary"; summary: string; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "context_cleared"; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "handoff_boundary"; fromProvider: AgentProvider; toProvider: AgentProvider; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "session_restored"; provider: AgentProvider; stats?: HandoffBoundaryEntry["stats"]; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "interrupted"; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ kind: "unknown"; json: string; id: string; messageId?: string; timestamp: string; hidden?: boolean })
  | ({ id: string; messageId?: string; hidden?: boolean } & HydratedToolCall)

/**
 * One task still going after the main agent stopped talking: a subagent, a
 * backgrounded shell, a monitor, a workflow. The Tasks widget lists them all.
 *
 * Only the ones that are work handed to another agent (a subagent, a
 * workflow, a sub-chat) keep the chat from reading as finished: the main
 * agent's result arrives as soon as *it* is done, and without them the chat
 * read as finished while the work it delegated was still going.
 */
export interface SubagentActivity {
  /** The provider's own id: Claude's task id (a subagent's `agent_id`), or the spawning tool call id. */
  id: string
  /** `subagent`, `shell`, `monitor`, `workflow`, … Free-form: providers add kinds. */
  type: string
  /** Subagent type name ("code-reviewer") when known, else the task description. */
  label: string
  /** `stopped` is someone stopping it (the user, or the agent's TaskStop), not a failure. */
  status: "running" | "completed" | "failed" | "stopped"
  startedAt: number
  /** Unset while running. */
  endedAt?: number
  /** The tool call that started it, when the provider names it. Claude's task events do. */
  toolUseId?: string
  /** What it was started to do: a subagent's task, a monitor's or a shell's description. */
  description?: string
  /** Its latest one-line status, when the provider reports one (an MCP task's own message). */
  summary?: string
  /** Tokens and tool calls so far, when the provider counts them. */
  usage?: { totalTokens: number; toolUses: number }
  /** A workflow's phases and agents. Only on `workflow`. */
  workflow?: WorkflowProgress
  /**
   * The workflow this agent runs inside. Its work is on the workflow's row
   * and card, so it gets no row of its own.
   */
  workflowId?: string
  /** The provider can stop this one task without cancelling the turn (Claude's `stopTask`). */
  stoppable?: boolean
  /** Set when the task is a Kanna chat this one started (`type: "chat"`): the chat to open. */
  chatId?: string
  /** On a `chat` row: the chat was adopted, not started here, so stopping this one does not stop it. */
  adopted?: true
}

/**
 * A running Claude workflow: the phases its script announced and every
 * agent() call so far. Replaced wholesale on each progress report, as the
 * CLI sends it.
 */
export interface WorkflowProgress {
  /** The script's `meta.name` ("review-changes"). */
  name?: string
  phases: WorkflowPhase[]
  agents: WorkflowAgent[]
}

export interface WorkflowPhase {
  index: number
  title: string
}

export type WorkflowAgentState = "queued" | "running" | "done" | "failed" | "skipped"

/** One agent() call in a workflow. */
export interface WorkflowAgent {
  /** The call's index in the run, and its identity across reports. */
  index: number
  label: string
  phaseIndex?: number
  state: WorkflowAgentState
  /** The CLI's agent id, once it has started: the same id a subagent's task carries. */
  agentId?: string
  model?: string
  tokens?: number
  toolCalls?: number
  /** Epoch ms, from the machine's clock. */
  startedAt?: number
  /** Epoch ms of its latest report: its end, once it has ended. */
  lastProgressAt?: number
  durationMs?: number
  /** The start of its prompt, as the CLI previews it. Clipped. */
  promptPreview?: string
  /** The start of its result. Clipped. */
  resultPreview?: string
  error?: string
  /** Replayed from an earlier run of the same workflow rather than run again. */
  cached?: boolean
}

/**
 * Run settings an agent chose for a chat's next turn without sending it a
 * message (`update_chat`). The orchestrator's own messages to the chat use
 * them, and the composer takes them up the way it does the user's own pick,
 * so the user's next send carries them too. Cleared by the next turn that
 * starts from a message sent after they were set.
 */
export interface ChatNextRun {
  provider: AgentProvider
  model?: string
  effort?: string
  planMode: boolean
  autoPlan: boolean
  /** When they were set. A message sent before it runs with its own settings. */
  setAt: number
}

export interface ChatRuntime {
  chatId: string
  projectId: string
  localPath: string
  title: string
  status: KannaStatus
  isDraining: boolean
  provider: AgentProvider | null
  planMode: boolean
  autoPlan: boolean
  sessionToken: string | null
  /**
   * The chat's task log: delegated work running now and the latest to have
   * finished, across turns, oldest first. Omitted when the chat has never
   * spawned any, so a chat that doesn't delegate costs nothing on the wire.
   */
  subagents?: SubagentActivity[]
  /**
   * Schedules to do with this chat: the ones that send to it, the ones its
   * agent created, and the one whose run started it. Omitted when there are none.
   */
  schedules?: ChatSchedule[]
  /**
   * The chat this one reports to as a sub-chat, as it stands now. The same
   * value as `SidebarChatRow.parentChatId`, here so a client can show the way
   * back to the parent from the chat's own snapshot. Omitted for a chat with
   * no parent. The parent's title and status are still the sidebar's to give.
   */
  parentChatId?: string
  /** Set when that parent adopted the chat. The same value as `SidebarChatRow.adopted`. */
  adopted?: true
  /** Set when lists of chats leave it out. `SidebarChatRow.hidden` when true; absent otherwise. */
  hidden?: true
  /** Set on a delegator. The same value as `SidebarChatRow.delegator`. */
  delegator?: true
  /** Settings staged for the next turn. See `ChatNextRun`. */
  nextRun?: ChatNextRun
  /** With `status: "waiting_on_subagent"`, and only then. The same value as `SidebarChatRow.waitingOn`. */
  waitingOn?: WaitingOn
  /**
   * The chat's last turn was stopped and messages are still queued. A stop
   * holds the queue rather than starting the next message, so it waits until
   * one is sent now or another message arrives. Absent otherwise.
   */
  queuePaused?: true
  /**
   * Set on a fork: the chat it was copied from, and where the copy ends, so
   * the transcript can draw "Forked from …" there. The source's title, and
   * whether it still exists, are the sidebar's to give, as for `parentChatId`.
   */
  forkedFrom?: ChatForkOrigin
  /**
   * Set when the transcript is a chat on another machine of the account,
   * relayed by this one (server/peer-relay.ts). `chatId` and `projectId`
   * above stay this machine's; these name the chat where it runs.
   */
  remote?: ChatRuntimeRemote
}

export interface ChatRuntimeRemote {
  /** The machine's subdomain. */
  machine: string
  chatId: string
  projectId: string
  /** The project's path on that machine: what the transcript's file paths are relative to. */
  localPath: string
  /**
   * True for a chat this machine started there (a delegated sub-chat, which
   * this machine messages and stops). False for one opened to read only.
   */
  delegated: boolean
  /** Where a person opens the chat on that machine, when known. */
  appUrl?: string
}

export interface ChatForkOrigin {
  /** The chat this one was forked from: its direct source, for a fork of a fork. */
  chatId: string
  /** When the fork was made. Epoch ms. */
  at: number
  /**
   * How many transcript entries were copied from the source. The fork's own
   * history starts at this absolute index, so the boundary sits between
   * entry `entryCount - 1` and entry `entryCount`.
   */
  entryCount: number
}

export interface ChatSnapshot {
  runtime: ChatRuntime
  queuedMessages: QueuedChatMessage[]
  messages: TranscriptEntry[]
  /**
   * Absolute index of `messages[0]` in the transcript. Always 0 on a full
   * snapshot; non-zero on an incremental one, where it says where the slice
   * belongs.
   */
  startIndex: number
  /**
   * When true, `messages` extends what the client already holds rather than
   * replacing it — the entries before `startIndex` were sent earlier and are
   * unchanged.
   *
   * The transcript is the only part of this snapshot that grows without bound,
   * and it grows only at the end, so re-sending all of it on every streamed
   * entry was the dominant cost on the socket. Everything else here is small
   * and still ships whole.
   */
  incremental?: boolean
  availableProviders: ProviderCatalogEntry[]
  /**
   * The stored read position, resolved against the transcript.
   *
   * Carried inline so opening a chat is a single round trip rather than a
   * probe followed by a subscription. Null when nothing is stored or the
   * anchored entry no longer exists.
   */
  readAnchor: ResolvedChatReadAnchor | null
  /**
   * Every user prompt in the transcript, loaded or not, so the minimap and
   * jump targets cover the whole chat while `messages` holds only a window
   * (see shared/transcript-window.ts). Present on a full snapshot and on
   * any push where it changed; absent means "same as last time".
   */
  outline?: TranscriptOutlineEntry[]
  /**
   * Which finished turns fold behind a "Worked for" header, decided by the
   * server (server/turn-folds.ts) so every client folds the same way. Whole
   * on a full snapshot. On an incremental push, only the folds that are new to
   * the client, and only when something is new; absent means nothing changed.
   * A server that predates folding never sends it, and a client then draws
   * the transcript whole.
   */
  turnFolds?: ChatTurnFolds
}

/** How a folded turn ended, as its header says it. */
export type TurnFoldOutcome = "completed" | "failed" | "stopped"

/**
 * One finished turn that folds: everything from a prompt someone sent to the
 * next one, less the prompt and the model rows right after it. Named by entry
 * ids, so a client places it in whatever window it holds.
 */
export interface TranscriptTurnFold {
  /** The id of the prompt that opened the turn. Also what an open fold is remembered by. */
  id: string
  /** The first entry inside the fold: its header goes before it. */
  firstEntryId: string
  /** The last entry of the turn. */
  lastEntryId: string
  outcome: TurnFoldOutcome
  /** Time the agent spent working; absent when not known. */
  workedMs?: number
  /** The turn's last text, drawn whether the fold is open or not. */
  replyEntryId?: string
  /** The result that ends the turn: its rule, drawn either way, without the time the header says. */
  endEntryId?: string
  /**
   * Other entries drawn either way: pictures, files, visualizations, chat
   * and schedule cards, a plan nothing came after, errors, compaction and
   * model rows. Everything else between the first and last entry is drawn
   * only while the fold is open.
   */
  keptEntryIds: string[]
  /**
   * One card per sub-chat the turn dealt with, in the order they first came
   * up: drawn while the fold is closed, in place of the chat calls and report
   * lines it stands for (which are left out of `keptEntryIds`). Open, the
   * fold shows those as they happened instead.
   */
  chatCards?: TurnFoldChatCard[]
}

/** A sub-chat a folded turn started, messaged or heard from, as one card. */
export interface TurnFoldChatCard {
  chatId: string
  /** The first entry that dealt with it: the card stands where that entry was. */
  anchorEntryId: string
  /** The last thing that passed between them in the turn. */
  last: "started" | "forked" | "sent" | "replied"
  lastEntryId: string
  /** One line of it: what was sent, or what the chat replied. */
  preview?: string
  /** What the call that started it named it, for until the sidebar can. */
  title?: string
}

/**
 * The turn folds of the transcript a snapshot holds. The turn in progress is
 * not folded; every other turn is, from the moment it ends, and its fold
 * never changes after that.
 */
export interface ChatTurnFolds {
  /**
   * The folds, by turn (the id of the prompt that opened it). On a full
   * snapshot, every fold of the window. On an incremental push, only folds
   * the client has not had: a client adds them to what it holds.
   */
  folds: Record<string, TranscriptTurnFold>
  /** The turn in progress, when one is: drawn whole, whatever fold a client still holds for it. */
  runningTurnId?: string
  /** While a turn runs: when it started, for the "Working for 1m 3s" line. */
  workingSince?: number
}

/** One turn of a chat, as the outline names it. */
export interface TranscriptOutlineEntry {
  /** `TranscriptEntry._id` of the user prompt. */
  id: string
  /** Absolute index of that prompt in the transcript. */
  index: number
  /** The prompt, cut to a preview. */
  preview: string
  createdAt: number
}

/**
 * A chat's stored read position, resolved against the current transcript.
 *
 * `messageId` is a `TranscriptEntry._id`. `atEnd` means the user was parked at
 * the bottom following the stream, so restoring should keep following rather
 * than pin to that message.
 */
export interface ResolvedChatReadAnchor {
  messageId: string
  atEnd: boolean
  /**
   * Transcript column width when recorded. `offsetFromMessage` only applies at
   * the same width, since a narrower column rewraps the message underneath it.
   */
  transcriptWidth?: number
  /** Distance below the anchored message's top, in pixels. */
  offsetFromMessage?: number
}

export interface PendingToolSnapshot {
  toolUseId: string
  toolKind: "ask_user_question" | "exit_plan_mode" | "request_secrets"
  /** One line of what the tool is asking; see `SidebarChatRow.pendingUserInputPreview`. */
  preview?: string
}
