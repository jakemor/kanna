import { describe, expect, test } from "bun:test"
import { PROVIDERS, supportsClaudeMaxReasoningEffort } from "../../shared/types"
import { createDefaultProviderDefaults, type ComposerState } from "../stores/chatPreferencesStore"
import {
  applyModelToComposerState,
  deriveComposerOptionControls,
  deriveComposerView,
  getEffectiveComposerState,
  isModelSelectable,
} from "./composer"

const providerDefaults = createDefaultProviderDefaults()

function claudeState(overrides: Partial<Extract<ComposerState, { provider: "claude" }>> = {}): ComposerState {
  return {
    provider: "claude",
    model: providerDefaults.claude.model,
    modelOptions: { ...providerDefaults.claude.modelOptions },
    planMode: false,
    autoPlan: false,
    ...overrides,
  } as ComposerState
}

describe("deriveComposerView", () => {
  test("new chat: provider is changeable and comes from composer state", () => {
    const view = deriveComposerView({
      chatId: null,
      activeProvider: null,
      availableProviders: PROVIDERS,
      composerState: claudeState(),
      providerDefaults,
    })

    expect(view.composerChatId).toBe("__new__")
    expect(view.providerSwitchPending).toBe(false)
    expect(view.canChangeProvider).toBe(true)
    expect(view.selectedProvider).toBe("claude")
    expect(view.models.length).toBeGreaterThan(0)
    expect(view.supportsPlanMode).toBe(true)
  })

  test("started chat: a passively-seeded composer state defers to the session's provider", () => {
    const view = deriveComposerView({
      chatId: "chat-1",
      activeProvider: "codex",
      availableProviders: PROVIDERS,
      composerState: claudeState({ planMode: true }),
      providerDefaults,
    })

    expect(view.composerChatId).toBe("chat-1")
    expect(view.providerSwitchPending).toBe(false)
    // The harness can still change — an explicit switch applies on next send.
    expect(view.canChangeProvider).toBe(true)
    expect(view.selectedProvider).toBe("codex")
    // Effective state falls back to codex defaults but keeps plan mode.
    expect(view.effectiveState.provider).toBe("codex")
    expect(view.effectiveState.model).toBe(providerDefaults.codex.model)
    expect(view.effectiveState.planMode).toBe(true)
    // Models are the session provider's catalog.
    expect(view.models).toBe(PROVIDERS.find((provider) => provider.id === "codex")!.models)
  })

  test("started chat: an explicit switch keeps the staged provider until the next send", () => {
    const staged = claudeState({ planMode: true })
    const view = deriveComposerView({
      chatId: "chat-1",
      activeProvider: "codex",
      availableProviders: PROVIDERS,
      composerState: staged,
      providerDefaults,
      providerSwitchRequested: true,
    })

    expect(view.providerSwitchPending).toBe(true)
    expect(view.selectedProvider).toBe("claude")
    expect(view.effectiveState).toBe(staged)
    expect(view.models).toBe(PROVIDERS.find((provider) => provider.id === "claude")!.models)
  })

  test("a stale switch request matching the session provider is not pending", () => {
    const stored = claudeState()
    const view = deriveComposerView({
      chatId: "chat-1",
      activeProvider: "claude",
      availableProviders: PROVIDERS,
      composerState: stored,
      providerDefaults,
      providerSwitchRequested: true,
    })

    expect(view.providerSwitchPending).toBe(false)
    expect(view.selectedProvider).toBe("claude")
    expect(view.effectiveState).toBe(stored)
  })

  test("stored state matching the session provider is used as-is", () => {
    const stored = claudeState({ model: "claude-sonnet-4-6" })
    const view = deriveComposerView({
      chatId: "chat-1",
      activeProvider: "claude",
      availableProviders: PROVIDERS,
      composerState: stored,
      providerDefaults,
    })

    expect(view.effectiveState).toBe(stored)
    expect(view.effectiveState.model).toBe("claude-sonnet-4-6")
  })
})

describe("isModelSelectable", () => {
  test("only catalog models are selectable", () => {
    const view = deriveComposerView({
      chatId: null,
      activeProvider: null,
      availableProviders: PROVIDERS,
      composerState: claudeState(),
      providerDefaults,
    })

    const claudeModels = PROVIDERS.find((provider) => provider.id === "claude")!.models
    expect(isModelSelectable(view, claudeModels[0].id)).toBe(true)
    expect(isModelSelectable(view, "gpt-5.6-luna")).toBe(false)
    expect(isModelSelectable(view, "made-up-model")).toBe(false)
  })
})

