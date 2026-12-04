import {
  DEFAULT_CLAUDE_MODEL_OPTIONS,
  DEFAULT_CODEX_MODEL_OPTIONS,
  DEFAULT_CURSOR_MODEL_OPTIONS,
  isClaudeReasoningEffort,
  isCodexReasoningEffort,
  isGrokReasoningEffort,
  isPiReasoningEffort,
  normalizeAntigravityModelId,
  normalizeAntigravityReasoningEffort,
  normalizeClaudeFastMode,
  normalizeClaudeModelId,
  normalizeCodexModelId,
  normalizeCodexReasoningEffort,
  normalizeCursorModelId,
  normalizeGrokModelId,
  normalizeGrokReasoningEffort,
  normalizePiModelId,
  normalizePiReasoningEffort,
  supportsClaudeMaxReasoningEffort,
  type AgentProvider,
  type AntigravityModelOptions,
  type AppSettingsPatch,
  type ChatProviderPreferences,
  type ClaudeModelOptions,
  type CodexModelOptions,
  type CursorModelOptions,
  type GrokModelOptions,
  type PiModelOptions,
  type ProviderPreference,
} from "./types"

// The single home for provider-preference normalization, shared by the server
// (settings file JSON in app-settings.ts) and the client (persisted composer
// state in chatPreferencesStore.ts, optimistic patches in appSettingsStore.ts).

/**
 * Loose model-options shape accepted by the provider preference normalizers.
 * Fields are `unknown` because inputs range from typed ProviderPreference
 * values to raw JSON read off disk; each normalizer validates what it uses.
 */
export type ProviderModelOptionsInput = {
  reasoningEffort?: unknown
  fastMode?: unknown
}

/**
 * Loose provider preference shape accepted by the normalizers: current
 * ProviderPreference values, persisted composer states, legacy persisted
 * shapes (with a top-level `effort`), and untrusted settings-file JSON are
 * all assignable to it.
 */
export type ProviderPreferenceInput = {
  model?: unknown
  effort?: unknown
  modelOptions?: ProviderModelOptionsInput
  planMode?: unknown
  autoPlan?: unknown
}

function modelIdFromInput(value?: ProviderPreferenceInput): string | undefined {
  return typeof value?.model === "string" ? value.model : undefined
}

export function normalizeClaudePreference(value?: ProviderPreferenceInput): ProviderPreference<ClaudeModelOptions> {
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  const normalizedEffort = isClaudeReasoningEffort(reasoningEffort)
    ? reasoningEffort
    : isClaudeReasoningEffort(value?.effort)
      ? value.effort
      : DEFAULT_CLAUDE_MODEL_OPTIONS.reasoningEffort
  const model = normalizeClaudeModelId(modelIdFromInput(value))

  return {
    model,
    modelOptions: {
      reasoningEffort: !supportsClaudeMaxReasoningEffort(model) && normalizedEffort === "max" ? "high" : normalizedEffort,
      fastMode: normalizeClaudeFastMode(model, value?.modelOptions?.fastMode),
    },
    planMode: value?.planMode === true,
    // Absent (older settings files / persisted composer state) means Full
    // Access, which is the intended default — nobody is silently left in the
    // legacy Auto Plan behaviour.
    autoPlan: value?.autoPlan === true,
  }
}

export function normalizeCodexPreference(value?: ProviderPreferenceInput): ProviderPreference<CodexModelOptions> {
  const model = normalizeCodexModelId(modelIdFromInput(value))
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  return {
    model,
    modelOptions: {
      reasoningEffort: normalizeCodexReasoningEffort(
        model,
        isCodexReasoningEffort(reasoningEffort) ? reasoningEffort : value?.effort,
      ),
      fastMode: typeof value?.modelOptions?.fastMode === "boolean"
        ? value.modelOptions.fastMode
        : DEFAULT_CODEX_MODEL_OPTIONS.fastMode,
    },
    planMode: value?.planMode === true,
    autoPlan: false,
  }
}

export function normalizeCursorPreference(value?: ProviderPreferenceInput): ProviderPreference<CursorModelOptions> {
  return {
    model: normalizeCursorModelId(modelIdFromInput(value)),
    modelOptions: {
      fastMode: typeof value?.modelOptions?.fastMode === "boolean"
        ? value.modelOptions.fastMode
        : DEFAULT_CURSOR_MODEL_OPTIONS.fastMode,
    },
    planMode: false,
    autoPlan: false,
  }
}

