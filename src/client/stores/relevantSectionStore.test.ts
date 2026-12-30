import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { AppSettingsSnapshot } from "../../shared/types"
import { useAppSettingsStore } from "./appSettingsStore"
import { canSetRelevant, showsRelevant } from "./relevantSectionStore"

const settings = (relevantSectionEnabled?: boolean) => ({ relevantSectionEnabled }) as AppSettingsSnapshot
const originalWindow = globalThis.window

describe("showsRelevant", () => {
  beforeEach(() => {
    const items = new Map<string, string>()
    globalThis.window = {
      localStorage: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => { items.set(key, value) },
        removeItem: (key: string) => { items.delete(key) },
      },
    } as unknown as typeof window
    useAppSettingsStore.setState({ settings: null })
  })
  afterEach(() => {
    useAppSettingsStore.setState({ settings: null })
    globalThis.window = originalWindow
  })

  test("is on unless the server says false, as an older one never does", () => {
    expect(showsRelevant(settings())).toBe(true)
    expect(showsRelevant(settings(true))).toBe(true)
    expect(showsRelevant(settings(false))).toBe(false)
  })

  test("can be set only on a server that says which way it is", () => {
    expect(canSetRelevant(settings(true))).toBe(true)
    expect(canSetRelevant(settings(false))).toBe(true)
    expect(canSetRelevant(settings())).toBe(false)
    expect(canSetRelevant(null)).toBe(false)
  })

  test("until the settings arrive, is what they last said", () => {
    expect(showsRelevant(null)).toBe(true)
    useAppSettingsStore.getState().setFromServer(settings(false))
    useAppSettingsStore.setState({ settings: null })
    expect(showsRelevant(null)).toBe(false)
    useAppSettingsStore.getState().setFromServer(settings())
    useAppSettingsStore.setState({ settings: null })
    expect(showsRelevant(null)).toBe(true)
  })
})