describe("applyModelToComposerState", () => {
  test("claude model change normalizes context window and fast mode", () => {
    const state = claudeState()
    const next = applyModelToComposerState(state, "claude-haiku-4-6")
    expect(next.model).toBe("claude-haiku-4-6")
    expect(next.provider).toBe("claude")
    // Options object is re-derived, never shared with the input state.
    expect(next.modelOptions).not.toBe(state.modelOptions)
  })

  test("codex model change normalizes model id and reasoning effort", () => {
    const state: ComposerState = {
      provider: "codex",
      model: providerDefaults.codex.model,
      modelOptions: { ...providerDefaults.codex.modelOptions, reasoningEffort: "ultra" },
      planMode: false,
    } as ComposerState
    const next = applyModelToComposerState(state, "gpt-5.6-luna")
    expect(next.provider).toBe("codex")
    expect(next.model).toBe("gpt-5.6-luna")
    // Effort is clamped/normalized for the selected model rather than kept blindly.
    expect(typeof (next.modelOptions as { reasoningEffort: string }).reasoningEffort).toBe("string")
  })

  test("codex model change clamps effort to a runtime-discovered model's own list", () => {
    const state: ComposerState = {
      provider: "codex",
      model: providerDefaults.codex.model,
      modelOptions: { ...providerDefaults.codex.modelOptions, reasoningEffort: "ultra" },
      planMode: false,
      autoPlan: false,
    }
    const staticCodex = PROVIDERS.find((provider) => provider.id === "codex")!
    // A model the static catalog has no row for, as the app-server reports it.
    const liveCodex = {
      ...staticCodex,
      models: [
        ...staticCodex.models,
        {
          id: "gpt-6-luna",
          label: "GPT-6 Luna",
          supportsEffort: true,
          supportedReasoningEfforts: [
            { id: "low", label: "Low" },
            { id: "max", label: "Max" },
          ],
          defaultReasoningEffort: "low",
        },
      ],
    }

    // Without the live entry the static fallback list lets "ultra" through.
    expect(applyModelToComposerState(state, "gpt-6-luna").modelOptions).toMatchObject({ reasoningEffort: "ultra" })
    expect(applyModelToComposerState(state, "gpt-6-luna", liveCodex).modelOptions).toMatchObject({ reasoningEffort: "max" })
  })
})

