/*
 * A form that takes a secret keeps the app's shortcuts from running under it.
 * One that jumps to another chat or opens the palette takes the form away
 * mid-word, and the rest of the value would be typed into that chat's
 * composer.
 */

/** On an open layer: no app shortcut runs while it is up. */
export const HOLDS_SHORTCUTS_ATTRIBUTE = "data-holds-shortcuts"

/** A chord, or a function key: what a shortcut can be bound to that isn't typing. */
export function isShortcutPress(event: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "key">): boolean {
  return event.metaKey || event.ctrlKey || event.altKey || /^F\d+$/.test(event.key)
}

/**
 * Called once, before the app renders. The shortcuts are listeners on the
 * window, some of them capturing, and only the first one there can stop the
 * rest. The key keeps its own effect: paste and select all still work.
 */
export function installShortcutHold() {
  const handleKeyDown = (event: KeyboardEvent) => {
    if (!isShortcutPress(event)) return
    if (document.querySelector(`[${HOLDS_SHORTCUTS_ATTRIBUTE}][data-state='open']`)) event.stopImmediatePropagation()
  }
  window.addEventListener("keydown", handleKeyDown, true)
  return () => window.removeEventListener("keydown", handleKeyDown, true)
}
