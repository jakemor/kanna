import type { AppSettingsSnapshot } from "../../shared/types"
import { RELEVANT_SECTION_HIDDEN_STORAGE_KEY } from "../lib/storageKeys"
import { useAppSettingsStore } from "./appSettingsStore"

/**
 * Whether lists of chats and of channels show their Relevant section: the
 * server's `relevantSectionEnabled`, on unless it says false.
 *
 * The setting comes in its own reply, which can land after the sidebar. What
 * it last said is kept in this browser and stands in until then: otherwise,
 * with Relevant off, every reload would draw the section and then take it
 * away, moving each chat under it.
 */
export function showsRelevant(settings: Pick<AppSettingsSnapshot, "relevantSectionEnabled"> | null): boolean {
  if (settings) return settings.relevantSectionEnabled !== false
  try {
    return window.localStorage.getItem(RELEVANT_SECTION_HIDDEN_STORAGE_KEY) !== "1"
  } catch {
    // No storage, or no window (a test): the setting's own default.
    return true
  }
}

function remember(settings: AppSettingsSnapshot | null) {
  if (!settings || showsRelevant(settings) === showsRelevant(null)) return
  try {
    if (showsRelevant(settings)) window.localStorage.removeItem(RELEVANT_SECTION_HIDDEN_STORAGE_KEY)
    else window.localStorage.setItem(RELEVANT_SECTION_HIDDEN_STORAGE_KEY, "1")
  } catch {
    // Nothing to remember it in.
  }
}

useAppSettingsStore.subscribe((state, previous) => {
  if (state.settings !== previous.settings) remember(state.settings)
})

/**
 * Whether to offer the switch at all. A server that has the setting always
 * says which way it is; an older one says nothing, and would drop the write.
 */
export function canSetRelevant(settings: Pick<AppSettingsSnapshot, "relevantSectionEnabled"> | null): boolean {
  return typeof settings?.relevantSectionEnabled === "boolean"
}

export function useCanSetRelevant(): boolean {
  return useAppSettingsStore((state) => canSetRelevant(state.settings))
}

export function useShowRelevant(): boolean {
  return useAppSettingsStore((state) => showsRelevant(state.settings))
}
