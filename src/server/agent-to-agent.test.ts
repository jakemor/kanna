import { describe, expect, test } from "bun:test"
import { stripSystemMessages, toMessagePreview } from "../shared/message-preview"
import { splitReportSections } from "../shared/report-sections"
import { claudeToolset } from "./agent"
import { buildAgentToAgentNote, buildPromptRefusal, KANNA_USER_PROMPT_TOOLS, USER_PROMPT_TOOLS, userPromptToolsFor } from "./agent-to-agent"
import { KANNA_TOOLS } from "./kanna-tools"
import { SERVER_PROVIDERS } from "./provider-catalog"

const DEFAULT = { planMode: false, autoPlan: false }

describe("the tools that stop a turn for the user", () => {
  test("every provider is accounted for, with only Kanna's for the ones that cannot ask", () => {
    expect(Object.keys(USER_PROMPT_TOOLS).sort()).toEqual(SERVER_PROVIDERS.map((entry) => entry.id).sort())
    expect(userPromptToolsFor({ provider: "claude", ...DEFAULT })).toEqual(["AskUserQuestion", "ExitPlanMode", "request_secrets"])
    expect(userPromptToolsFor({ provider: "codex", ...DEFAULT })).toEqual(["request_user_input", "request_secrets"])
    expect(userPromptToolsFor({ provider: "cursor", ...DEFAULT })).toEqual(["request_secrets"])
    expect(userPromptToolsFor({ provider: "pi", ...DEFAULT })).toEqual(["request_secrets"])
    // Its question ends the turn in any mode. Its plan approval is Kanna's, not a tool.
    expect(userPromptToolsFor({ provider: "antigravity", ...DEFAULT })).toEqual(["ask_question", "request_secrets"])
    // Headless Grok answers its own question outside plan mode, so nothing waits.
    expect(userPromptToolsFor({ provider: "grok", ...DEFAULT })).toEqual(["request_secrets"])
    expect(userPromptToolsFor({ provider: "grok", planMode: true, autoPlan: false })).toEqual(["AskUserQuestion", "ExitPlanMode", "request_secrets"])
  })

  test("Kanna's are its tools that wait for the user", () => {
    expect(KANNA_USER_PROMPT_TOOLS).toEqual(KANNA_TOOLS.filter((tool) => tool.waitsForUser).map((tool) => tool.name))
  })

  test("Claude's are named as its toolset names them, and only when the session has them", () => {
    for (const autoPlan of [false, true]) {
      const named = userPromptToolsFor({ provider: "claude", planMode: false, autoPlan })
        .filter((name) => !KANNA_USER_PROMPT_TOOLS.includes(name))
      for (const name of named) expect(claudeToolset(autoPlan)).toContain(name)
      expect(named.includes("EnterPlanMode")).toBe(autoPlan)
    }
  })
})

