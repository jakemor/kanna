import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router-dom"
import type { AppSettingsSnapshot } from "../../../shared/types"
import { ThemeProvider } from "../../hooks/useTheme"
import { GeneralSection } from "./GeneralSection"

function render(settings: Partial<AppSettingsSnapshot>) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ThemeProvider>
        <GeneralSection
          appVersion="0.93.1"
          state={{
            appSettings: settings as AppSettingsSnapshot,
            updateSnapshot: null,
            handleWriteAppSettings: async () => {},
            handleCheckForUpdates: async () => {},
            handleInstallUpdate: async () => {},
          }}
        />
      </ThemeProvider>
    </MemoryRouter>
  )
}

const relevantSwitch = (html: string) => html.match(/<button[^>]*aria-label="Show Relevant"[^>]*>/)?.[0]

describe("the Show Relevant row", () => {
  test("follows the server's setting", () => {
    expect(relevantSwitch(render({ relevantSectionEnabled: true }))).toContain('aria-checked="true"')
    expect(relevantSwitch(render({ relevantSectionEnabled: false }))).toContain('aria-checked="false"')
  })

  test("is left out on a server that doesn't name the setting, and its neighbours stay", () => {
    const html = render({})
    expect(html).not.toContain("Show Relevant")
    expect(html).toContain("Project Icons in Chats")
  })
})
