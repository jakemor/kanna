export const FOCUS_FALLBACK_IGNORE_ATTRIBUTE = "data-focus-fallback-ignore"
export const ALLOW_FOCUS_RETAIN_ATTRIBUTE = "data-allow-focus-retain"
export const RESTORE_CHAT_INPUT_FOCUS_EVENT = "kanna:restore-chat-input-focus"
/** Fired by the command palette's "Attach Files" action; ChatInput opens its file picker. */
export const REQUEST_ATTACH_FILES_EVENT = "kanna:request-attach-files"
/** Files for the page's main composer to attach, as if pasted (`attachFilesToComposer`). */
export const ATTACH_FILES_EVENT = "kanna:attach-files"

/**
 * Hands files to the page's main composer, from somewhere that has no ref to
 * it (the viewer). False when no composer took them: a page without one,
 * such as the export viewer.
 */
export function attachFilesToComposer(files: File[]): boolean {
  return !window.dispatchEvent(new CustomEvent(ATTACH_FILES_EVENT, { detail: { files }, cancelable: true }))
}
export const CHAT_INPUT_ATTRIBUTE = "data-chat-input"
export const CHAT_SELECTION_ZONE_ATTRIBUTE = "data-chat-selection-zone"

export type ChatFocusAction = "restore" | "escape-focus" | "none"

type ElementLike = {
  closest?: (selector: string) => Element | null
  matches?: (selector: string) => boolean
  getAttribute?: (name: string) => string | null
  tabIndex?: number
  isContentEditable?: boolean
}

type RootLike = {
  contains: (other: Node | null) => boolean
}

function hasAttributeInTree(element: Element | null, attribute: string) {
  return Boolean(element?.closest(`[${attribute}]`))
}

export function isTextEntryTarget(element: Element | null): boolean {
  const candidate = element as ElementLike | null
  if (!candidate?.matches) return false
  if (candidate.matches("input:not([type='checkbox']):not([type='radio']):not([type='button']):not([type='submit']):not([type='reset']), textarea, select")) {
    return true
  }
  if (candidate.isContentEditable) return true
  if (candidate.getAttribute?.("role") === "textbox") return true
  return hasAttributeInTree(element, ALLOW_FOCUS_RETAIN_ATTRIBUTE)
}

export function isFocusableTarget(element: Element | null): boolean {
  const candidate = element as ElementLike | null
  if (!candidate?.matches) return false
  if (isTextEntryTarget(element)) return true
  if ((candidate.tabIndex ?? -1) >= 0) return true
  if (candidate.matches("button, a[href], summary")) return true
  return hasAttributeInTree(element, ALLOW_FOCUS_RETAIN_ATTRIBUTE)
}

export function hasActiveFocusOverlay(document: Document): boolean {
  return Boolean(document.querySelector(`[${FOCUS_FALLBACK_IGNORE_ATTRIBUTE}][data-state='open']`))
}

/**
 * Gives the composer focus as a layer closes, unless another one is open: a
 * menu's close animation ends after the dialog picked from it has opened, and
 * what is typed next is meant for the dialog. Then focus stays in that layer,
 * and goes to it if the closing one left it nowhere.
 */
export function restoreChatInputFocus(fallback: HTMLTextAreaElement | null, document: Document) {
  const layers = document.querySelectorAll<HTMLElement>(`[${FOCUS_FALLBACK_IGNORE_ATTRIBUTE}][data-state='open']`)
  const topLayer = layers[layers.length - 1]
  if (topLayer) {
    if (!document.activeElement || document.activeElement === document.body) topLayer.focus({ preventScroll: true })
    return
  }
  if (!fallback || fallback.disabled) return
  fallback.focus({ preventScroll: true })
}

export function hasActiveTextSelection(selection: Selection | null | undefined): boolean {
  if (!selection) return false
  return !selection.isCollapsed && selection.toString().trim().length > 0
}

