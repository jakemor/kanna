import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { LOG_PREFIX } from "../shared/branding"
import { deriveModelLabel, FIVE_HOUR_WINDOW_MINUTES, WEEKLY_WINDOW_MINUTES } from "../shared/types"
import type {
  AgentProvider,
  ProviderUsageSnapshot,
  UsageLimitCredits,
  UsageLimitSource,
  UsageLimitWindow,
  UsageLimitsSnapshot,
} from "../shared/types"
import { grokProductUsageWindows, moneyVal, type GrokBillingRaw, type GrokUserRaw } from "./grok-cli"
import type { AntigravityUsageGroup } from "./antigravity-cli"

// ---------------------------------------------------------------------------
// Raw provider shapes (subset of what the SDK / app-server return). We keep
// these local and loose so an upstream field rename degrades to "unavailable"
// instead of a crash.
// ---------------------------------------------------------------------------

interface ClaudeUsageWindowRaw {
  utilization?: number | null
  resets_at?: string | null
}

/** One entry of `rate_limits.model_scoped`: a weekly window for a single model. */
interface ClaudeModelScopedRaw {
  display_name?: string | null
  utilization?: number | null
  resets_at?: string | null
}

interface ClaudeExtraUsageRaw {
  is_enabled?: boolean
  /** Minor currency units (e.g. cents when decimal_places is 2). */
  monthly_limit?: number | null
  /** Minor currency units (e.g. cents when decimal_places is 2). */
  used_credits?: number | null
  utilization?: number | null
  currency?: string | null
  decimal_places?: number | null
}

export interface ClaudeUsageRaw {
  subscription_type?: string | null
  rate_limits_available?: boolean
  /**
   * Keyed windows (five_hour, seven_day, seven_day_opus, ...) plus non-window
   * entries the API mixes in (extra_usage object, limits array, spend object,
   * member_dashboard_available boolean). Values are intentionally loose.
   */
  rate_limits?: Record<string, unknown> | null
}

/** Single-window sparse update pushed by the SDK on each turn. */
export interface ClaudeRateLimitInfoRaw {
  status?: "allowed" | "allowed_warning" | "rejected"
  resetsAt?: number
  rateLimitType?: "five_hour" | "seven_day" | "seven_day_opus" | "seven_day_sonnet" | "overage"
  utilization?: number
}

interface CodexRateLimitWindowRaw {
  usedPercent?: number
  windowDurationMins?: number | null
  resetsAt?: number | null
}

interface CodexRateLimitSnapshotRaw {
  limitId?: string | null
  limitName?: string | null
  primary?: CodexRateLimitWindowRaw | null
  secondary?: CodexRateLimitWindowRaw | null
  credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | null } | null
  planType?: string | null
  /** Enterprise spend cap: decimal-string amounts (USD), real reset in Unix seconds. */
  individualLimit?: CodexIndividualLimitRaw | null
  spendControlReached?: boolean | null
}

interface CodexIndividualLimitRaw {
  limit?: string | null
  used?: string | null
  remainingPercent?: number | null
  resetsAt?: number | null
}

export interface CodexRateLimitsRaw {
  rateLimits?: CodexRateLimitSnapshotRaw | null
  rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshotRaw | null | undefined> | null
}

/** Cursor `GetCurrentPeriodUsage` planUsage block (amounts in cents). */
interface CursorPlanUsageRaw {
  totalSpend?: number | null
  includedSpend?: number | null
  bonusSpend?: number | null
  limit?: number | null
  autoPercentUsed?: number | null
  apiPercentUsed?: number | null
  totalPercentUsed?: number | null
}

interface CursorSpendLimitUsageRaw {
  limitType?: string | null
  /** Minor currency units (cents). */
  individualUsed?: number | null
  /** Minor currency units (cents). */
  individualLimit?: number | null
  pooledLimit?: number | null
}

/** Cursor `GetCurrentPeriodUsage` response (subset). */
export interface CursorCurrentPeriodUsageRaw {
  billingCycleStart?: string | null
  billingCycleEnd?: string | null
  planUsage?: CursorPlanUsageRaw | null
  spendLimitUsage?: CursorSpendLimitUsageRaw | null
  enabled?: boolean | null
}

/** Cursor `GetPlanInfo` response (subset). */
export interface CursorPlanInfoRaw {
  planInfo?: {
    planName?: string | null
    includedAmountCents?: number | null
    billingCycleEnd?: string | null
  } | null
}

/** Cursor `GetHardLimit` response (subset). */
export interface CursorHardLimitRaw {
  noUsageBasedAllowed?: boolean | null
  /** Spend cap in major currency units (dollars) when set. */
  hardLimit?: number | null
}

/** Combined on-demand Cursor usage read (DashboardService RPCs). */
export interface CursorUsageRaw {
  currentPeriodUsage?: CursorCurrentPeriodUsageRaw | null
  planInfo?: CursorPlanInfoRaw | null
  hardLimit?: CursorHardLimitRaw | null
}

// ---------------------------------------------------------------------------
// Label helpers
// ---------------------------------------------------------------------------

