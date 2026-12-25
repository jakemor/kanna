import { z } from "zod"
import { SECRET_KEY_MAX_LENGTH, SECRET_KEY_PATTERN, SECRET_REQUEST_MAX_FIELDS, SECRET_REQUEST_TITLE_MAX_LENGTH, type RequestSecretsInput } from "../shared/secrets"
import { TEMPORARY_SECRET_KEY } from "../shared/secrets"
import type { KannaToolDefinition } from "./kanna-tools"
import type { ChatOrchestrator } from "./orchestrator"
import { kannaCliCommand } from "./secrets"

/**
 * Credentials without the chat seeing them. `request_secrets` puts a form in
 * front of the user and waits like AskUserQuestion; the values go straight
 * from the form to the keychain (`secrets.submit`, then `secrets.ts`), and
 * the agent hears back names. It uses them through `kanna secret exec`.
 *
 * The schema stays flat, without unions, as the chat tools' do: each harness
 * converts it its own way (see `kanna-tool-adapters.ts`).
 *
 * The user can also attach one to a message before being asked
 * (`SecretsService.stage`); `rename_secret` names one they only described.
 *
 * A secret has two other ways in, neither through the user. An agent saves a
 * credential it made itself with `kanna secret capture` (`secret-cli.ts`),
 * and a chat copies one from a chat it delegated to with `import_secret`.
 * And a chat reads through to the secrets of the chat that sent it work
 * (`secret-chain.ts`). No tool takes a value as input or gives one back to
 * the model: a tool's input and result are in the transcript.
 */

const requestSecrets = z.strictObject({
  // The heading is a few words. A whole paragraph there pushed the fields
  // down the card, so the why has its own place behind an info button.
  title: z.string().trim().min(1).max(SECRET_REQUEST_TITLE_MAX_LENGTH, { error: `A few words, at most ${SECRET_REQUEST_TITLE_MAX_LENGTH} characters. Put the rest in reason.` })
    .describe("The form's heading: a few words naming what you ask for, e.g. \"Cloudflare API token for kanna-site\". Not a sentence."),
  reason: z.string().trim().max(500).optional()
    .describe("Why the task needs these and what you'll do with them, a sentence or two. The user opens it from the heading."),
  fields: z.array(z.strictObject({
    key: z.string().max(SECRET_KEY_MAX_LENGTH).regex(SECRET_KEY_PATTERN, { error: "Keys are environment-variable names: A-Z, 0-9 and _, starting with a letter." })
      .describe("The environment variable it becomes, e.g. GOOGLE_CLIENT_SECRET."),
    label: z.string().max(80).optional().describe("What the user sees over the field. Defaults to the key."),
    description: z.string().max(1000).optional().describe("Instructions: where to find or how to make it, e.g. \"Google Cloud console > APIs & Services > Credentials\". Shown in full from an info button on the field; write links as https:// URLs. Not whether it's optional: the form shows that."),
    secret: z.boolean().optional().describe("Default true: masked. False only for what is not sensitive, such as a client ID or a region."),
    optional: z.boolean().optional().describe("The user may leave it empty. Default false."),
  })).min(1).max(SECRET_REQUEST_MAX_FIELDS)
    .refine((fields) => new Set(fields.map((field) => field.key)).size === fields.length, { error: "Each key may appear once." })
    .describe("Every value the task needs, asked for in this one call."),
})

const secretName = (what: string) => z.string().max(SECRET_KEY_MAX_LENGTH)
  .regex(SECRET_KEY_PATTERN, { error: "Secret names are environment-variable names: A-Z, 0-9 and _, starting with a letter." })
  .describe(what)

const listSecrets = z.strictObject({
  machine: z.string().optional().describe("One of the names in get_context's machines, which only the account's main machine has. Names the secrets saved on that machine, by project, instead of this chat's."),
})

const importSecret = z.strictObject({
  chatId: z.string().describe("The chat that has the secret: a sub-chat of this one, or one below it, on this machine or another."),
  key: secretName("The secret's name in that chat's project."),
  as: secretName("The name to save it under here. Defaults to key. It must be free: nothing is replaced.").optional(),
})

function orchestration(context: { orchestration?: ChatOrchestrator }) {
  if (!context.orchestration) throw new Error("The chat tools are not available in this session.")
  return context.orchestration
}

/** How to use the given names, for the agent to copy. */
function usage(keys: string[]) {
  return `${kannaCliCommand()} secret exec ${keys.length > 0 ? keys.join(" ") : "KEY"} -- <command> [args...]`
}

