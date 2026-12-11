import { VISUALIZATION_TOOL_NAME } from "./visualization"
import { ATTACHMENT_TOOL_NAMES, resolveChartKeys, type ChartToolPayload } from "./display-tools"
import type { RequestSecretsToolResult, SecretFieldRequest } from "./secrets"
import type {
  AskUserQuestionItem,
  AskUserQuestionAnswerMap,
  AskUserQuestionToolResult,
  ExitPlanModeToolResult,
  HydratedToolCall,
  NormalizedToolCall,
  ReadFileToolResult,
  TodoItem,
} from "./types"

/** The Kanna tools whose call is drawn as a card for the chat they started or messaged. */
export const CHAT_TOOL_NAMES: readonly string[] = ["create_chat", "fork_chat", "send_message"]

/** The Kanna tools whose call is drawn as a card for the schedule they set, changed or deleted. */
export const SCHEDULE_TOOL_NAMES: readonly string[] = ["set_schedule", "delete_schedule"]

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/**
 * Providers do not all use Claude's lowercase TodoWrite status values. Cursor
 * currently emits protobuf-style `TODO_STATUS_*` names, so normalize at the
 * shared boundary before the UI sees them. Unknown values stay visible as
 * pending work instead of making the transcript renderer throw.
 */
export function normalizeTodoStatus(value: unknown): TodoItem["status"] {
  if (typeof value !== "string") return "pending"

  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^todo_status_/, "")
    .replace(/[\s-]+/g, "_")

  if (normalized === "completed" || normalized === "in_progress" || normalized === "pending") {
    return normalized
  }
  return "pending"
}

function normalizeTodoItems(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return []

  return value.flatMap((item) => {
    const record = asRecord(item)
    if (!record) return []

    const content = typeof record.content === "string" ? record.content : ""
    return [{
      content,
      status: normalizeTodoStatus(record.status),
      activeForm: typeof record.activeForm === "string" ? record.activeForm : content,
    }]
  })
}