const CLAUDE_WINDOW_LABELS: Record<string, string> = {
  five_hour: "Current session (5-hour)",
  seven_day: "Weekly · All models",
  seven_day_opus: "Weekly · Opus",
  seven_day_sonnet: "Weekly · Sonnet",
  seven_day_oauth_apps: "Weekly · OAuth apps",
}

function prettifyKey(key: string): string {
  return key
    .split(/[_-]/)
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ")
}

function claudeWindowLabel(key: string): string {
  return CLAUDE_WINDOW_LABELS[key] ?? prettifyKey(key)
}

/** Claude keys its windows by period rather than reporting a duration. */
function claudeWindowMinutes(key: string): number | null {
  if (key === "five_hour") return FIVE_HOUR_WINDOW_MINUTES
  if (key.startsWith("seven_day")) return WEEKLY_WINDOW_MINUTES
  return null
}

/** These keyed weekly windows cover one model family, so they carry a model label like `model_scoped` entries do. */
const CLAUDE_WINDOW_MODEL_LABELS: Record<string, string> = {
  seven_day_opus: "Opus",
  seven_day_sonnet: "Sonnet",
}

function claudeWindowModelLabel(key: string): string | null {
  return CLAUDE_WINDOW_MODEL_LABELS[key] ?? null
}

/** Stable id for a model-scoped weekly window: "Fable" becomes "model_scoped:fable". */
function modelScopedWindowId(displayName: string): string {
  const slug = displayName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
  return `model_scoped:${slug || "model"}`
}

function codexWindowLabel(windowDurationMins: number | null | undefined, suffix: string): string {
  let base: string
  if (windowDurationMins == null) {
    base = "Rolling window"
  } else if (windowDurationMins <= 60) {
    base = `${windowDurationMins}-minute`
  } else if (windowDurationMins < 1440) {
    base = `${Math.round(windowDurationMins / 60)}-hour`
  } else if (windowDurationMins === 10080) {
    base = "Weekly"
  } else {
    base = `${Math.round(windowDurationMins / 1440)}-day`
  }
  return suffix ? `${base} · ${suffix}` : base
}

function clampPercent(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null
  return Math.max(0, Math.min(100, value))
}

function unixSecondsToIso(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds)) return null
  return new Date(seconds * 1000).toISOString()
}

/** Cursor billing-cycle timestamps arrive as unix-ms strings from DashboardService. */
function cursorEpochMillisToIso(value: string | number | null | undefined): string | null {
  if (value == null) return null
  const ms = typeof value === "string" ? Number(value) : value
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

function cursorCentsToDollars(cents: number | null | undefined): number | null {
  if (cents == null || !Number.isFinite(cents)) return null
  return cents / 100
}

function latestRecordedAt(snapshot: ProviderUsageSnapshot): string | null {
  const times: string[] = []
  for (const w of snapshot.windows) times.push(w.recordedAt)
  if (snapshot.credits) times.push(snapshot.credits.recordedAt)
  if (times.length === 0) return null
  return times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b))
}

// ---------------------------------------------------------------------------
// Normalizers (exported for tests)
// ---------------------------------------------------------------------------

export function normalizeClaudeUsage(
  raw: ClaudeUsageRaw | null,
  now: string,
  source: UsageLimitSource = "on_demand",
): ProviderUsageSnapshot {
  const base: ProviderUsageSnapshot = {
    provider: "claude",
    status: "unknown",
    plan: null,
    windows: [],
    credits: null,
    detail: null,
    updatedAt: null,
  }

  if (!raw) {
    return { ...base, status: "unavailable", detail: "Could not read Claude usage." }
  }

  base.plan = raw.subscription_type ?? null

  if (raw.rate_limits_available === false || !raw.rate_limits) {
    return {
      ...base,
      status: "unavailable",
      detail: "Plan limits are not available for this session (API key or non-subscription auth).",
    }
  }

  const windows: UsageLimitWindow[] = []
  let credits: UsageLimitCredits | null = null

  for (const [key, value] of Object.entries(raw.rate_limits)) {
    if (key === "extra_usage") {
      const eu = value as ClaudeExtraUsageRaw | null | undefined
      if (eu && eu.is_enabled) {
        // Amounts are minor currency units per the response's own metadata
        // (currency "USD", decimal_places 2): 706600 → $7,066.00, matching
        // the claude.ai dashboard. Formatting happens client-side.
        const divisor = 10 ** (eu.decimal_places ?? 2)
        credits = {
          label: "Extra usage",
          usedPercent: clampPercent(eu.utilization),
          usedAmount: eu.used_credits != null ? eu.used_credits / divisor : null,
          limitAmount: eu.monthly_limit != null ? eu.monthly_limit / divisor : null,
          currency: eu.currency ?? "USD",
          detail: null,
          recordedAt: now,
          source,
        }
      }
      continue
    }
    // Per-model weekly windows arrive as an array of {display_name,
    // utilization, resets_at} rather than as keyed entries.
    if (key === "model_scoped") {
      if (!Array.isArray(value)) continue
      for (const entry of value as ClaudeModelScopedRaw[]) {
        const displayName = typeof entry?.display_name === "string" ? entry.display_name.trim() : ""
        if (!displayName) continue
        windows.push({
          id: modelScopedWindowId(displayName),
          label: `Weekly · ${displayName}`,
          usedPercent: clampPercent(entry.utilization),
          resetsAt: entry.resets_at ?? null,
          windowMinutes: WEEKLY_WINDOW_MINUTES,
          modelLabel: displayName,
          recordedAt: now,
          source,
        })
      }
      continue
    }
    // Only keyed entries shaped like windows count; the response also carries
    // non-window keys (a `limits` array, a `spend` object, booleans) we skip.
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    if (!("utilization" in value) && !("resets_at" in value)) continue
    const window = value as ClaudeUsageWindowRaw
    windows.push({
      id: key,
      label: claudeWindowLabel(key),
      usedPercent: clampPercent(window.utilization),
      resetsAt: window.resets_at ?? null,
      windowMinutes: claudeWindowMinutes(key),
      modelLabel: claudeWindowModelLabel(key),
      recordedAt: now,
      source,
    })
  }

  const snapshot: ProviderUsageSnapshot = {
    ...base,
    status: windows.length > 0 || credits ? "ok" : "unavailable",
    windows,
    credits,
    detail: windows.length > 0 || credits ? null : "No plan limit windows reported.",
  }
  snapshot.updatedAt = latestRecordedAt(snapshot)
  return snapshot
}