export function normalizePiPreference(value?: ProviderPreferenceInput): ProviderPreference<PiModelOptions> {
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  return {
    model: normalizePiModelId(value?.model),
    modelOptions: {
      reasoningEffort: normalizePiReasoningEffort(
        isPiReasoningEffort(reasoningEffort) ? reasoningEffort : value?.effort,
      ),
    },
    planMode: false,
    autoPlan: false,
  }
}

export function normalizeGrokPreference(value?: ProviderPreferenceInput): ProviderPreference<GrokModelOptions> {
  const reasoningEffort = value?.modelOptions?.reasoningEffort
  return {
    model: normalizeGrokModelId(modelIdFromInput(value)),
    modelOptions: {
      reasoningEffort: normalizeGrokReasoningEffort(
        isGrokReasoningEffort(reasoningEffort) ? reasoningEffort : value?.effort,
      ),
    },
    planMode: value?.planMode === true,
    autoPlan: false,
  }
}

export function normalizeAntigravityPreference(
  value?: ProviderPreferenceInput,
): ProviderPreference<AntigravityModelOptions> {
  const model = normalizeAntigravityModelId(modelIdFromInput(value))
  return {
    model,
    modelOptions: {
      // Against the static catalog only: a model `agy models` added later
      // keeps the effort as given, and the turn clamps it to the live list.
      reasoningEffort: normalizeAntigravityReasoningEffort(
        model,
        value?.modelOptions?.reasoningEffort ?? value?.effort,
      ),
    },
    planMode: value?.planMode === true,
    autoPlan: false,
  }
}

// Exhaustive provider dispatch: the record is keyed by AgentProvider, so adding a
// provider to AgentProvider forces a new entry here instead of silently falling
// through to one provider's branch.
export const PROVIDER_NORMALIZERS: {
  [TProvider in AgentProvider]: (value?: ProviderPreferenceInput) => ChatProviderPreferences[TProvider]
} = {
  claude: normalizeClaudePreference,
  codex: normalizeCodexPreference,
  cursor: normalizeCursorPreference,
  grok: normalizeGrokPreference,
  antigravity: normalizeAntigravityPreference,
  pi: normalizePiPreference,
}

export function normalizeProviderPreference<TProvider extends AgentProvider>(
  provider: TProvider,
  value?: ProviderPreferenceInput
): ChatProviderPreferences[TProvider] {
  return PROVIDER_NORMALIZERS[provider](value)
}

export function normalizeProviderDefaults(
  value?: Partial<Record<AgentProvider, ProviderPreferenceInput | undefined>>
): ChatProviderPreferences {
  return {
    claude: normalizeClaudePreference(value?.claude),
    codex: normalizeCodexPreference(value?.codex),
    cursor: normalizeCursorPreference(value?.cursor),
    grok: normalizeGrokPreference(value?.grok),
    antigravity: normalizeAntigravityPreference(value?.antigravity),
    pi: normalizePiPreference(value?.pi),
  }
}

export function createDefaultProviderDefaults(): ChatProviderPreferences {
  // Normalizing an empty preference yields each provider's default model/options.
  return normalizeProviderDefaults()
}

/**
 * Deep-merges a providerDefaults patch over current preferences (per provider,
 * per modelOptions field). Used by the server's settings applyPatch and the
 * client's optimistic patch so both sides merge identically.
 */
export function mergeProviderDefaultsPatch(
  current: ChatProviderPreferences,
  patch: AppSettingsPatch["providerDefaults"]
): ChatProviderPreferences {
  return {
    claude: {
      ...current.claude,
      ...patch?.claude,
      modelOptions: {
        ...current.claude.modelOptions,
        ...patch?.claude?.modelOptions,
      },
    },
    codex: {
      ...current.codex,
      ...patch?.codex,
      modelOptions: {
        ...current.codex.modelOptions,
        ...patch?.codex?.modelOptions,
      },
    },
    cursor: {
      ...current.cursor,
      ...patch?.cursor,
      modelOptions: {
        ...current.cursor.modelOptions,
        ...patch?.cursor?.modelOptions,
      },
    },
    grok: {
      ...current.grok,
      ...patch?.grok,
      modelOptions: {
        ...current.grok.modelOptions,
        ...patch?.grok?.modelOptions,
      },
    },
    antigravity: {
      ...current.antigravity,
      ...patch?.antigravity,
      modelOptions: {
        ...current.antigravity.modelOptions,
        ...patch?.antigravity?.modelOptions,
      },
    },
    pi: {
      ...current.pi,
      ...patch?.pi,
      modelOptions: {
        ...current.pi.modelOptions,
        ...patch?.pi?.modelOptions,
      },
    },
  }
}
