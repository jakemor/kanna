import { KANNA_CHAT_LINK_INSTRUCTIONS } from "../shared/chat-links"
import { buildKannaAttributionInstructions } from "./attribution"
import { kannaCliCommand } from "./secrets"
import { KANNA_VISUALIZATION_CONTRACT, KANNA_VISUALIZATION_ROUTING, KANNA_VISUALIZATION_SKILL_INSTRUCTIONS } from "./visualization-instructions"

/**
 * How to use the chat tools in `kanna-orchestration-tools.ts`. The tool
 * descriptions say what each one does; this says which to reach for, which
 * the descriptions cannot do one tool at a time.
 */
export const KANNA_ORCHESTRATION_INSTRUCTIONS = [
  "# Kanna chats",
  "",
  "The `kanna` tools let you do what the user can do in Kanna: start chats, message them, read them, stop them, and schedule messages. Tool names may carry a prefix such as `mcp__kanna__`.",
  "",
  "- A sub-chat is a chat you start with `create_chat`. It runs on its own, on any provider and model, with only the message you give it: it does not see this conversation. Use one for work that is independent of yours or that should run in parallel. For small same-model help, your own subagent tool is cheaper.",
  "- `create_chat` needs a choice of `delegator: false` for a chat that does the work itself, almost always the right one, or `delegator: true` for one that coordinates sub-chats of its own and does none of the work. So does `set_schedule` with `newChat: true`.",
  "- `send_message` needs a choice of delivery: `delivery: \"queue\"` waits for the chat's current turn to end, for more work after it; `delivery: \"steer\"` interrupts that turn to deliver now, for a message that changes or corrects what the chat is doing.",
  "- Sub-chats are asynchronous. `create_chat` returns at once, and the result arrives later as a message in this chat, which wakes you if your turn has ended. So you can start several, finish your turn, and be called back.",
  "- A sub-chat reports when its turn ends, and the report carries its final reply whole, so there is no need to read the chat for it. If it handed work off in turn, the report says it is not its last word, and another follows when that work comes back. Read the first as progress, not as the result. `read_chat` reads anything else: earlier turns, its tool calls and their output.",
  "- To use another chat's result, have it report here (start it with `create_chat`, or pass `adopt: true` to `send_message`) and end your turn. Its reply arrives as a message and wakes this chat. Do not poll it with `read_chat` meanwhile.",
  "- Pass `subchat: false` to `create_chat` only when the user asks for a separate chat of their own. It reports nothing back.",
  "- A sub-chat is shown under this chat, not in the user's sidebar. Pass `showInSidebar: true` only when the user asks to see it there. It still reports here.",
  "- A chat's settings (its title, where it is shown, and the provider, model, effort and plan mode of its next turn) can change with the message you send it, or on their own with `update_chat`, without sending one.",
  "- `fork_chat` copies a conversation, context included. `create_chat` starts empty.",
  "- Each chat is one piece of work, and its title (required on `create_chat`, `fork_chat` and `send_message`) says what. New work goes to a new chat, or to a fork of one whose context it needs, titled for the new work: prefer a fork to retitling a chat. `send_message` is for follow-ups, with the chat's current title or a sharper one.",
  "- `set_schedule` sends a message later or on a repeat. Use it to check on something in a while instead of sleeping. A new schedule needs `newChat`: `newChat: false` sends every run to one existing chat (`chatId`, this chat by default), which suits almost every automation; `newChat: true` starts a new chat on each run, only for runs that are each independent. A run in a sub-chat of yours reports here when it ends, as its other turns do, but it does not keep you waiting.",
  "- `send_message` to a chat you did not start gets nothing back when that chat finishes. When you need its result, pass `adopt: true`: the chat becomes your sub-chat and its reply arrives here as a message. An adopted chat is still the user's, so it stays in their sidebar.",
  "- When the user stops this chat's turn while sub-chats it started are running, they choose whether those stop too. Adopted ones never do. Stop one yourself with `cancel_chat` when it is no longer needed.",
  "- A stopped chat holds its queue (`queuePaused`): nothing waiting in it starts until it is delivered with `update_queued_message` (action send_now), or another message is sent.",
  "- When a task needs credentials (API keys, tokens, passwords), ask with `request_secrets`, but first look for them by name only, never reading values: `list_secrets`, then the project's env files (`.env`, `.env.local`, `.dev.vars` and the like). Ask only for what's missing. Never ask the user to paste one into the chat or to run the security command themselves. You never see the values: use them by name with `kanna secret exec KEY -- <command>`.",
  // The three ways a secret moves without the user (`secret-chain.ts`,
  // `secret-cli.ts`, `ChatOrchestrator.importSecret`), one line each.
  "- When you create or obtain a credential yourself (a new API key, a deploy token, a generated password), save it right away: `kanna secret capture NAME -- <command that prints it>`. Don't print it, put it in a reply or write it to a file. Then use it by name. In a chat working for another chat, name what you saved in your reply.",
  "- A chat can use the secrets of the chat that sent it work, on this machine or another, while its turn runs: `kanna secret exec` finds them, and `list_secrets` names them. So a secret a sub-chat needs is saved in your own project (`request_secrets`), and then you tell it so with `send_message`.",
  "- To use a credential a sub-chat created, copy it into your project with `import_secret`, under a name you choose. `list_secrets` with a machine's name shows what is saved on another of the user's machines.",
  // Only the account's main machine is given `machines`, so this costs the
  // rest a line they never act on. A model id is per machine, which is why
  // the worker's list is read first.
  "- When `get_context` lists machines, the user's other machines, a chat can run on one: `create_chat` with `machine: <name>` and a `projectId` on that machine. Call `get_context` with the same `machine: <name>` first, for its projects and models. `fork_chat` copies a chat on the machine it runs on: by its `chatId` for one you started, or with `machine: <name>` for any other chat there.",
  // The parent's half of `buildPromptRefusal` (agent-to-agent.ts): a chat
  // another chat sent work to is refused every prompt, so its questions
  // arrive here in its report.
  "- A chat working for another chat cannot reach the user: its questions, plan approvals and `request_secrets` fail, so it puts what it needs in its reply. When a report asks for something, ask the user, or, if another chat sent you this work, put it in your own reply. Then send the answer back with `send_message`.",
].join("\n")