const CLAUDE_PUSH_WINDOW_IDS: Record<string, string> = {
  five_hour: "five_hour",
  seven_day: "seven_day",
  seven_day_opus: "seven_day_opus",
  seven_day_sonnet: "seven_day_sonnet",
}

/**
 * Merge a single-window sparse push into an existing Claude snapshot. The
 * pushed `utilization` is a 0–1 fraction (from the response header), unlike the
 * 0–100 `get_usage` percentages, so we scale it. Only the binding window is
 * updated; other windows keep their last recordedAt (honest staleness).
 */
export function mergeClaudeRateLimitPush(
  prev: ProviderUsageSnapshot | null,
  info: ClaudeRateLimitInfoRaw,
  now: string,
): ProviderUsageSnapshot {
  const base: ProviderUsageSnapshot = prev ?? {
    provider: "claude",
    status: "ok",
    plan: null,
    windows: [],
    credits: null,
    detail: null,
    updatedAt: null,
  }

  const type = info.rateLimitType
  if (!type || type === "overage") {
    // Nothing window-specific to merge (overage handled via credits elsewhere).
    return base
  }
  const id = CLAUDE_PUSH_WINDOW_IDS[type] ?? type
  const usedPercent = info.utilization != null && Number.isFinite(info.utilization)
    ? clampPercent(info.utilization * 100)
    : null
  const resetsAt = unixSecondsToIso(info.resetsAt)

  const windows = [...base.windows]
  const existingIndex = windows.findIndex((w) => w.id === id)
  const existing = windows[existingIndex]
  // A push can carry only a reset time, so the last known figure and its own recordedAt survive it.
  const keepPrevious = usedPercent === null && existing?.usedPercent != null
  const merged: UsageLimitWindow = {
    id,
    label: claudeWindowLabel(id),
    usedPercent: keepPrevious ? existing.usedPercent : usedPercent,
    resetsAt: resetsAt ?? existing?.resetsAt ?? null,
    windowMinutes: claudeWindowMinutes(id),
    modelLabel: claudeWindowModelLabel(id),
    recordedAt: keepPrevious ? existing.recordedAt : now,
    source: keepPrevious ? existing.source : "turn_push",
  }
  if (existingIndex >= 0) {
    windows[existingIndex] = merged
  } else {
    windows.push(merged)
  }

  const snapshot: ProviderUsageSnapshot = {
    ...base,
    status: "ok",
    windows,
    detail: null,
  }
  snapshot.updatedAt = latestRecordedAt(snapshot)
  return snapshot
}

