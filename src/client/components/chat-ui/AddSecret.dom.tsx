/**
 * The Add secret form in a DOM, over the real composer and the page's focus
 * keeper. Run by `AddSecret.test.ts` in a process of its own: Radix and React
 * decide what they are running in as they load, so a DOM can't be put under
 * modules other tests have loaded, nor left there for them.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { ClientCommand } from "../../../shared/protocol"
import type { StageSecretResult } from "../../../shared/secrets"

GlobalRegistrator.register({ url: "http://localhost/chat/chat-1" })
// The page's shortcuts and React's own handlers both need the hold there first.
const { installShortcutHold } = await import("../../lib/held-shortcuts")
installShortcutHold()
const { createElement, useRef, act } = await import("react")
const { createRoot } = await import("react-dom/client")
const { PROVIDERS } = await import("../../../shared/types")
const { useStickyChatFocus } = await import("../../app/useStickyChatFocus")
const { useAppSettingsStore } = await import("../../stores/appSettingsStore")
const { ChatInput } = await import("./ChatInput")
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(() => GlobalRegistrator.unregister())

const VALUE = "sentinel-typed-Qm41xZ"
let commands: ClientCommand[]
let submitted: string[]
let shortcuts: string[]
let taken: Set<string>
let finishStage: (() => void) | null
let holdStage: boolean
let unmount: () => Promise<void>

const settle = (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })
const byLabel = <T extends HTMLElement>(label: string) => document.querySelector<T>(`[aria-label="${label}"]`)
const composer = () => document.querySelector<HTMLTextAreaElement>("textarea[data-chat-input]")!
const nameField = () => byLabel<HTMLInputElement>("Name or description")!
const valueField = () => byLabel<HTMLInputElement>("value")!
const button = (text: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === text)!
/** By name: a failed match of two elements prints the whole page. */
const focused = () => document.activeElement === composer() ? "composer" : document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName
const click = (element: HTMLElement, detail = 1) => act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail })) })

