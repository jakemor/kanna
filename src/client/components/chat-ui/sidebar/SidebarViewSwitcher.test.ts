import { expect, test } from "bun:test"
import path from "node:path"

test("the sidebar's view menu, in a DOM (SidebarViewSwitcher.dom.tsx)", async () => {
  const file = `./${path.relative(process.cwd(), path.join(import.meta.dir, "SidebarViewSwitcher.dom.tsx"))}`
  const child = Bun.spawn([process.execPath, "test", file], { stdout: "pipe", stderr: "pipe" })
  const output = await new Response(child.stderr).text()
  expect({ code: await child.exited, output: child.exitCode === 0 ? "" : output }).toEqual({ code: 0, output: "" })
}, 30_000)