export function normalizeToolCall(args: {
  toolName: string
  toolId: string
  input: Record<string, unknown>
}): NormalizedToolCall {
  const { toolName, toolId, input } = args

  if (toolName === VISUALIZATION_TOOL_NAME) {
    // Executable HTML lives in immutable media, not duplicated into every transcript update.
    const payload = { title: input.title, height: input.height }
    return { kind: "tool", toolKind: "display", toolName, toolId, input: { payload }, rawInput: payload }
  }

  if (toolName === "show_chart" || ATTACHMENT_TOOL_NAMES.includes(toolName)) {
    // Native clients cannot depend on the order of keys in a JSON object.
    const chartKeys = toolName === "show_chart" && Array.isArray(input.data)
      ? resolveChartKeys(input as unknown as ChartToolPayload) : undefined
    const payload = chartKeys ? { ...input, xAxisKey: chartKeys.xKey, dataKeys: chartKeys.keys } : input
    return { kind: "tool", toolKind: "display", toolName, toolId, input: { payload }, rawInput: payload }
  }

  if (CHAT_TOOL_NAMES.includes(toolName)) {
    return { kind: "tool", toolKind: "chat", toolName, toolId, input: { payload: input }, rawInput: input }
  }
  if (SCHEDULE_TOOL_NAMES.includes(toolName)) {
    return { kind: "tool", toolKind: "schedule", toolName, toolId, input: { payload: input }, rawInput: input }
  }

  switch (toolName) {
    case "AskUserQuestion":
      return {
        kind: "tool",
        toolKind: "ask_user_question",
        toolName,
        toolId,
        input: {
          questions: Array.isArray(input.questions) ? (input.questions as AskUserQuestionItem[]) : [],
        },
        rawInput: input,
      }
    case "ExitPlanMode":
      return {
        kind: "tool",
        toolKind: "exit_plan_mode",
        toolName,
        toolId,
        input: {
          plan: typeof input.plan === "string" ? input.plan : undefined,
          summary: typeof input.summary === "string" ? input.summary : undefined,
        },
        rawInput: input,
      }
    case "request_secrets":
      return {
        kind: "tool",
        toolKind: "request_secrets",
        toolName,
        toolId,
        input: {
          ...(typeof input.title === "string" ? { title: input.title } : {}),
          reason: typeof input.reason === "string" ? input.reason : "",
          fields: Array.isArray(input.fields) ? (input.fields as SecretFieldRequest[]) : [],
        },
        rawInput: input,
      }
    case "TodoWrite":
      return {
        kind: "tool",
        toolKind: "todo_write",
        toolName,
        toolId,
        input: {
          todos: normalizeTodoItems(input.todos),
        },
        rawInput: input,
      }
    case "Skill":
      return {
        kind: "tool",
        toolKind: "skill",
        toolName,
        toolId,
        input: {
          skill: typeof input.skill === "string" ? input.skill : "",
        },
        rawInput: input,
      }
    case "Glob":
      return {
        kind: "tool",
        toolKind: "glob",
        toolName,
        toolId,
        input: {
          pattern: typeof input.pattern === "string" ? input.pattern : "",
        },
        rawInput: input,
      }
    case "Grep":
      return {
        kind: "tool",
        toolKind: "grep",
        toolName,
        toolId,
        input: {
          pattern: typeof input.pattern === "string" ? input.pattern : "",
          outputMode: typeof input.output_mode === "string" ? input.output_mode : undefined,
        },
        rawInput: input,
      }
    case "Bash":
      return {
        kind: "tool",
        toolKind: "bash",
        toolName,
        toolId,
        input: {
          command: typeof input.command === "string" ? input.command : "",
          description: typeof input.description === "string" ? input.description : undefined,
          timeoutMs: typeof input.timeout === "number" ? input.timeout : undefined,
          runInBackground: Boolean(input.run_in_background),
        },
        rawInput: input,
      }
    case "WebSearch":
      return {
        kind: "tool",
        toolKind: "web_search",
        toolName,
        toolId,
        input: {
          query: typeof input.query === "string" ? input.query : "",
        },
        rawInput: input,
      }
    case "Read":
      return {
        kind: "tool",
        toolKind: "read_file",
        toolName,
        toolId,
        input: {
          filePath: typeof input.file_path === "string" ? input.file_path : "",
        },
        rawInput: input,
      }
    case "Write":
      return {
        kind: "tool",
        toolKind: "write_file",
        toolName,
        toolId,
        input: {
          filePath: typeof input.file_path === "string" ? input.file_path : "",
          content: typeof input.content === "string" ? input.content : "",
        },
        rawInput: input,
      }
    case "Edit":
      return {
        kind: "tool",
        toolKind: "edit_file",
        toolName,
        toolId,
        input: {
          filePath: typeof input.file_path === "string" ? input.file_path : "",
          oldString: typeof input.old_string === "string" ? input.old_string : "",
          newString: typeof input.new_string === "string" ? input.new_string : "",
        },
        rawInput: input,
      }
  }

  const mcpMatch = toolName.match(/^mcp__(.+?)__(.+)$/)
  if (mcpMatch) {
    return {
      kind: "tool",
      toolKind: "mcp_generic",
      toolName,
      toolId,
      input: {
        server: mcpMatch[1],
        tool: mcpMatch[2],
        payload: input,
      },
      rawInput: input,
    }
  }

  if (typeof input.subagent_type === "string") {
    return {
      kind: "tool",
      toolKind: "subagent_task",
      toolName,
      toolId,
      input: {
        subagentType: input.subagent_type,
        description: typeof input.description === "string" ? input.description : undefined,
        prompt: typeof input.prompt === "string" ? input.prompt : undefined,
      },
      rawInput: input,
    }
  }

  return {
    kind: "tool",
    toolKind: "unknown_tool",
    toolName,
    toolId,
    input: {
      payload: input,
    },
    rawInput: input,
  }
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

type ReadStructuredTextBlock = {
  type: "text"
  text: string
}

/**
 * Either inline base64 (`data`) or a file the server stored beside the
 * transcript (`url`, see server/transcript-media.ts). Exactly one is set.
 */
type ReadStructuredImageBlock = {
  type: "image"
  data?: string
  url?: string
  mimeType?: string
}

function normalizeReadBlocks(value: unknown): Array<ReadStructuredTextBlock | ReadStructuredImageBlock> {
  const blocks = (
    value
    && typeof value === "object"
    && "content" in value
    && Array.isArray((value as { content?: unknown }).content)
  )
    ? (value as { content: unknown[] }).content
    : Array.isArray(value)
      ? value
      : []

  const normalized: Array<ReadStructuredTextBlock | ReadStructuredImageBlock> = []

  for (const block of blocks) {
    if (!block || typeof block !== "object" || !("type" in block)) {
      continue
    }

    if (block.type === "text" && typeof block.text === "string") {
      normalized.push({ type: "text", text: block.text })
      continue
    }

    if (block.type === "image") {
      if ("url" in block && typeof block.url === "string" && block.url) {
        normalized.push({
          type: "image",
          url: block.url,
          mimeType: typeof block.mimeType === "string" ? block.mimeType : undefined,
        })
        continue
      }

      if ("data" in block && typeof block.data === "string") {
        normalized.push({
          type: "image",
          data: block.data,
          mimeType: typeof block.mimeType === "string" ? block.mimeType : undefined,
        })
        continue
      }

      if (
        "source" in block
        && block.source
        && typeof block.source === "object"
        && "type" in block.source
        && block.source.type === "base64"
        && "data" in block.source
        && typeof block.source.data === "string"
      ) {
        normalized.push({
          type: "image",
          data: block.source.data,
          mimeType: typeof block.source.media_type === "string" ? block.source.media_type : undefined,
        })
      }
    }
  }

  return normalized
}

export function hydrateToolResult(tool: NormalizedToolCall, raw: unknown): HydratedToolCall["result"] {
  const parsed = parseJsonValue(raw)

  switch (tool.toolKind) {
    case "ask_user_question": {
      const record = asRecord(parsed)
      const answers = asRecord(record?.answers) ?? (record ? record : {})
      return {
        answers: Object.fromEntries(
          Object.entries(answers).map(([key, value]) => {
            if (Array.isArray(value)) {
              return [key, value.map((entry) => String(entry))]
            }
            if (value && typeof value === "object" && Array.isArray((value as { answers?: unknown }).answers)) {
              return [key, (value as { answers: unknown[] }).answers.map((entry) => String(entry))]
            }
            if (value == null || value === "") {
              return [key, []]
            }
            return [key, [String(value)]]
          })
        ) as AskUserQuestionAnswerMap,
        ...(record?.discarded === true ? { discarded: true } : {}),
      } satisfies AskUserQuestionToolResult
    }
    case "exit_plan_mode": {
      const record = asRecord(parsed)
      return {
        confirmed: typeof record?.confirmed === "boolean" ? record.confirmed : undefined,
        clearContext: typeof record?.clearContext === "boolean" ? record.clearContext : undefined,
        message: typeof record?.message === "string" ? record.message : undefined,
        ...(record?.discarded === true ? { discarded: true } : {}),
      } satisfies ExitPlanModeToolResult
    }
    case "request_secrets": {
      const record = asRecord(parsed)
      const names = (value: unknown) => Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : []
      return {
        saved: names(record?.saved),
        skipped: names(record?.skipped),
        ...(record?.cancelled === true ? { cancelled: true } : {}),
        ...(record?.discarded === true ? { discarded: true } : {}),
      } satisfies RequestSecretsToolResult
    }
    case "read_file":
      if (typeof parsed === "string") {
        return parsed
      }
      const blocks = normalizeReadBlocks(parsed)
      if (blocks.length > 0) {
        return {
          content: blocks
            .flatMap((block) => block.type === "text" ? [block.text] : [])
            .join(""),
          blocks,
        } satisfies ReadFileToolResult
      }

      const record = asRecord(parsed)
      return {
        content: typeof record?.content === "string" ? record.content : JSON.stringify(parsed, null, 2),
      } satisfies ReadFileToolResult
    default:
      return parsed
  }
}