/** One key, wherever focus is, as a keyboard has it. */
async function press(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    const target = document.activeElement as HTMLInputElement
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
    target.dispatchEvent(event)
    if (event.defaultPrevented || init.metaKey) return
    if (key === "Enter" && target.form) target.form.requestSubmit()
    if (key.length > 1 || target.readOnly || !("value" in target) || target.tagName === "BUTTON") return
    const prototype = target.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const start = target.selectionStart ?? target.value.length
    const text = target.value.slice(0, start) + key + target.value.slice(target.selectionEnd ?? start)
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(target, text)
    target.setSelectionRange(start + 1, start + 1)
    target.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
const type = async (text: string) => { for (const key of text) await press(key) }

const socket = {
  onStatus: (listener: (status: "connected") => void) => { listener("connected"); return () => {} },
  command: async (command: ClientCommand) => {
    commands.push(command)
    if (command.type !== "secrets.stage") return undefined
    if (holdStage) await new Promise<void>((resolve) => { finishStage = resolve })
    const key = command.label.includes("_") ? command.label.toUpperCase() : undefined
    if (key && taken.has(key) && !command.replace) return { status: "taken", key } satisfies StageSecretResult
    return {
      status: "staged",
      attachment: {
        id: command.stagedId ?? `staged-${commands.length}`, kind: "secret", displayName: key ?? command.label,
        absolutePath: "", relativePath: "", contentUrl: "", mimeType: "", size: 0, secret: key ? { key } : { description: command.label },
      },
    } satisfies StageSecretResult
  },
}

function Page() {
  const rootRef = useRef<HTMLDivElement>(null)
  const fallbackRef = useRef<HTMLTextAreaElement>(null)
  useStickyChatFocus({ rootRef, fallbackRef, enabled: true, canCancel: false, arrivalKey: "a" })
  return createElement("div", { ref: rootRef }, createElement(ChatInput, {
    onSubmit: async (content: string) => { submitted.push(content) },
    disabled: false, activeProvider: null, availableProviders: PROVIDERS, chatId: "chat-1", projectId: "project-1",
    socket: socket as never, inputElementRef: fallbackRef,
  } as never))
}

beforeEach(async () => {
  commands = []
  submitted = []
  shortcuts = []
  taken = new Set()
  finishStage = null
  holdStage = false
  localStorage.clear()
  useAppSettingsStore.setState({ settings: { attachSecrets: true } as never })
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  await act(async () => { root.render(createElement(Page)) })
  await settle()
  const onKeyDown = (event: KeyboardEvent) => { if (event.metaKey) shortcuts.push(event.key) }
  window.addEventListener("keydown", onKeyDown, true)
  unmount = async () => {
    window.removeEventListener("keydown", onKeyDown, true)
    await act(async () => root.unmount())
    container.remove()
  }
})
afterEach(() => unmount())

async function openForm() {
  await click(byLabel("Add attachment")!)
  await settle()
  await click(button("Add secret"))
  // Past the menu's last word, which comes after the form is up.
  await settle(20)
}

/** Nothing typed into the form got out of it but by its own command. */
function expectNothingBehind() {
  expect(composer().value).toBe("")
  expect(submitted).toEqual([])
  expect(JSON.stringify({ ...localStorage })).not.toContain("sentinel")
  expect(JSON.stringify(commands.filter((command) => command.type !== "secrets.stage"))).not.toContain("sentinel")
}

test("typing at once goes in the form, not in the composer behind it", async () => {
  await openForm()
  expect(focused()).toBe("Name or description")
  await type("my_key")
  await press("Enter")
  await type(VALUE)
  expect(nameField().value).toBe("my_key")
  expect(valueField().value).toBe(VALUE)
  expectNothingBehind()

  await press("Enter")
  await settle(20)
  expect(commands).toEqual([{ type: "secrets.stage", label: "my_key", value: VALUE, chatId: "chat-1", projectId: "project-1" }])
  expect(nameField() === null).toBe(true)
  // Closed, so typing is for the message again.
  expect(focused()).toBe("composer")
  expect(document.body.textContent).toContain("MY_KEY")
  expectNothingBehind()
})

test("the form takes back focus that something behind it takes", async () => {
  await openForm()
  await act(async () => composer().focus())
  expect(focused()).toBe("Name or description")
  // A menu closing mid-word: not even taken and given back, which would select
  // the word for the next key to replace.
  await type("my_")
  await act(async () => { window.dispatchEvent(new Event("kanna:restore-chat-input-focus")) })
  await type("key")
  expect(nameField().value).toBe("my_key")
})

test("no shortcut runs under the form, and they work again after it", async () => {
  await openForm()
  await press("k", { metaKey: true })
  expect(shortcuts).toEqual([])
  await press("Escape")
  await settle(20)
  expect(focused()).toBe("composer")
  await press("k", { metaKey: true })
  expect(shortcuts).toEqual(["k"])
})

test("a chip opened to edit has the keys too", async () => {
  await openForm()
  await type("a token")
  await act(async () => valueField().focus())
  await type(VALUE)
  await press("Enter")
  await settle(20)
  await click(byLabel("Edit a token")!)
  await settle(20)
  expect(focused()).toBe("Name or description")
  await act(async () => composer().focus())
  expect(focused()).toBe("Name or description")
  await act(async () => valueField().focus())
  await type(`${VALUE}2`)
  expect(valueField().value).toBe(`${VALUE}2`)
  expectNothingBehind()
})

test("keys pressed while it saves go nowhere, and Enter never answers Replace", async () => {
  taken.add("MY_KEY")
  holdStage = true
  await openForm()
  await type("my_key")
  await press("Enter")
  await type(VALUE)
  await press("Enter")
  await type("sentinel-late")
  await press("Enter")
  expect(valueField().value).toBe(VALUE)
  expectNothingBehind()
  holdStage = false
  await act(async () => finishStage!())
  await settle(20)

  expect(button("Replace") !== undefined).toBe(true)
  expect(focused()).toBe("Name or description")
  await press("Enter")
  await click(button("Replace"), 2)
  expect(commands).toHaveLength(1)
  await click(button("Replace"))
  await settle(20)
  expect(commands.at(-1)).toMatchObject({ type: "secrets.stage", replace: true })
  expect(focused()).toBe("composer")
  expectNothingBehind()
})