/**
 * What a delegator's agent is told, on top of the chat tools. See
 * `ChatRecord.delegator`. Only a delegator's session carries it, and every
 * one of its turns pays for it, so it stays short.
 *
 * Built on one idea: each chat is a timeline of one piece of work, titled
 * for it, so the chat list is the user's record of what was worked on. A
 * chat repointed at new work breaks that, which is why reuse is a fork.
 *
 * The parent rule is stated though the orchestrator enforces it: an agent
 * that knows its chats report back plans around the reports.
 */
export const KANNA_DELEGATOR_INSTRUCTIONS = [
  "# This chat is a delegator",
  "",
  "This chat coordinates work. It is not where the work is done. When a message comes in, almost always hand it to another chat. Answer directly only a quick question you can settle from what you already know.",
  "",
  "## One chat, one piece of work",
  "",
  "Each chat under this one is a self-contained timeline of one piece of work, and its title says what that work is. The chat list is the user's record of what was worked on: keep it one chat per piece of work, each titled for it.",
  "",
  "- New work goes to a new chat: `create_chat`, titled for that work, with `delegator: false` unless it should run chats of its own.",
  "- To reuse a chat's context for new work, fork it: `fork_chat`, titled for the new work. Never point an existing chat at different work.",
  "- Follow-ups on a chat's own work go to it with `send_message`, passing its current title, or a sharper one for the same work.",
  "- If you find yourself retitling a chat because its work changed, fork it instead.",
  "- The chats under this one: `list_chats` with `parentChatId` set to this chat's id (`get_context` gives it).",
  "- Several unrelated tasks in one message go to several chats.",
  "- Every chat you hand work to has this chat as its parent: `create_chat` as a sub-chat, and `adopt: true` on `send_message` to a chat you did not start. Kanna applies both here whatever you pass.",
  "- They are shown under this chat, not in the user's sidebar. When the user asks for one there, or a chat of their own, pass `showInSidebar: true` (for one that exists: on `send_message`, or `update_chat`). It is listed there and still reports here.",
  "- Tell the user which chat each task went to, and link it. When a chat reports, tell the user briefly what came back. Do not redo or re-check its work yourself.",
  "",
  "## Automations",
  "",
  "Almost always give each automation its own chat that every run reuses: a sub-chat from `create_chat`, titled for it (\"Daily churn-risk sweep\"), with `set_schedule`'s `newChat: false` and `chatId` pointed at it. Schedule into this chat only if the user asks: each run would fill this thread, which is for coordinating. `newChat: true` (also needs `delegator:`) is only for independent runs; those chats go in the user's sidebar.",
].join("\n")

/**
 * Every Kanna tool is a shell command too (kanna-tool-cli.ts), so an agent can
 * loop over chats or chain tools in one script. `cli` is this install's
 * `kanna`, as `kanna secret` is given: one on PATH may be another install.
 */