function parseDecimal(value: string | number | null | undefined): number | null {
  if (value == null) return null
  const parsed = typeof value === "number" ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * A Codex bucket's credits entry: the Enterprise spend cap (`individualLimit`)
 * when present, else the bare balance/unlimited flags. The cap's reset is the
 * real one from the API, so it goes in `resetsAt`.
 */
function codexCredits(bucket: CodexRateLimitSnapshotRaw, now: string, source: UsageLimitSource): UsageLimitCredits | null {
  const cap = bucket.individualLimit
  const limitAmount = parseDecimal(cap?.limit)
  if (cap && limitAmount !== null) {
    const usedAmount = parseDecimal(cap.used)
    // Used/limit is exact where remainingPercent is a rounded integer.
    const usedPercent = usedAmount !== null && limitAmount > 0
      ? clampPercent((usedAmount / limitAmount) * 100)
      : clampPercent(cap.remainingPercent != null ? 100 - cap.remainingPercent : null)
    return {
      label: "Monthly spend limit",
      usedPercent,
      usedAmount,
      limitAmount,
      currency: "USD",
      detail: null,
      resetsAt: unixSecondsToIso(cap.resetsAt),
      ...(bucket.spendControlReached ? { limitReached: true } : {}),
      recordedAt: now,
      source,
    }
  }
  if (bucket.credits && (bucket.credits.hasCredits || bucket.credits.unlimited)) {
    return {
      label: "Credits",
      usedPercent: null,
      usedAmount: null,
      limitAmount: null,
      currency: null,
      // Codex reports balance as an opaque string; pass it through.
      detail: bucket.credits.unlimited ? "Unlimited" : bucket.credits.balance ?? null,
      recordedAt: now,
      source,
    }
  }
  return null
}

function codexBucketWindows(
  bucket: CodexRateLimitSnapshotRaw,
  keyPrefix: string,
  now: string,
  source: UsageLimitSource,
  labelSuffix: string,
  modelLabel: string | null,
): UsageLimitWindow[] {
  const windows: UsageLimitWindow[] = []
  // primary/secondary are positional slots, not fixed periods: a plan with one
  // window reports it as primary whatever its duration.
  for (const slot of ["primary", "secondary"] as const) {
    const window = bucket[slot]
    if (!window) continue
    windows.push({
      id: `${keyPrefix}:${slot}`,
      label: codexWindowLabel(window.windowDurationMins, labelSuffix),
      usedPercent: clampPercent(window.usedPercent),
      resetsAt: unixSecondsToIso(window.resetsAt),
      windowMinutes: window.windowDurationMins ?? null,
      modelLabel,
      recordedAt: now,
      source,
    })
  }
  return windows
}

export function normalizeCodexRateLimits(
  raw: CodexRateLimitsRaw | null,
  now: string,
  source: UsageLimitSource = "on_demand",
): ProviderUsageSnapshot {
  const base: ProviderUsageSnapshot = {
    provider: "codex",
    status: "unknown",
    plan: null,
    windows: [],
    credits: null,
    detail: null,
    updatedAt: null,
  }

  if (!raw) {
    return { ...base, status: "unavailable", detail: "Could not read Codex usage." }
  }

  const buckets = raw.rateLimitsByLimitId && Object.keys(raw.rateLimitsByLimitId).length > 0
    ? Object.entries(raw.rateLimitsByLimitId).filter((entry): entry is [string, CodexRateLimitSnapshotRaw] => Boolean(entry[1]))
    : raw.rateLimits
      ? [[raw.rateLimits.limitId ?? "codex", raw.rateLimits] as [string, CodexRateLimitSnapshotRaw]]
      : []

  // The default "codex" (All models) bucket always renders first; named
  // model-specific lanes (e.g. Spark) follow. Object key order isn't
  // guaranteed and turn-push merges can reorder, so pin it explicitly.
  buckets.sort(([a], [b]) => {
    if (a === "codex") return -1
    if (b === "codex") return 1
    return a.localeCompare(b)
  })

  if (buckets.length === 0) {
    return {
      ...base,
      status: "unavailable",
      detail: "No rate-limit windows reported (sign in to Codex with a ChatGPT plan).",
    }
  }

  const windows: UsageLimitWindow[] = []
  let plan: string | null = null
  let credits: UsageLimitCredits | null = null
  const multiple = buckets.length > 1

  for (const [limitId, bucket] of buckets) {
    plan = plan ?? bucket.planType ?? null
    // The default bucket ("codex") has no limitName; named buckets are
    // model-specific lanes whose limitName is a model id — run it through the
    // shared model-label formatter so "GPT-5.3-Codex-Spark" → "GPT 5.3 Codex
    // Spark", matching the rest of the app.
    const modelLabel = bucket.limitName ? deriveModelLabel(bucket.limitName) : null
    const suffix = !multiple
      ? ""
      : modelLabel
        ?? (limitId === "codex" ? "All models" : limitId)
    windows.push(...codexBucketWindows(bucket, limitId, now, source, suffix, modelLabel))
    const bucketCredits = codexCredits(bucket, now, source)
    // A spend cap outranks a bare balance from an earlier bucket.
    if (bucketCredits && (!credits || (credits.usedPercent === null && bucketCredits.usedPercent !== null))) {
      credits = bucketCredits
    }
    if (!credits && bucket.credits && (bucket.credits.hasCredits || bucket.credits.unlimited)) {
      credits = {
        label: "Credits",
        usedPercent: null,
        usedAmount: null,
        limitAmount: null,
        currency: null,
        // Codex reports balance as an opaque string; pass it through.
        detail: bucket.credits.unlimited ? "Unlimited" : bucket.credits.balance ?? null,
        recordedAt: now,
        source,
      }
    }
  }

  // Enterprise plans report no windows, only the spend cap.
  const hasLimits = windows.length > 0 || credits?.usedPercent != null
  const snapshot: ProviderUsageSnapshot = {
    ...base,
    status: hasLimits ? "ok" : "unavailable",
    plan,
    windows,
    credits,
    detail: hasLimits ? null : "No rate-limit windows reported.",
  }
  snapshot.updatedAt = latestRecordedAt(snapshot)
  return snapshot
}

/** Merge a sparse pushed Codex snapshot into the previous full read. */
export function mergeCodexRateLimitPush(
  prev: ProviderUsageSnapshot | null,
  raw: CodexRateLimitSnapshotRaw,
  now: string,
): ProviderUsageSnapshot {
  const fresh = normalizeCodexRateLimits(
    { rateLimits: raw },
    now,
    "turn_push",
  )
  if (!prev || (prev.windows.length === 0 && !prev.credits)) return fresh

  // A push without the spend cap (just a balance flag, or nothing) must not
  // wipe a cap we already read.
  const credits = fresh.credits && (fresh.credits.usedPercent !== null || prev.credits?.usedPercent == null)
    ? fresh.credits
    : prev.credits ?? fresh.credits

  // Overlay fresh windows onto prev by id; keep prev windows the push omitted.
  const byId = new Map(prev.windows.map((w) => [w.id, w]))
  for (const w of fresh.windows) byId.set(w.id, w)
  const snapshot: ProviderUsageSnapshot = {
    ...prev,
    status: "ok",
    plan: fresh.plan ?? prev.plan,
    windows: [...byId.values()],
    credits,
    detail: null,
  }
  snapshot.updatedAt = latestRecordedAt(snapshot)
  return snapshot
}

export interface GrokUsageRaw {
  billing: GrokBillingRaw
  user: GrokUserRaw
}

export function normalizeGrokAccountUsage(
  raw: GrokUsageRaw | null,
  now: string,
  source: UsageLimitSource = "on_demand",
): ProviderUsageSnapshot {
  const base: ProviderUsageSnapshot = {
    provider: "grok",
    status: "unknown",
    plan: null,
    windows: [],
    credits: null,
    detail: null,
    updatedAt: null,
  }
  if (!raw) {
    return { ...base, status: "unavailable", detail: "Could not read Grok usage. Sign in with grok login." }
  }

  const plan = raw.user.subscriptionTier ?? null
  const windows: UsageLimitWindow[] = grokProductUsageWindows(raw.billing).map((window) => ({
    id: window.id,
    label: window.label,
    usedPercent: window.usedPercent == null || !Number.isFinite(window.usedPercent)
      ? null
      : Math.max(0, Math.min(100, window.usedPercent)),
    resetsAt: window.resetsAt,
    recordedAt: now,
    source,
    windowMinutes: null,
    modelLabel: null,
  }))

  const onDemandUsed = moneyVal(raw.billing.config?.onDemandUsed)
  const onDemandCap = moneyVal(raw.billing.config?.onDemandCap)
  const prepaid = moneyVal(raw.billing.config?.prepaidBalance)
  let credits: UsageLimitCredits | null = null
  if ((onDemandCap != null && onDemandCap > 0) || (prepaid != null && prepaid > 0)) {
    credits = {
      label: prepaid && prepaid > 0 ? "Prepaid balance" : "On-demand",
      usedPercent: onDemandCap && onDemandCap > 0 && onDemandUsed != null
        ? Math.max(0, Math.min(100, (onDemandUsed / onDemandCap) * 100))
        : null,
      usedAmount: onDemandUsed,
      limitAmount: onDemandCap,
      currency: "USD",
      detail: prepaid && prepaid > 0 ? `Prepaid $${prepaid}` : null,
      recordedAt: now,
      source,
    }
  }

  const snapshot: ProviderUsageSnapshot = {
    ...base,
    status: windows.length > 0 ? "ok" : "unavailable",
    plan,
    windows,
    credits,
    detail: windows.length > 0 ? null : "No Grok usage windows reported.",
  }
  snapshot.updatedAt = latestRecordedAt(snapshot)
  return snapshot
}

export function normalizeAntigravityUsage(
  groups: AntigravityUsageGroup[] | null,
  now: string,
  source: UsageLimitSource = "on_demand",
): ProviderUsageSnapshot {
  const base: ProviderUsageSnapshot = {
    provider: "antigravity",
    status: "unknown",
    plan: null,
    windows: [],
    credits: null,
    detail: null,
    updatedAt: null,
  }
  if (!groups) {
    return { ...base, status: "unavailable", detail: "Sign in to Antigravity to see usage limits." }
  }
  const windows: UsageLimitWindow[] = groups.flatMap((group) => group.buckets.map((bucket) => ({
    id: bucket.id,
    label: `${bucket.window === "5h" ? "5-hour" : bucket.window === "weekly" ? "Weekly" : bucket.name} · ${group.name}`,
    usedPercent: bucket.remainingFraction == null
      ? null
      : Math.max(0, Math.min(100, (1 - bucket.remainingFraction) * 100)),
    resetsAt: bucket.resetTime,
    recordedAt: now,
    source,
  })))
  const snapshot: ProviderUsageSnapshot = {
    ...base,
    status: windows.length > 0 ? "ok" : "unavailable",
    windows,
    detail: windows.length > 0 ? null : "No Antigravity usage windows reported.",
  }
  snapshot.updatedAt = latestRecordedAt(snapshot)
  return snapshot
}

export function normalizeCursorUsageLimits(
  raw: CursorUsageRaw | null,
  now: string,
  source: UsageLimitSource = "on_demand",
): ProviderUsageSnapshot {
  const base: ProviderUsageSnapshot = {
    provider: "cursor",
    status: "unknown",
    plan: null,
    windows: [],
    credits: null,
    detail: null,
    updatedAt: null,
  }

  if (!raw?.currentPeriodUsage) {
    return { ...base, status: "unavailable", detail: "Could not read Cursor usage." }
  }

  const period = raw.currentPeriodUsage
  const plan = raw.planInfo?.planInfo?.planName ?? null
  const planUsage = period.planUsage

  if (period.enabled === false || !planUsage) {
    return {
      ...base,
      status: "unavailable",
      plan,
      detail: "Plan limits are not available for this account (sign in with cursor-agent login).",
    }
  }

  const resetsAt = cursorEpochMillisToIso(
    period.billingCycleEnd ?? raw.planInfo?.planInfo?.billingCycleEnd,
  )

  const windows: UsageLimitWindow[] = []
  if (planUsage.autoPercentUsed != null) {
    windows.push({
      id: "cursor_models",
      label: "Cursor Models",
      usedPercent: clampPercent(planUsage.autoPercentUsed),
      resetsAt,
      windowMinutes: null,
      modelLabel: null,
      recordedAt: now,
      source,
    })
  }
  if (planUsage.apiPercentUsed != null) {
    windows.push({
      id: "other_models",
      label: "Other Models",
      usedPercent: clampPercent(planUsage.apiPercentUsed),
      resetsAt,
      windowMinutes: null,
      modelLabel: null,
      recordedAt: now,
      source,
    })
  }

  let credits: UsageLimitCredits | null = null
  const hardLimit = raw.hardLimit
  const spend = period.spendLimitUsage
  const onDemandBlocked = hardLimit?.noUsageBasedAllowed === true
  const usedCents = spend?.individualUsed
  // `individualLimit` covers a personal account; a team/pooled account instead
  // reports its shared cap in `pooledLimit` with `individualLimit` unset. This
  // is an unofficial, undocumented endpoint and we don't have a real pooled
  // account to confirm `individualUsed` is still the right numerator against
  // it — falling back to it is a best-effort improvement over ignoring
  // `pooledLimit` entirely, not a verified-correct reading.
  const limitCents = spend?.individualLimit
    ?? spend?.pooledLimit
    ?? (hardLimit?.hardLimit != null && hardLimit.hardLimit > 0 ? hardLimit.hardLimit * 100 : null)

  if (!onDemandBlocked && (usedCents != null || (limitCents != null && limitCents > 0))) {
    const usedAmount = cursorCentsToDollars(usedCents)
    const limitAmount = cursorCentsToDollars(limitCents)
    credits = {
      label: "On-demand",
      usedPercent: usedAmount != null && limitAmount != null && limitAmount > 0
        ? clampPercent((usedAmount / limitAmount) * 100)
        : null,
      usedAmount,
      limitAmount,
      currency: "USD",
      detail: null,
      recordedAt: now,
      source,
    }
  }

  const snapshot: ProviderUsageSnapshot = {
    ...base,
    status: windows.length > 0 || credits ? "ok" : "unavailable",
    plan,
    windows,
    credits,
    detail: windows.length > 0 || credits ? null : "No plan limit windows reported.",
  }
  snapshot.updatedAt = latestRecordedAt(snapshot)
  return snapshot
}

function staticProviderSnapshot(provider: AgentProvider): ProviderUsageSnapshot {
  if (provider === "pi") {
    return {
      provider,
      status: "not_applicable",
      plan: null,
      windows: [],
      credits: null,
      detail: "Pi runs through the Model Registry (pay-per-token). No subscription limits to show.",
      updatedAt: null,
    }
  }
  if (provider === "grok" || provider === "antigravity") {
    return {
      provider,
      status: "unknown",
      plan: null,
      windows: [],
      credits: null,
      detail: null,
      updatedAt: null,
    }
  }
  // Cursor may stay unavailable until its CLI reports an authenticated session.
  return {
    provider,
    status: "unavailable",
    plan: null,
    windows: [],
    credits: null,
    detail: "Usage limits for Cursor are not available yet.",
    updatedAt: null,
  }
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

const PROVIDER_ORDER: AgentProvider[] = ["claude", "codex", "cursor", "grok", "antigravity", "pi"]

/** Non-forced refreshes within this window reuse the last read (probes are pricey). */
const REFRESH_TTL_MS = 60_000

interface UsageLimitsFile {
  version?: number
  providers?: Partial<Record<AgentProvider, ProviderUsageSnapshot>>
}

export interface UsageLimitsManagerDeps {
  /** Fetch a fresh Claude usage read, or null when unavailable. */
  fetchClaudeUsage?: () => Promise<ClaudeUsageRaw | null>
  /** Fetch a fresh Codex rate-limit read, or null when unavailable. */
  fetchCodexRateLimits?: () => Promise<CodexRateLimitsRaw | null>
  /** Fetch a fresh Cursor usage read, or null when unavailable. */
  fetchCursorUsage?: () => Promise<CursorUsageRaw | null>
  /** Fetch Grok Build billing + subscription from cli-chat-proxy. */
  fetchGrokUsage?: () => Promise<GrokUsageRaw | null>
  /** `agy usage --json`, parsed; null when signed out. */
  fetchAntigravityUsage?: () => Promise<AntigravityUsageGroup[] | null>
  now?: () => Date
}

export class UsageLimitsManager {
  readonly filePath: string
  private readonly deps: UsageLimitsManagerDeps
  private snapshots = new Map<AgentProvider, ProviderUsageSnapshot>()
  private readonly listeners = new Set<(snapshot: UsageLimitsSnapshot) => void>()
  private refreshInFlight: Promise<void> | null = null
  private lastRefreshAt: number | null = null
  /** Serializes disk writes so overlapping saves can't interleave. */
  private persistChain: Promise<void> = Promise.resolve()

  constructor(filePath: string, deps: UsageLimitsManagerDeps = {}) {
    this.filePath = filePath
    this.deps = deps
    for (const provider of PROVIDER_ORDER) {
      this.snapshots.set(provider, staticProviderSnapshot(provider))
    }
    // claude/codex start "unknown" until first fetch.
    this.snapshots.set("claude", {
      provider: "claude", status: "unknown", plan: null, windows: [], credits: null, detail: null, updatedAt: null,
    })
    this.snapshots.set("codex", {
      provider: "codex", status: "unknown", plan: null, windows: [], credits: null, detail: null, updatedAt: null,
    })
    this.snapshots.set("cursor", {
      provider: "cursor", status: "unknown", plan: null, windows: [], credits: null, detail: null, updatedAt: null,
    })
  }

  private nowIso() {
    return (this.deps.now?.() ?? new Date()).toISOString()
  }

  async initialize() {
    await mkdir(path.dirname(this.filePath), { recursive: true })
    try {
      const text = await readFile(this.filePath, "utf8")
      if (text.trim()) {
        const parsed = JSON.parse(text) as UsageLimitsFile
        for (const provider of ["claude", "codex", "cursor", "grok", "antigravity"] as const) {
          const persisted = parsed.providers?.[provider]
          if (persisted && typeof persisted === "object") {
            // Mark persisted windows as cache-sourced so the UI can show staleness.
            // Fields added after a cache was written come back undefined.
            this.snapshots.set(provider, {
              ...persisted,
              windows: persisted.windows?.map((w) => ({
                ...w,
                windowMinutes: w.windowMinutes ?? null,
                modelLabel: w.modelLabel ?? null,
                source: "cache" as const,
              })) ?? [],
              credits: persisted.credits ? { ...persisted.credits, source: "cache" } : null,
            })
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT" && !(error instanceof SyntaxError)) {
        console.warn(`${LOG_PREFIX} Failed to load usage-limits cache:`, error)
      }
    }
  }

  dispose() {
    this.listeners.clear()
  }

  getSnapshot(): UsageLimitsSnapshot {
    return {
      providers: PROVIDER_ORDER.map((provider) => this.snapshots.get(provider)!),
    }
  }

  onChange(listener: (snapshot: UsageLimitsSnapshot) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit() {
    const snapshot = this.getSnapshot()
    for (const listener of this.listeners) listener(snapshot)
  }

  private setProvider(provider: AgentProvider, snapshot: ProviderUsageSnapshot) {
    this.snapshots.set(provider, snapshot)
    this.persistChain = this.persistChain.then(() => this.persist())
    this.emit()
  }

  /** Record a pushed Claude rate-limit event (single binding window). */
  recordClaudeRateLimitPush(info: ClaudeRateLimitInfoRaw) {
    const prev = this.snapshots.get("claude") ?? null
    this.setProvider("claude", mergeClaudeRateLimitPush(prev, info, this.nowIso()))
  }

  /** Record a pushed Codex rate-limit snapshot (sparse). */
  recordCodexRateLimitPush(raw: CodexRateLimitSnapshotRaw) {
    const prev = this.snapshots.get("codex") ?? null
    this.setProvider("codex", mergeCodexRateLimitPush(prev, raw, this.nowIso()))
  }

  /**
   * On-demand refresh of claude, codex, cursor and grok; coalesces concurrent calls. Reads may
   * spawn short-lived harness probe processes, so non-forced calls (e.g. every
   * usage-limits subscription) are throttled to once per TTL — the explicit
   * Refresh button passes force.
   */
  async refresh(options: { force?: boolean } = {}): Promise<void> {
    if (this.refreshInFlight) return this.refreshInFlight
    if (!options.force && this.lastRefreshAt !== null) {
      const age = (this.deps.now?.() ?? new Date()).getTime() - this.lastRefreshAt
      if (age < REFRESH_TTL_MS) return
    }
    this.refreshInFlight = this.doRefresh().finally(() => {
      this.refreshInFlight = null
    })
    return this.refreshInFlight
  }

  private async doRefresh() {
    await Promise.all([this.refreshClaude(), this.refreshCodex(), this.refreshCursor(), this.refreshGrok(), this.refreshAntigravity()])
    this.lastRefreshAt = (this.deps.now?.() ?? new Date()).getTime()
    // Make refresh() a durable point: the persisted cache reflects this read.
    await this.persistChain
  }

  /**
   * Apply a fresh read, but never let a failed read wipe last-known data: when
   * the fresh snapshot has no windows and the previous one does, keep the
   * previous windows/credits (their recordedAt timestamps communicate the
   * staleness) and only surface the failure detail.
   */
  private applyRefreshed(provider: AgentProvider, fresh: ProviderUsageSnapshot) {
    const prev = this.snapshots.get(provider)
    if (fresh.status !== "ok" && prev && prev.windows.length > 0) {
      this.setProvider(provider, { ...prev, detail: fresh.detail })
      return
    }
    this.setProvider(provider, fresh)
  }

  private async refreshClaude() {
    if (!this.deps.fetchClaudeUsage) return
    try {
      const raw = await this.deps.fetchClaudeUsage()
      this.applyRefreshed("claude", normalizeClaudeUsage(raw, this.nowIso()))
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.applyRefreshed("claude", {
        provider: "claude", status: "unavailable", plan: null, windows: [], credits: null,
        detail: `Failed to read Claude usage: ${detail}`, updatedAt: null,
      })
    }
  }

  private async refreshCodex() {
    if (!this.deps.fetchCodexRateLimits) return
    try {
      const raw = await this.deps.fetchCodexRateLimits()
      this.applyRefreshed("codex", normalizeCodexRateLimits(raw, this.nowIso()))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const isAuth = /chatgpt|auth|login|sign/i.test(message)
      this.applyRefreshed("codex", {
        provider: "codex", status: "unavailable", plan: null, windows: [], credits: null,
        detail: isAuth
          ? "Sign in to Codex with a ChatGPT plan to see limits (API-key auth has no limits)."
          : `Failed to read Codex usage: ${message}`,
        updatedAt: null,
      })
    }
  }

  private async refreshGrok() {
    if (!this.deps.fetchGrokUsage) return
    try {
      const raw = await this.deps.fetchGrokUsage()
      this.applyRefreshed("grok", normalizeGrokAccountUsage(raw, this.nowIso()))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const isAuth = /401|403|auth|login|sign/i.test(message)
      this.applyRefreshed("grok", {
        provider: "grok", status: "unavailable", plan: null, windows: [], credits: null,
        detail: isAuth
          ? "Sign in to Grok Build to see usage limits."
          : `Failed to read Grok usage: ${message}`,
        updatedAt: null,
      })
    }
  }

  private async refreshAntigravity() {
    if (!this.deps.fetchAntigravityUsage) return
    try {
      const groups = await this.deps.fetchAntigravityUsage()
      this.applyRefreshed("antigravity", normalizeAntigravityUsage(groups, this.nowIso()))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Not installed is not a failure to report: the card stays empty.
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return
      this.applyRefreshed("antigravity", {
        provider: "antigravity", status: "unavailable", plan: null, windows: [], credits: null,
        detail: `Failed to read Antigravity usage: ${message}`,
        updatedAt: null,
      })
    }
  }

  private async refreshCursor() {
    if (!this.deps.fetchCursorUsage) return
    try {
      const raw = await this.deps.fetchCursorUsage()
      if (!raw) {
        this.applyRefreshed("cursor", {
          provider: "cursor",
          status: "unavailable",
          plan: null,
          windows: [],
          credits: null,
          detail: "Sign in to Cursor with cursor-agent login to see limits (API-key auth has no subscription limits).",
          updatedAt: null,
        })
        return
      }
      this.applyRefreshed("cursor", normalizeCursorUsageLimits(raw, this.nowIso()))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const isAuth = /auth|login|sign|not logged/i.test(message)
      this.applyRefreshed("cursor", {
        provider: "cursor", status: "unavailable", plan: null, windows: [], credits: null,
        detail: isAuth
          ? "Sign in to Cursor with cursor-agent login to see limits (API-key auth has no subscription limits)."
          : `Failed to read Cursor usage: ${message}`,
        updatedAt: null,
      })
    }
  }

  private async persist() {
    const file: UsageLimitsFile = {
      version: 1,
      providers: {
        claude: this.snapshots.get("claude"),
        codex: this.snapshots.get("codex"),
        cursor: this.snapshots.get("cursor"),
        grok: this.snapshots.get("grok"),
        antigravity: this.snapshots.get("antigravity"),
      },
    }
    try {
      await writeFile(this.filePath, `${JSON.stringify(file, null, 2)}\n`, "utf8")
    } catch (error) {
      console.warn(`${LOG_PREFIX} Failed to persist usage-limits cache:`, error)
    }
  }
}
