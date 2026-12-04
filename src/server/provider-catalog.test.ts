import { afterEach, describe, expect, test } from "bun:test"
import {
  SERVER_PROVIDERS,
  applyClaudeSdkModels,
  applyCodexModels,
  applyCursorModels,
  applyAntigravityModels,
  applyGrokModels,
  applyPiFaveModels,
  cursorModelIdForOptions,
  normalizeAntigravityModelOptions,
  normalizeClaudeModelOptions,
  normalizeCodexModelOptions,
  normalizeCursorModelOptions,
  normalizeServerModel,
  resetServerProvidersForTests,
  serviceTierFromModelOptions,
} from "./provider-catalog"
import { DEFAULT_PI_FAVE_MODELS, DEFAULT_PI_MODEL, resolveClaudeApiModelId } from "../shared/types"

describe("provider catalog normalization", () => {
  afterEach(() => {
    resetServerProvidersForTests()
  })

  test("applyPiFaveModels replaces the pi picker and default model", () => {
    const changed = applyPiFaveModels([
      { label: "Fast Kimi", id: "moonshotai/kimi-k2.5:nitro" },
      { label: "Sonnet", id: "anthropic/claude-sonnet-5" },
    ])
    expect(changed).toBe(true)

    const pi = SERVER_PROVIDERS.find((provider) => provider.id === "pi")
    expect(pi?.defaultModel).toBe("moonshotai/kimi-k2.5:nitro")
    expect(pi?.models.map((model) => [model.id, model.label])).toEqual([
      ["moonshotai/kimi-k2.5:nitro", "Fast Kimi"],
      ["anthropic/claude-sonnet-5", "Sonnet"],
    ])

    // Arbitrary ids still pass through the server model normalizer.
    expect(normalizeServerModel("pi", "someone/else")).toBe("someone/else")
    // Re-applying the same faves reports no change.
    expect(applyPiFaveModels([
      { label: "Fast Kimi", id: "moonshotai/kimi-k2.5:nitro" },
      { label: "Sonnet", id: "anthropic/claude-sonnet-5" },
    ])).toBe(false)
  })

  test("applyPiFaveModels with an empty list restores the built-in defaults", () => {
    applyPiFaveModels([{ label: "Only", id: "x/y" }])
    const changed = applyPiFaveModels([])
    expect(changed).toBe(true)

    const pi = SERVER_PROVIDERS.find((provider) => provider.id === "pi")
    expect(pi?.defaultModel).toBe(DEFAULT_PI_MODEL)
    expect(pi?.models.map((model) => model.id)).toEqual(DEFAULT_PI_FAVE_MODELS.map((fave) => fave.id))
  })

  test("maps legacy Claude effort into shared model options", () => {
    expect(normalizeClaudeModelOptions("claude-opus-4-8", undefined, "max")).toEqual({
      reasoningEffort: "max",
      fastMode: false,
    })
  })

  test("normalizes Claude fast mode only for supported models", () => {
    const opus = normalizeClaudeModelOptions("claude-opus-4-8", {
      claude: { reasoningEffort: "high", fastMode: true },
    })
    expect(opus.fastMode).toBe(true)
    expect(serviceTierFromModelOptions(opus)).toBe("fast")

    // Sonnet does not support fast mode — the flag is dropped.
    expect(normalizeClaudeModelOptions("claude-sonnet-4-6", {
      claude: { reasoningEffort: "high", fastMode: true },
    }).fastMode).toBe(false)

    expect(serviceTierFromModelOptions(normalizeClaudeModelOptions("claude-opus-4-8", undefined))).toBeUndefined()
  })

  test("normalizes Codex model options and fast mode defaults", () => {
    expect(normalizeCodexModelOptions("gpt-5.6-sol", undefined)).toEqual({
      reasoningEffort: "medium",
      fastMode: false,
    })

    const normalized = normalizeCodexModelOptions("gpt-5.6-terra", {
      codex: {
        reasoningEffort: "xhigh",
        fastMode: true,
      },
    })

    expect(normalized).toEqual({
      reasoningEffort: "xhigh",
      fastMode: true,
    })
    expect(serviceTierFromModelOptions(normalized)).toBe("fast")

    // Fast mode is stripped at spawn time for models the Codex docs don't
    // list as supported (GPT-5.3 Codex, Codex Spark).
    expect(normalizeCodexModelOptions("gpt-5.3-codex", {
      codex: { reasoningEffort: "high", fastMode: true },
    }).fastMode).toBe(false)
    expect(normalizeCodexModelOptions("gpt-5.3-codex-spark", {
      codex: { reasoningEffort: "high", fastMode: true },
    }).fastMode).toBe(false)

    expect(normalizeCodexModelOptions("gpt-5.6-sol", {
      codex: { reasoningEffort: "ultra" },
    }).reasoningEffort).toBe("ultra")
    expect(normalizeCodexModelOptions("gpt-5.6-luna", {
      codex: { reasoningEffort: "ultra" },
    }).reasoningEffort).toBe("max")
    expect(normalizeCodexModelOptions("gpt-5.6-luna", undefined, "minimal").reasoningEffort).toBe("low")
  })

  test("normalizes Cursor model options and applies the fast model suffix", () => {
    expect(normalizeCursorModelOptions(undefined)).toEqual({ fastMode: false })
    expect(normalizeCursorModelOptions({ cursor: { fastMode: true } })).toEqual({ fastMode: true })

    expect(cursorModelIdForOptions("composer-2.5", { fastMode: false })).toBe("composer-2.5")
    expect(cursorModelIdForOptions("composer-2.5", { fastMode: true })).toBe("composer-2.5-fast")
    // Idempotent if the base id already carries the suffix.
    expect(cursorModelIdForOptions("composer-2.5-fast", { fastMode: true })).toBe("composer-2.5-fast")
  })

  test("applyAntigravityModels overlays `agy models`, each model with its own thinking levels", () => {
    const live = [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", isDefault: true },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", efforts: [] },
    ]
    expect(applyAntigravityModels(live)).toBe(true)

    const antigravity = SERVER_PROVIDERS.find((provider) => provider.id === "antigravity")!
    expect(antigravity.defaultModel).toBe("gemini-4-neon")
    expect(antigravity.models.map((model) => model.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator"])
    expect(antigravity.models[1]).toMatchObject({
      supportsEffort: true,
      supportedReasoningEfforts: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
      defaultReasoningEffort: "medium",
      contextWindowTokens: 1_048_576,
    })
    // No levels: an empty list, which is how the composer knows to hide the control.
    expect(antigravity.models[2]).toMatchObject({ supportsEffort: false, supportedReasoningEfforts: [] })
    expect(applyAntigravityModels(live)).toBe(false)

    // A level the model lacks falls to the model's default; one it has is kept.
    expect(normalizeAntigravityModelOptions("gemini-4-carbon", { antigravity: { reasoningEffort: "xhigh" } })).toEqual({ reasoningEffort: "medium" })
    expect(normalizeAntigravityModelOptions("gemini-4-neon", { antigravity: { reasoningEffort: "xhigh" } })).toEqual({ reasoningEffort: "xhigh" })
    expect(normalizeAntigravityModelOptions("gemini-4-neon", undefined, "low")).toEqual({ reasoningEffort: "low" })
    expect(normalizeServerModel("antigravity", "gemini-pro-orchestrator")).toBe("gemini-pro-orchestrator")
  })

  test("applyGrokModels overlays the live grok models list", () => {
    expect(applyGrokModels([
      { id: "grok-4.6", label: "Grok 4.6", isDefault: true },
      { id: "grok-4.5", label: "Grok 4.5" },
      { id: "grok-5", label: "Grok 5" },
    ])).toBe(true)

    const grok = SERVER_PROVIDERS.find((provider) => provider.id === "grok")
    expect(grok?.defaultModel).toBe("grok-4.6")
    expect(grok?.models.map((model) => model.id)).toEqual(["grok-4.6", "grok-4.5", "grok-5"])
    expect(normalizeServerModel("grok", "grok-5")).toBe("grok-5")
    expect(applyGrokModels([
      { id: "grok-4.6", label: "Grok 4.6", isDefault: true },
      { id: "grok-4.5", label: "Grok 4.5" },
      { id: "grok-5", label: "Grok 5" },
    ])).toBe(false)
  })

  test("resolves the Cursor default model through the server catalog", () => {
    // Exercises the catalog lookup + default fallback (throws if "cursor" is unregistered).
    expect(normalizeServerModel("cursor")).toBe("composer-2.5")
    expect(normalizeServerModel("cursor", "composer-2.5-fast")).toBe("composer-2.5")
    // Runtime-discovered ids (cursor-agent --list-models) pass through even
    // when the catalog overlay hasn't been applied — the CLI validates them.
    expect(normalizeServerModel("cursor", "gpt-5.3-codex-high")).toBe("gpt-5.3-codex-high")
  })

  test("applyCursorModels collapses -fast variants into the fast-mode toggle", () => {
    const listed = [
      { id: "auto", label: "Auto", isDefault: true },
      { id: "composer-2.5", label: "Composer 2.5" },
      { id: "composer-2.5-fast", label: "Composer 2.5 Fast" },
      { id: "claude-fable-5-thinking-high", label: "Fable 5 1M Thinking" },
    ]
    expect(applyCursorModels(listed)).toBe(true)

    const cursor = SERVER_PROVIDERS.find((provider) => provider.id === "cursor")
    // Kanna's default survives because the account still has it.
    expect(cursor?.defaultModel).toBe("composer-2.5")
    // Sorted by family: composer, then Anthropic, then "others" (auto).
    expect(cursor?.models.map((model) => [model.id, Boolean(model.supportsFastMode)])).toEqual([
      ["composer-2.5", true],
      ["claude-fable-5-thinking-high", false],
      ["auto", false],
    ])

    // The fast suffix only applies to models with a listed -fast variant.
    expect(cursorModelIdForOptions("composer-2.5", { fastMode: true })).toBe("composer-2.5-fast")
    expect(cursorModelIdForOptions("auto", { fastMode: true })).toBe("auto")
    // Models missing from the catalog keep the preference (the CLI validates).
    expect(cursorModelIdForOptions("gpt-5.2", { fastMode: true })).toBe("gpt-5.2-fast")

    // Re-applying the same list reports no change.
    expect(applyCursorModels(listed)).toBe(false)
  })

  test("applyCodexModels rebuilds the codex picker from the app-server list", () => {
    const listed = [
      {
        model: "gpt-6-astra",
        displayName: "GPT-6-Astra",
        isDefault: true,
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
          { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
          { reasoningEffort: "xhigh", description: "" },
          { reasoningEffort: "max", description: "Maximum reasoning depth" },
        ],
        serviceTiers: [{ id: "priority", name: "Fast" }],
      },
      {
        model: "gpt-5.6-sol",
        displayName: "GPT-5.6-Sol",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "" },
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
        ],
        additionalSpeedTiers: ["fast"],
      },
      {
        model: "gpt-5.3-codex-spark",
        displayName: "GPT-5.3-Codex-Spark",
        // A default the list does not carry falls back to the first effort.
        defaultReasoningEffort: "ultra",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }],
      },
    ]
    expect(applyCodexModels(listed)).toBe(true)

    const codex = SERVER_PROVIDERS.find((provider) => provider.id === "codex")
    // Kanna's default survives because the account still has it.
    expect(codex?.defaultModel).toBe("gpt-5.6-sol")
    expect(codex?.models).toEqual([
      {
        id: "gpt-6-astra",
        label: "GPT-6 Astra",
        supportsEffort: true,
        supportedReasoningEfforts: [
          { id: "low", label: "Low", description: "Fast responses with lighter reasoning" },
          { id: "high", label: "High", description: "Greater reasoning depth for complex problems" },
          { id: "xhigh", label: "Extra High" },
          { id: "max", label: "Max", description: "Maximum reasoning depth" },
        ],
        defaultReasoningEffort: "high",
        supportsFastMode: true,
      },
      {
        id: "gpt-5.6-sol",
        label: "GPT-5.6 Sol",
        supportsEffort: true,
        // Static aliases carry over so persisted "gpt-5.6" still resolves.
        aliases: ["gpt-5.6"],
        supportedReasoningEfforts: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "ultra", label: "Ultra", description: "Maximum reasoning with automatic task delegation" },
        ],
        defaultReasoningEffort: "medium",
        supportsFastMode: true,
      },
      {
        id: "gpt-5.3-codex-spark",
        label: "GPT-5.3 Codex Spark",
        supportsEffort: true,
        supportedReasoningEfforts: [{ id: "medium", label: "Medium" }],
        defaultReasoningEffort: "medium",
        supportsFastMode: false,
      },
    ])

    // Spawn-time options follow the live rows, not the static catalog.
    expect(normalizeServerModel("codex", "gpt-6-astra")).toBe("gpt-6-astra")
    expect(normalizeCodexModelOptions("gpt-6-astra", {
      codex: { reasoningEffort: "ultra", fastMode: true },
    })).toEqual({ reasoningEffort: "max", fastMode: true })
    expect(normalizeCodexModelOptions("gpt-5.3-codex-spark", {
      codex: { reasoningEffort: "high", fastMode: true },
    })).toEqual({ reasoningEffort: "medium", fastMode: false })

    // Re-applying the same list reports no change.
    expect(applyCodexModels(listed)).toBe(false)
  })

  test("applyCodexModels falls back to the server default and ignores empty lists", () => {
    expect(applyCodexModels([])).toBe(false)
    expect(applyCodexModels([{ model: "  " }])).toBe(false)

    applyCodexModels([
      { model: "gpt-6-astra", displayName: "GPT-6-Astra" },
      { model: "gpt-6-mini", isDefault: true },
    ])
    const codex = SERVER_PROVIDERS.find((provider) => provider.id === "codex")
    expect(codex?.defaultModel).toBe("gpt-6-mini")
    // No display name: derive one from the slug. No efforts: no selector.
    expect(codex?.models.map((model) => [model.id, model.label, model.supportsEffort])).toEqual([
      ["gpt-6-astra", "GPT-6 Astra", false],
      ["gpt-6-mini", "GPT 6 Mini", false],
    ])
  })

  test("applyCursorModels groups models by family and preserves CLI order within a group", () => {
    // Intentionally interleaved input across families and generations.
    applyCursorModels([
      { id: "gpt-5.6-sol-high", label: "GPT-5.6 Sol High" },
      { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro" },
      { id: "auto", label: "Auto", isDefault: true },
      { id: "claude-opus-4-8-max", label: "Opus 4.8 Max" },
      { id: "cursor-grok-4.5-high", label: "Grok 4.5" },
      { id: "composer-2.5", label: "Composer 2.5" },
      { id: "kimi-k2.7-code", label: "Kimi K2.7" },
      { id: "gpt-5.6-sol-low", label: "GPT-5.6 Sol Low" },
      { id: "glm-5.2-max", label: "GLM 5.2 Max" },
    ])
    const cursor = SERVER_PROVIDERS.find((provider) => provider.id === "cursor")
    expect(cursor?.models.map((model) => model.id)).toEqual([
      "composer-2.5",
      "claude-opus-4-8-max",
      // GPT family keeps its original relative order (High before Low).
      "gpt-5.6-sol-high",
      "gpt-5.6-sol-low",
      "kimi-k2.7-code",
      "glm-5.2-max",
      "cursor-grok-4.5-high",
      "gemini-3.1-pro",
      "auto",
    ])
  })

  test("applyCursorModels falls back to the CLI-marked default and ignores empty lists", () => {
    expect(applyCursorModels([])).toBe(false)

    applyCursorModels([
      { id: "gpt-5.2", label: "GPT-5.2" },
      { id: "auto", label: "Auto", isDefault: true },
    ])
    const cursor = SERVER_PROVIDERS.find((provider) => provider.id === "cursor")
    expect(cursor?.defaultModel).toBe("auto")
  })

  test("normalizes server model ids through the shared alias catalog", () => {
    expect(normalizeServerModel("codex")).toBe("gpt-5.6-sol")
    expect(normalizeServerModel("claude", "fable")).toBe("fable")
    expect(normalizeServerModel("claude", "opus")).toBe("opus")
    // Version-pinned ids persisted by older Kanna versions fold into the alias.
    expect(normalizeServerModel("claude", "claude-opus-4-8")).toBe("opus")
    expect(normalizeServerModel("claude", "claude-haiku-4-5-20251001")).toBe("haiku")
    expect(normalizeServerModel("codex", "gpt-5-codex")).toBe("gpt-5.3-codex")
    expect(normalizeServerModel("codex", "gpt-5.6")).toBe("gpt-5.6-sol")
  })

  test("runs Claude families with an opt-in 1M window at 1M", () => {
    expect(resolveClaudeApiModelId("opus")).toBe("opus[1m]")
    expect(resolveClaudeApiModelId("sonnet")).toBe("sonnet[1m]")
    // Version-pinned ids resolve their window via the family alias.
    expect(resolveClaudeApiModelId("claude-opus-4-8")).toBe("claude-opus-4-8[1m]")
    // Fable is 1M without the suffix; haiku has no 1M window.
    expect(resolveClaudeApiModelId("fable")).toBe("fable")
    expect(resolveClaudeApiModelId("haiku")).toBe("haiku")
  })

  test("rebuilds the Claude picker from the SDK model list, labeled by resolved model", () => {
    // A real supportedModels() shape: a "default" role row sharing its
    // resolved model with the "sonnet" row, versionless display names, no
    // fable row on this account.
    expect(applyClaudeSdkModels([
      { value: "default", resolvedModel: "claude-sonnet-5", displayName: "Default (recommended)", supportsEffort: true },
      { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", supportsEffort: true },
      { value: "opus", resolvedModel: "claude-opus-5", displayName: "Opus", supportsEffort: true, supportsFastMode: true },
      { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku" },
    ])).toBe(true)

    const claude = SERVER_PROVIDERS.find((provider) => provider.id === "claude")
    // One entry per family in static-catalog order; the "default" role row
    // folds into sonnet instead of appearing as its own entry, and fable is
    // absent because the account has no fable row.
    expect(claude?.models.map((model) => [model.id, model.label])).toEqual([
      ["opus", "Opus 5"],
      ["sonnet", "Sonnet 5"],
      ["haiku", "Haiku 4.5"],
    ])
    // The recommended ("default") row drives the default model.
    expect(claude?.defaultModel).toBe("sonnet")
    // Static per-family metadata the SDK doesn't report is preserved.
    const opus = claude?.models.find((model) => model.id === "opus")
    expect(opus?.supportsMaxReasoningEffort).toBe(true)
    expect(opus?.supportsFastMode).toBe(true)
    expect(opus?.contextWindowTokens).toBe(1_000_000)
    expect(opus?.apiModelSuffix).toBe("[1m]")
    expect(claude?.models.find((model) => model.id === "haiku")?.apiModelSuffix).toBeUndefined()
  })

  test("Claude rebuild keeps fable's fixed window, folds [1m] rows, and admits new families", () => {
    expect(applyClaudeSdkModels([
      { value: "fable", resolvedModel: "claude-fable-5", displayName: "Fable" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", supportsEffort: true },
      { value: "sonnet[1m]", resolvedModel: "claude-sonnet-5[1m]", displayName: "Sonnet (1M context)", supportsEffort: true },
      // A family Kanna has never heard of still gets a picker entry.
      { value: "nova", resolvedModel: "claude-nova-2", displayName: "Nova" },
    ])).toBe(true)

    const claude = SERVER_PROVIDERS.find((provider) => provider.id === "claude")
    expect(claude?.models.map((model) => [model.id, model.label])).toEqual([
      ["fable", "Fable 5"],
      ["sonnet", "Sonnet 5"],
      ["nova", "Nova 2"],
    ])
    // Fable keeps its pinned 1M window; the [1m] variant row folds into
    // sonnet, which then runs at 1M, rather than getting its own entry.
    expect(claude?.models.find((model) => model.id === "fable")?.contextWindowTokens).toBe(1_000_000)
    expect(claude?.models.find((model) => model.id === "fable")?.apiModelSuffix).toBeUndefined()
    expect(claude?.models.find((model) => model.id === "sonnet")?.apiModelSuffix).toBe("[1m]")
    // No "default" row → the default model is left alone.
    expect(claude?.defaultModel).toBe("sonnet")

    // Re-applying the same list reports no change.
    expect(applyClaudeSdkModels([
      { value: "fable", resolvedModel: "claude-fable-5", displayName: "Fable" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", supportsEffort: true },
      { value: "sonnet[1m]", resolvedModel: "claude-sonnet-5[1m]", displayName: "Sonnet (1M context)", supportsEffort: true },
      { value: "nova", resolvedModel: "claude-nova-2", displayName: "Nova" },
    ])).toBe(false)
  })

  test("a family the CLI has no alias for (Mythos) is stored and spawned by full id", () => {
    // Trimmed from a real supportedModels() on an account with Mythos access
    // (Claude Code 2.1.322). The CLI's aliases are sonnet/opus/haiku/fable, so
    // Mythos is listed only by full id, and "mythos" fails the turn with
    // "There's an issue with the selected model (mythos)".
    expect(applyClaudeSdkModels([
      { value: "default", resolvedModel: "claude-mythos-5-2", displayName: "Default (recommended)", supportsEffort: true, supportsFastMode: true },
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", supportsEffort: true, supportsFastMode: true },
      { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", supportsEffort: true, supportsFastMode: true },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", supportsEffort: true },
      { value: "claude-fable-5-1", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", supportsEffort: true },
      { value: "claude-mythos-5-2", resolvedModel: "claude-mythos-5-2", displayName: "Mythos 5.2", supportsEffort: true, supportsFastMode: true },
      { value: "claude-mythos-5-1", resolvedModel: "claude-mythos-5-1", displayName: "Mythos 5.1", supportsEffort: true },
    ])).toBe(true)

    const claude = SERVER_PROVIDERS.find((provider) => provider.id === "claude")
    expect(claude?.models.map((model) => [model.id, model.label])).toEqual([
      ["fable", "Fable 5.2"],
      ["opus", "Opus 5.5"],
      ["sonnet", "Sonnet 5.5"],
      ["claude-mythos-5-2", "Mythos 5.2"],
    ])
    // The recommended row resolves to Mythos, so new chats default to its id.
    expect(claude?.defaultModel).toBe("claude-mythos-5-2")
    // The family word stays an alias, so clients holding "mythos" find the entry.
    expect(claude?.models.find((model) => model.id === "claude-mythos-5-2")?.aliases).toEqual(["mythos"])
    expect(claude?.models.find((model) => model.id === "opus")?.aliases).toBeUndefined()

    // What the CLI is handed: the full id, with no "[1m]" (Mythos is natively 1M).
    expect(normalizeServerModel("claude", "claude-mythos-5-2")).toBe("claude-mythos-5-2")
    expect(resolveClaudeApiModelId(normalizeServerModel("claude", "claude-mythos-5-2"))).toBe("claude-mythos-5-2")
    // A chat that stored the bare "mythos" heals to the family's entry.
    expect(normalizeServerModel("claude", "mythos")).toBe("claude-mythos-5-2")
    // An older pinned Mythos release is a valid id and passes through.
    expect(normalizeServerModel("claude", "claude-mythos-5-1")).toBe("claude-mythos-5-1")
    // Alias families are unchanged.
    expect(normalizeServerModel("claude", "opus")).toBe("opus")

    // Mythos 5.2 supports fast mode, so Fast reaches the spawn.
    expect(normalizeClaudeModelOptions("claude-mythos-5-2", { claude: { reasoningEffort: "high", fastMode: true } }).fastMode).toBe(true)
    expect(normalizeClaudeModelOptions("sonnet", { claude: { reasoningEffort: "high", fastMode: true } }).fastMode).toBe(false)
    // A model neither the live nor the static catalog lists never runs fast,
    // though the stored preference keeps the choice (normalizeClaudeFastMode).
    expect(normalizeClaudeModelOptions("claude-nova-9", { claude: { reasoningEffort: "high", fastMode: true } }).fastMode).toBe(false)
  })
})