export function focusNextChatInput(current: HTMLTextAreaElement | null, document: Document) {
  if (!current) return false

  const chatInputs = Array.from(document.querySelectorAll<HTMLTextAreaElement>(`textarea[${CHAT_INPUT_ATTRIBUTE}]`))
    .filter((element) => !element.disabled)

  if (chatInputs.length === 0) return false

  const currentIndex = chatInputs.indexOf(current)
  const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % chatInputs.length : 0
  const nextInput = chatInputs[nextIndex]
  if (!nextInput) return false

  nextInput.focus({ preventScroll: true })
  return true
}

/**
 * Whether focus that has landed on `target` while a chat is opening goes to
 * the composer instead (see the arrival claim in `useStickyChatFocus`).
 *
 * It does unless it landed somewhere that is itself asking for it: a field to
 * type in (a search box, a terminal), the viewer, or anything inside a layer
 * that is up (a dialog, a menu, a hover card). Those last also trap focus, and
 * taking it from one would only have it taken straight back.
 */
export function shouldComposerClaimFocus(args: {
  target: Element | null
  fallback: { disabled?: boolean } | null
  hasActiveOverlay: boolean
}): boolean {
  const { target, fallback, hasActiveOverlay } = args

  if (!fallback || fallback.disabled) return false
  if (target === fallback) return false
  if (hasActiveOverlay) return false
  if (isTextEntryTarget(target)) return false
  if (hasAttributeInTree(target, FOCUS_FALLBACK_IGNORE_ATTRIBUTE)) return false
  if (target?.closest("[data-state='open']")) return false
  return true
}

export function resolveChatFocusAction(args:
  | {
    trigger: "escape"
    activeElement: Element | null
    fallback: HTMLTextAreaElement | null
    hasActiveOverlay: boolean
    canCancel: boolean
    defaultPrevented: boolean
  }
  | {
    trigger: "pointer"
    activeElement: Element | null
    pointerStartTarget: Element | null
    pointerEndTarget: Element | null
    root: RootLike | null
    fallback: { disabled?: boolean } | null
    hasActiveOverlay: boolean
    hasActiveSelection: boolean
  },
): ChatFocusAction {
  const { activeElement, fallback, hasActiveOverlay } = args

  if (!fallback || fallback.disabled) return "none"
  if (hasActiveOverlay) return "none"
  if (activeElement === fallback) return "none"

  if (args.trigger === "escape") {
    if (args.defaultPrevented) return "none"
    if (hasAttributeInTree(activeElement, CHAT_INPUT_ATTRIBUTE)) return "none"
    // Focus in something that keeps its own (the viewer's pane beside the
    // chat): its Escape is its own to answer.
    if (hasAttributeInTree(activeElement, FOCUS_FALLBACK_IGNORE_ATTRIBUTE)) return "none"
    if (args.canCancel) return "none"
    return "escape-focus"
  }

  const { pointerStartTarget, pointerEndTarget, root, hasActiveSelection } = args
  const interactionTarget = pointerEndTarget ?? pointerStartTarget

  if (!root || !interactionTarget || !root.contains(interactionTarget)) return "none"
  if (hasAttributeInTree(interactionTarget, FOCUS_FALLBACK_IGNORE_ATTRIBUTE)) return "none"
  if (hasAttributeInTree(activeElement, FOCUS_FALLBACK_IGNORE_ATTRIBUTE)) return "none"
  if (
    hasActiveSelection
    && (
      hasAttributeInTree(pointerStartTarget, CHAT_SELECTION_ZONE_ATTRIBUTE)
      || hasAttributeInTree(interactionTarget, CHAT_SELECTION_ZONE_ATTRIBUTE)
    )
  ) {
    return "none"
  }
  if (isTextEntryTarget(activeElement)) return "none"
  if (activeElement && activeElement === interactionTarget) return "restore"
  return isFocusableTarget(activeElement) ? "none" : "restore"
}