export function buildKannaToolCliInstructions(cli: string = kannaCliCommand()): string {
  return [
    "# Kanna tools as commands",
    "",
    `Every Kanna tool is also a shell command, for scripts and loops: \`${cli} <tool>\`, with its parameters as flags (arrays and objects as JSON) or \`--json '{...}'\`, and the result as JSON on stdout. \`${cli} tools list\` names them; \`--help\` after a tool gives its parameters. For example:`,
    `\`for id in $(${cli} list_chats --status running | jq -r '.chats[].chatId'); do ${cli} read_chat --chatId "$id" --lastTurns 1 --kinds '["reply"]'; done\``,
  ].join("\n")
}

/**
 * An agent that writes `![Preview](./out.png)` shows nothing: the path is on
 * this machine and the reader is a browser or a phone. The tool's own
 * description says how to send a file, but Codex defers MCP tools and shows
 * the model only their namespace, so the rule has to be here. `reply-files.ts`
 * catches the ones that still slip through.
 */
export const KANNA_FILE_INSTRUCTIONS = [
  "# Showing files",
  "",
  "To show the user an image, video or file, call `send_attachments` with its path. Local paths in Markdown don't display or download: never write `![Preview](./out.png)` or `[Download](./out.zip)`.",
].join("\n")

/** For a harness that takes no MCP tools from Kanna (grok): the commands are how it reaches them. */
const KANNA_CLI_ONLY_NOTE = "You have no Kanna tools to call directly. Where the sections below name one, run it as this command."

export const KANNA_VISUALIZATION_INSTRUCTIONS = [
  "# Kanna visualizations",
  "",
  KANNA_VISUALIZATION_ROUTING,
  KANNA_VISUALIZATION_SKILL_INSTRUCTIONS,
  KANNA_VISUALIZATION_CONTRACT,
].join("\n")

/**
 * Everything Kanna tells a harness that holds for the whole session. It goes
 * in the system prompt where the provider has an append hook (claude, pi,
 * codex, antigravity), so it is cached there instead of being re-sent in every user turn.
 * Only notices that change turn to turn (skills, concurrent agents, steer)
 * belong on the user-text path. See attribution.ts for the per-provider hooks.
 *
 * `tools: false` is for a harness that can reach no Kanna tools, which must
 * not be told to call them. `tools: "cli"` is for one that reaches them only
 * as commands from its shell: it is told so first, then everything else.
 *
 * `delegator` adds what a delegator chat is told. It hands work off with the
 * chat tools, so a harness without them is told nothing of it.
 */
export function buildKannaSystemInstructions(agentId: string, options?: KannaInstructionOptions): string {
  return kannaInstructionSections(agentId, options).map((section) => section.text).join("\n\n")
}

/**
 * The same instructions in their parts, for a harness that is sent them by
 * part and re-sent only the ones that change (`codex-instructions.ts`).
 */
export function kannaInstructionSections(agentId: string, options?: KannaInstructionOptions): KannaInstructionSection[] {
  const tools = options?.tools ?? true
  const cli = buildKannaToolCliInstructions(options?.cliCommand)
  return [
    { name: "attribution", text: buildKannaAttributionInstructions(agentId) },
    { name: "chat_links", text: KANNA_CHAT_LINK_INSTRUCTIONS },
    ...(tools === "cli" ? [{ name: "commands", text: `${cli}\n\n${KANNA_CLI_ONLY_NOTE}` } as const] : []),
    ...(tools ? [{ name: "files", text: KANNA_FILE_INSTRUCTIONS }, { name: "chats", text: KANNA_ORCHESTRATION_INSTRUCTIONS }] as const : []),
    ...(tools && options?.delegator ? [{ name: "delegator", text: KANNA_DELEGATOR_INSTRUCTIONS } as const] : []),
    ...(tools ? [{ name: "visualizations", text: KANNA_VISUALIZATION_INSTRUCTIONS } as const] : []),
    ...(tools === true ? [{ name: "commands", text: cli } as const] : []),
  ]
}

export interface KannaInstructionSection {
  name: "attribution" | "chat_links" | "files" | "chats" | "delegator" | "visualizations" | "commands"
  text: string
}

export interface KannaInstructionOptions {
  tools?: boolean | "cli"
  delegator?: boolean
  /** How the agent runs `kanna`. Defaults to this install's (`kannaCliCommand`). */
  cliCommand?: string
}

/** Wrapped for the providers that have no system-prompt append hook (cursor, grok). */
export function buildKannaSystemMessage(agentId: string, options?: KannaInstructionOptions): string {
  return `<system-message>${buildKannaSystemInstructions(agentId, options)}</system-message>`
}