describe("deriveComposerOptionControls", () => {
  const claudeConfig = PROVIDERS.find((provider) => provider.id === "claude")!
  const grokConfig = PROVIDERS.find((provider) => provider.id === "grok")!
  const cursorConfig = PROVIDERS.find((provider) => provider.id === "cursor")!
  const codexConfig = PROVIDERS.find((provider) => provider.id === "codex")!

  test("claude exposes reasoning, plan mode, and (per model) fast mode", () => {
    const opus = claudeConfig.models.find((model) => model.id === "opus")!
    const controls = deriveComposerOptionControls(
      claudeState({ model: opus.id }),
      claudeConfig
    )

    expect(controls.reasoning).not.toBeNull()
    expect(controls.mode).not.toBeNull()
    expect(controls.fastMode !== null).toBe(Boolean(opus.supportsFastMode))
    // "Max" reasoning is disabled unless the model supports it.
    const max = controls.reasoning?.options.find((option) => option.id === "max")
    expect(max?.disabled).toBe(!supportsClaudeMaxReasoningEffort(opus.id))
  })

  test("grok exposes reasoning and plan mode, not auto-plan or fast mode", () => {
    const grokModel = grokConfig.models[0]!
    const controls = deriveComposerOptionControls(
      {
        provider: "grok",
        model: grokModel.id,
        modelOptions: { reasoningEffort: "high" },
        planMode: false,
        autoPlan: false,
      } as ComposerState,
      grokConfig,
    )
    expect(controls.reasoning?.options.map((option) => option.id)).toEqual(["low", "medium", "high"])
    expect(controls.mode?.options).toEqual(["full-access", "plan"])
    expect(controls.fastMode).toBeNull()
  })

  test("antigravity offers each model's own thinking levels, and none for a model without them", () => {
    const live = {
      ...PROVIDERS.find((provider) => provider.id === "antigravity")!,
      models: [
        { id: "gemini-4-carbon", label: "Gemini 4 Carbon", supportsEffort: true, supportedReasoningEfforts: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }], defaultReasoningEffort: "medium" },
        { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", supportsEffort: false, supportedReasoningEfforts: [] },
      ],
    }
    const state = (model: string) => ({
      provider: "antigravity",
      model,
      modelOptions: { reasoningEffort: "medium" },
      planMode: false,
      autoPlan: false,
    }) as ComposerState

    const carbon = deriveComposerOptionControls(state("gemini-4-carbon"), live)
    expect(carbon.reasoning?.options.map((option) => option.id)).toEqual(["low", "medium"])
    expect(carbon.mode?.options).toEqual(["full-access", "plan"])
    expect(carbon.fastMode).toBeNull()
    expect(deriveComposerOptionControls(state("gemini-pro-orchestrator"), live).reasoning).toBeNull()

    // Picking a model moves an effort it lacks to the model's default.
    const switched = applyModelToComposerState(
      { ...state("gemini-4-neon"), modelOptions: { reasoningEffort: "xhigh" } } as ComposerState,
      "gemini-4-carbon",
      live,
    )
    expect(switched).toMatchObject({ model: "gemini-4-carbon", modelOptions: { reasoningEffort: "medium" } })
  })

  test("cursor has no reasoning selector", () => {
    const cursorModel = cursorConfig.models[0]
    const controls = deriveComposerOptionControls(
      {
        provider: "cursor",
        model: cursorModel?.id ?? "auto",
        modelOptions: {},
        planMode: false,
        autoPlan: false,
      } as ComposerState,
      cursorConfig
    )
    expect(controls.reasoning).toBeNull()
  })

  test("codex reasoning options are model-specific", () => {
    const controls = deriveComposerOptionControls(
      {
        provider: "codex",
        model: providerDefaults.codex.model,
        modelOptions: { ...providerDefaults.codex.modelOptions },
        planMode: false,
        autoPlan: false,
      } as ComposerState,
      codexConfig
    )
    expect(controls.reasoning?.options.length).toBeGreaterThan(0)
  })

  test("only claude offers the third Auto Plan mode", () => {
    expect(deriveComposerOptionControls(claudeState(), claudeConfig).mode).toEqual({
      selected: "full-access",
      options: ["full-access", "plan", "auto-plan"],
    })
    expect(deriveComposerOptionControls(
      {
        provider: "codex",
        model: providerDefaults.codex.model,
        modelOptions: { ...providerDefaults.codex.modelOptions },
        planMode: false,
        autoPlan: false,
      } as ComposerState,
      codexConfig
    ).mode).toEqual({ selected: "full-access", options: ["full-access", "plan"] })
    // Providers without modes get no selector at all.
    expect(deriveComposerOptionControls(
      { provider: "cursor", model: "composer-2.5", modelOptions: {}, planMode: false, autoPlan: false } as ComposerState,
      cursorConfig
    ).mode).toBeNull()
  })

  test("codex clamps an autoPlan flag carried over from a claude composer state", () => {
    const controls = deriveComposerOptionControls(
      {
        provider: "codex",
        model: providerDefaults.codex.model,
        modelOptions: { ...providerDefaults.codex.modelOptions },
        planMode: false,
        autoPlan: true,
      } as ComposerState,
      codexConfig
    )
    expect(controls.mode?.selected).toBe("full-access")
  })

  test("the selected mode is derived from the planMode/autoPlan pair", () => {
    expect(deriveComposerOptionControls(claudeState({ autoPlan: true }), claudeConfig).mode?.selected)
      .toBe("auto-plan")
    // planMode wins so an Auto Plan chat parked in plan mode still reads "Plan Mode".
    expect(deriveComposerOptionControls(claudeState({ planMode: true, autoPlan: true }), claudeConfig).mode?.selected)
      .toBe("plan")
  })

  test("fast mode only offered when the selected model supports it", () => {
    const unsupported = claudeConfig.models.find((model) => !model.supportsFastMode)
    if (unsupported) {
      const controls = deriveComposerOptionControls(claudeState({ model: unsupported.id }), claudeConfig)
      expect(controls.fastMode).toBeNull()
    }
    const supported = claudeConfig.models.find((model) => model.supportsFastMode)
    if (supported) {
      const controls = deriveComposerOptionControls(claudeState({ model: supported.id }), claudeConfig)
      expect(controls.fastMode).toEqual({ enabled: false })
    }
  })
})

describe("getEffectiveComposerState", () => {
  test("returns input when no lock or provider matches", () => {
    const state = claudeState()
    expect(getEffectiveComposerState(state, null, providerDefaults)).toBe(state)
    expect(getEffectiveComposerState(state, "claude", providerDefaults)).toBe(state)
  })

  test("locked mismatch falls back to that provider's defaults, keeping plan mode", () => {
    const effective = getEffectiveComposerState(claudeState({ planMode: true }), "pi", providerDefaults)
    expect(effective.provider).toBe("pi")
    expect(effective.model).toBe(providerDefaults.pi.model)
    expect(effective.planMode).toBe(true)
  })
})

describe("getEffectiveComposerState", () => {
  test("prefers the chat's own model over the provider default when the provider is realigned", () => {
    // A stored state for another provider is realigned to the session's
    // provider. With the chat's last model known, that is what it realigns
    // to — not the settings default, which the chat may never have used.
    const stored: ComposerState = {
      provider: "codex",
      model: "gpt-5.5",
      modelOptions: { reasoningEffort: "low", fastMode: false },
      planMode: false,
      autoPlan: false,
    }
    expect(getEffectiveComposerState(stored, "claude", providerDefaults, "opus").model).toBe("opus")
    expect(getEffectiveComposerState(stored, "claude", providerDefaults).model).toBe(providerDefaults.claude.model)
  })
})