describe("buildAgentToAgentNote", () => {
  test("says nobody is there, names the recipient's own tools, and says what to do instead", () => {
    expect(buildAgentToAgentNote({ provider: "claude", ...DEFAULT })).toBe(
      "While you work on this message you are talking to an agent, and nobody is at the other end to answer a prompt. "
      + "Do not call AskUserQuestion, ExitPlanMode or request_secrets: they fail here. "
      + "Where you would ask, make the reasonable choice and say what you assumed in your reply. "
      + "If you cannot go on, say what you need in your final reply and stop there.",
    )
    expect(buildAgentToAgentNote({ provider: "codex", ...DEFAULT })).toBe(
      "While you work on this message you are talking to an agent, and nobody is at the other end to answer a prompt. "
      + "Do not call request_user_input or request_secrets: they fail here. "
      + "Where you would ask, make the reasonable choice and say what you assumed in your reply. "
      + "If you cannot go on, say what you need in your final reply and stop there.",
    )
    // A provider is not told about tools it does not have.
    for (const provider of ["cursor", "pi", "grok"] as const) {
      const note = buildAgentToAgentNote({ provider, ...DEFAULT })
      expect(note).toContain("Do not call request_secrets: it fails here.")
      expect(note).toContain("nobody is at the other end")
      expect(note).toContain("say what you assumed")
    }
    expect(buildAgentToAgentNote({ provider: "codex", ...DEFAULT })).not.toContain("AskUserQuestion")
  })

  test("a turn in plan mode still plans, and returns the plan instead of asking for approval", () => {
    const claude = buildAgentToAgentNote({ provider: "claude", planMode: true, autoPlan: false })
    expect(claude).toContain("Do not call AskUserQuestion, ExitPlanMode or request_secrets: they fail here.")
    expect(claude).toEndWith("This turn is in plan mode: plan without editing, and give the plan as your final reply instead of asking for it to be approved.")
    expect(buildAgentToAgentNote({ provider: "codex", planMode: true, autoPlan: false })).toContain("give the plan as your final reply")
    expect(buildAgentToAgentNote({ provider: "grok", planMode: true, autoPlan: false })).toContain("Do not call AskUserQuestion, ExitPlanMode or request_secrets: they fail here.")

    // Auto Plan lets Claude put itself in plan mode, where approval is the only way out.
    const auto = buildAgentToAgentNote({ provider: "claude", planMode: false, autoPlan: true })
    expect(auto).toContain("Do not call AskUserQuestion, ExitPlanMode, EnterPlanMode or request_secrets: they fail here.")
    expect(auto).toEndWith("If you plan first, put the plan in your reply and carry it out without waiting for approval, unless you were asked only for a plan.")
    expect(buildAgentToAgentNote({ provider: "claude", ...DEFAULT })).not.toContain("plan")
  })

  test("it is short, since every message between agents carries it", () => {
    expect(buildAgentToAgentNote({ provider: "claude", ...DEFAULT }).length).toBeLessThan(400)
    expect(buildAgentToAgentNote({ provider: "claude", planMode: true, autoPlan: true }).length).toBeLessThan(500)
  })

  test("in the notice's block it is hidden wherever a message is shown, and is no report header", () => {
    const note = buildAgentToAgentNote({ provider: "claude", planMode: true, autoPlan: true })
    const notice = `<system-message>This message was sent by the agent in Kanna chat "Release train" (chat id sender-1), not typed by the user. It started this chat, and your final reply is sent back to it when you finish. ${note}</system-message>`
    expect(note).not.toContain("<")
    expect(stripSystemMessages(`audit the parser\n\n${notice}`)).toBe("audit the parser")
    expect(toMessagePreview(`audit the parser\n\n${notice}`)).toBe("audit the parser")
    // Next to a report, it adds no part and takes no words from one.
    const report = `<system-message>\nSub-chat completed: [Audit](/chat/child-1) (chat id child-1)\n</system-message>\n\nFound two bugs.\n\n${notice}`
    expect(splitReportSections(report, ["child-1"])).toEqual([{ chatId: "child-1", status: "completed", body: "Found two bugs." }])
    // Even were the sender one of the report's chats, the notice reads as no status and no adoption.
    expect(splitReportSections(`${notice}\n\nhello`, ["sender-1"])).toEqual([{ chatId: "sender-1", status: null, body: "hello" }])
  })
})

describe("buildPromptRefusal", () => {
  test("says nobody is watching, and sends the question to the chat that sent the work", () => {
    const question = buildPromptRefusal("ask_user_question")
    expect(question).toStartWith("Another chat sent you this work, and nobody is watching this chat, so nobody can answer this here.")
    expect(question).toContain("put the question in your final reply and end your turn")
    // As the note says, a question it can settle itself is no reason to stop.
    expect(question).toContain("make the reasonable choice and say what you assumed")
  })

  test("a secret is named and asked for up the chain, never its value", () => {
    const secrets = buildPromptRefusal("request_secrets")
    expect(secrets).toContain("nobody can enter secrets here")
    expect(secrets).toContain("name each secret you need and what it is for in your final reply")
    // It is saved on the sender's side, and read from here while this chat works for it.
    expect(secrets).toContain("It can ask the user and save them on its side.")
    expect(secrets).toContain("After that `kanna secret exec` here finds them: a chat can use the secrets of the chat that sent it work.")
  })

  test("a plan is given as the reply, for the sender to approve", () => {
    expect(buildPromptRefusal("exit_plan_mode")).toContain("Give the plan as your final reply and end your turn")
  })
})