export const REQUEST_SECRETS_TOOL: KannaToolDefinition = {
  name: "request_secrets",
  description: [
    "Ask the user for credentials (API keys, tokens, passwords, OAuth client IDs and secrets) in a form, saved in this machine's keychain for this project. Use it instead of asking them to paste one into the chat or to run security, export or a similar command. The chat waits until they save or cancel.",
    "",
    // Agents asked for keys the project's .env.local already held. Looking by
    // name keeps the promise that the agent never sees a value.
    "Before asking, look for the value. list_secrets names Kanna's saved ones. The project's env files may hold it: .env, .env.local, .env.development(.local) and the like, at the root and in the package's folder, and .dev.vars for Workers. Read names only, never values: `grep -o '^[A-Z0-9_]*=' .env.local`. If it's there, don't ask: let the tool load the file itself, or load it into the command with `set -a; . ./.env.local; set +a; <command>`. Ask only for what's missing, and say in reason where you looked.",
    "",
    "The values are never visible to you: the result names the keys saved and skipped. Use them by name: `kanna secret exec KEY [KEY...] -- <command>` runs the command with them set (the result gives the full path to run kanna by). Never try to print, echo, log or copy a value into a file, the chat or a commit, and don't read one back with security or secret-tool. For example: kanna secret exec STRIPE_KEY -- sh -c 'curl -u \"$STRIPE_KEY:\" https://api.stripe.com/v1/charges'.",
    "",
    "A credential you create or obtain yourself needs no form: save it at once with `kanna secret capture NAME -- <command that prints it>`, and never print it, put it in a reply or write it to a file.",
    "",
    "Give the form a short title, such as \"Cloudflare API token for kanna-site\", and say in reason why you need the values. Ask for everything a task needs in one call. Set secret: false only for a value that is not sensitive. A field's description says where to find the value or how to make it, with https:// links, not whether it's optional: the form shows that.",
  ].join("\n"),
  schema: requestSecrets,
  waitsForUser: true,
  execute: async (input, context) => {
    if (!context.requestSecrets) throw new Error("Secrets can't be requested in this session.")
    const result = await context.requestSecrets(input as unknown as RequestSecretsInput)
    const reply = {
      ...result,
      ...(result.saved.length > 0 ? { use: usage(result.saved) } : {}),
    }
    return {
      content: [{ type: "text", text: JSON.stringify(reply) }],
      // The card reads names and the outcome; the hint is for the agent.
      transcriptContent: result,
    }
  },
}

export const LIST_SECRETS_TOOL: KannaToolDefinition = {
  name: "list_secrets",
  description: [
    "Name the secrets this chat can use, never their values: those saved for its project, with when each was saved, and fromSender, those of the chat that sent this one its work, which it can use while its turn runs.",
    "Use one with `kanna secret exec KEY -- <command>` (the result gives the full path to run kanna by).",
    "When you create or obtain a credential yourself, save it right away with `kanna secret capture NAME -- <command that prints it>`: don't print it, put it in a reply or write it to a file. In a chat working for another chat, name what you saved in your reply, so that chat can import it.",
    "Ask the user for a missing one with request_secrets, once the project's env files (.env, .env.local, .dev.vars and the like) don't have it either: check those by name only. On the account's main machine, machine names the secrets on another of the user's machines instead.",
  ].join(" "),
  schema: listSecrets,
  execute: async (input, context) => {
    const { machine } = listSecrets.parse(input)
    if (machine !== undefined) {
      return { content: [{ type: "text", text: JSON.stringify(await orchestration(context).listMachineSecrets(machine)) }] }
    }
    if (!context.secrets || !context.projectId) throw new Error("Secrets aren't available in this session.")
    const secrets = await context.secrets.list(context.projectId)
    // What the chain above adds to this project's own: a name saved here is
    // the one `kanna secret exec` uses, so it is not listed twice.
    const own = new Set(secrets.map((secret) => secret.key))
    const fromSender = ((await context.secretChain?.names(context.chatId)) ?? []).filter((name) => !own.has(name.key))
    const value = {
      secrets: secrets.map(({ key, savedAt, description }) => ({ key, savedAt: new Date(savedAt).toISOString(), ...(description ? { description } : {}) })),
      ...(fromSender.length > 0 ? { fromSender } : {}),
      use: usage([...secrets.map((secret) => secret.key), ...fromSender.map((name) => name.key)].slice(0, 3)),
    }
    return { content: [{ type: "text", text: JSON.stringify(value) }] }
  },
}

export const IMPORT_SECRET_TOOL: KannaToolDefinition = {
  name: "import_secret",
  description: "Copy a secret from a chat you handed work to into this chat's project, under a name you choose, without seeing its value. For a credential that chat created and saved (it names it in its reply; list_secrets with machine shows another machine's). The chat is a sub-chat of this one, or one below it, on this machine or another. Nothing here is replaced: if the name is taken, pass another in as. Then use it with `kanna secret exec`.",
  schema: importSecret,
  execute: async (input, context) => {
    const imported = await orchestration(context).importSecret(context.chatId, importSecret.parse(input))
    return { content: [{ type: "text", text: JSON.stringify({ ...imported, use: usage([imported.imported]) }) }], transcriptContent: imported }
  },
}

