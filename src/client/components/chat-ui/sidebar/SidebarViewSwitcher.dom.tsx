/**
 * The sidebar's view menu, opened and clicked in a DOM. Run by
 * `SidebarViewSwitcher.test.ts` in a process of its own, for the reason
 * `AddSecret.dom.tsx` gives.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { AppSettingsSnapshot } from "../../../../shared/types"

GlobalRegistrator.register({ url: "http://localhost/" })
const { createElement, act } = await import("react")
const { createRoot } = await import("react-dom/client")
const { useAppSettingsStore } = await import("../../../stores/appSettingsStore")
const { SidebarViewSwitcher } = await import("./SidebarViewSwitcher")
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterAll(() => GlobalRegistrator.unregister())

let calls: unknown[]
let unmount: () => Promise<void>

const settings = (relevantSectionEnabled?: boolean) => ({ settings: { relevantSectionEnabled } as AppSettingsSnapshot })
const rows = () => [...document.querySelectorAll<HTMLButtonElement>("[data-radix-popper-content-wrapper] button")]
const labels = () => rows().map((row) => row.textContent)
const relevant = () => rows().find((row) => row.textContent === "Show Relevant")
const click = (element: HTMLElement) => act(async () => { element.click() })
const open = () => click(document.querySelector<HTMLButtonElement>("#root button")!)

beforeEach(async () => {
  calls = []
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.querySelector("#root")!)
  await act(async () => root.render(createElement(SidebarViewSwitcher, {
    view: "recents",
    onChange: (view) => calls.push(view),
    onShowRelevantChange: (show) => {
      calls.push(show)
      useAppSettingsStore.setState(settings(show))
    },
  })))
  unmount = () => act(async () => root.unmount())
})
afterEach(async () => {
  await unmount()
  useAppSettingsStore.setState({ settings: null })
})

test("Show Relevant is ticked while on, and each click writes the other way", async () => {
  await act(async () => useAppSettingsStore.setState(settings(true)))
  await open()
  expect(labels()).toEqual(["Chats", "Projects", "Channels", "Archived", "Show Relevant"])
  expect(relevant()!.getAttribute("aria-pressed")).toBe("true")
  expect(relevant()!.querySelectorAll("svg")).toHaveLength(2)

  await click(relevant()!)
  expect(calls).toEqual([false])
  expect(rows()).toEqual([])

  await open()
  expect(relevant()!.getAttribute("aria-pressed")).toBe("false")
  expect(relevant()!.querySelectorAll("svg")).toHaveLength(1)
  await click(relevant()!)
  expect(calls).toEqual([false, true])
})

test("a server that doesn't name the setting gets no switch, and the views stay", async () => {
  await act(async () => useAppSettingsStore.setState(settings()))
  await open()
  expect(labels()).toEqual(["Chats", "Projects", "Channels", "Archived"])
  expect(document.querySelector("[role=separator]")).toBeNull()
  await click(rows()[2]!)
  expect(calls).toEqual(["channels"])
})