const renameSecret = z.strictObject({
  key: secretName("Its name now, such as ATTACHED_SECRET_7KQ2MX."),
  name: secretName("The environment variable it should be, e.g. OPENAI_API_KEY. It must be free: nothing is replaced."),
})

/**
 * A secret the user attached to a message with a description, not a name
 * (`SecretsService.commitStaged`), named by the agent that never sees it.
 *
 * One attached to a chat that sent this one its work may be saved in another
 * project, or on another machine, where this chat can't rename. It is copied
 * into this chat's project under the name instead, which also keeps it past
 * the turn it was lent for. Only a temporary name gets that: the rest of a
 * sender's secrets are lent and never kept (`secret-chain.ts`).
 */
export const RENAME_SECRET_TOOL: KannaToolDefinition = {
  name: "rename_secret",
  description: "Name a secret the user attached to a message with a description instead of a name. It is saved under a temporary name, ATTACHED_SECRET_ and six characters, until you give it the environment variable's name that fits, without seeing its value. Then use it with `kanna secret exec`. Secrets that already have a name can't be renamed.",
  schema: renameSecret,
  execute: async (input, context) => {
    if (!context.secrets || !context.projectId) throw new Error("Secrets aren't available in this session.")
    const { key, name } = renameSecret.parse(input)
    const project = { id: context.projectId, localPath: context.cwd }
    const saved = await context.secrets.list(project.id)
    let copied = false
    if (!saved.some((secret) => secret.key === key) && TEMPORARY_SECRET_KEY.test(key) && context.secretChain) {
      if (saved.some((secret) => secret.key === name)) throw new Error(`${name} is already saved for this project, and rename_secret replaces nothing. Pick another name.`)
      const value = (await context.secretChain.borrow(context.chatId, [key])).values[key]
      if (value !== undefined) {
        await context.secrets.set(project, name, value, { chatId: context.chatId })
        copied = true
      }
    }
    if (!copied) await context.secrets.rename(project, key, name)
    const result = { renamed: key, name, ...(copied ? { copied: true } : {}) }
    return { content: [{ type: "text", text: JSON.stringify({ ...result, use: usage([name]) }) }], transcriptContent: result }
  },
}

export const SECRET_TOOLS: readonly KannaToolDefinition[] = [REQUEST_SECRETS_TOOL, LIST_SECRETS_TOOL, IMPORT_SECRET_TOOL, RENAME_SECRET_TOOL]

const borrowSecrets = z.strictObject({ keys: z.array(secretName("A secret's name.")).min(1).max(SECRET_REQUEST_MAX_FIELDS) })
const captureSecret = z.strictObject({ key: secretName("The name to save under."), replace: z.boolean().optional() })

/**
 * What `kanna secret` asks of the server from a chat's shell (`secret-cli.ts`),
 * through the chat's tool gateway like any Kanna tool, so each call is the
 * chat's own, works only while its turn runs, and leaves a row in its
 * transcript. They are not tools a model is given: one answers with values,
 * which go to the command `kanna secret exec` runs and to nothing else.
 */
export const SECRET_CLI_TOOLS: readonly KannaToolDefinition[] = [
  {
    name: "borrow_secrets",
    description: "For kanna secret exec: the values of secrets this chat's own project does not have, from the chat that sent it work.",
    schema: borrowSecrets,
    execute: async (input, context) => {
      if (!context.secretChain) throw new Error("Secrets aren't available in this session.")
      const { values, from, missing, asked } = await context.secretChain.borrow(context.chatId, borrowSecrets.parse(input).keys)
      return {
        content: [{ type: "text", text: JSON.stringify({ values, missing, asked }) }],
        // The row is the record of the borrowing: which names, and from where.
        transcriptContent: { borrowed: from, ...(missing.length > 0 ? { missing } : {}) },
      }
    },
  },
  {
    name: "capture_secret",
    description: "For kanna secret capture: checks the name is free in this chat's project and says where to save. The value never comes here.",
    schema: captureSecret,
    execute: async (input, context) => {
      if (!context.secrets || !context.projectId) throw new Error("Secrets aren't available in this session.")
      const { key, replace } = captureSecret.parse(input)
      const taken = (await context.secrets.list(context.projectId)).some((secret) => secret.key === key)
      if (taken && !replace) {
        throw new Error(`${key} is already saved for this project, and nothing was run. Save under another name, or pass --replace if you mean to replace it, as when rotating a credential you made.`)
      }
      return {
        content: [{ type: "text", text: JSON.stringify({ projectId: context.projectId, localPath: context.cwd, chatId: context.chatId }) }],
        transcriptContent: { key, ...(taken ? { replaces: true } : {}) },
      }
    },
  },
]
