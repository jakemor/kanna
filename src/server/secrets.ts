import { randomInt, randomUUID } from "node:crypto"
import { existsSync, realpathSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { ChatAttachment } from "../shared/types"
import {
  ATTACHED_SECRETS_MAX,
  SECRET_VALUE_MAX_LENGTH,
  isSecretKey,
  parseSecretLabel,
  type RequestSecretsToolResult,
  type SecretBackendKind,
  type SecretsListResult,
  type SecretFieldRequest,
  type SecretSummary,
  type StageSecretResult,
} from "../shared/secrets"
import { createSecretStore, detectSecretBackend, type SecretStore } from "./secret-store"

/**
 * Secrets by project: the names and when each was saved, in
 * `<dataDir>/secrets.json`, with the values in a `SecretStore`.
 *
 * The index is what `kanna secret` reads to find the project a shell is in
 * and the backend the server stored to, so both agree without the server
 * running. It never holds a value.
 */
export const SECRETS_INDEX_FILE = "secrets.json"

interface SecretRecord {
  savedAt: number
  chatId?: string
  /** What the user wrote when they attached it without naming it. */
  description?: string
  /** Names it had before `rename`, so a command using one can be told the new one. */
  formerKeys?: string[]
}

/** A secret held for a message that has not been sent, or was sent and is waiting its turn. */
interface StagedRecord {
  stagedAt: number
  key?: string
  description?: string
  replace?: boolean
  /**
   * Its message's turn started and the value moved to this project's secrets.
   * Kept a while so the same message sent again (its first ack was lost, or
   * the turn failed to start) finds the secret instead of an expired chip.
   */
  saved?: { projectId: string; key: string }
}

interface SecretsIndex {
  version: 1
  backend: SecretBackendKind
  projects: Record<string, {
    localPath: string
    secrets: Record<string, SecretRecord>
  }>
  /** By attachment id. Absent until the first one. */
  staged?: Record<string, StagedRecord>
}

/** Where held values are in the store: apart from every project's, so no `exec`, `list` or Settings row sees one. */
const STAGED_NAMESPACE = "staged"
/** A draft left this long loses its secrets. Long enough for a weekend, short enough not to keep a forgotten key. */
export const STAGED_SECRET_TTL_MS = 7 * 24 * 60 * 60 * 1000

const STAGED_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

function stagedStoreKey(id: string) {
  return `S_${id.replaceAll("-", "").toUpperCase()}`
}

/** The chip, rebuilt from the index each time: nothing a client put on it is kept. */
/** Under four characters it is more likely chance (`1` in KEY_1) than a value pasted in the wrong field. */
function labelHolds(label: string, value: string) {
  return value.length >= 4 && label.includes(value)
}

function secretAttachment(id: string, secret: NonNullable<ChatAttachment["secret"]>): ChatAttachment {
  return {
    id,
    kind: "secret",
    displayName: secret.description ?? secret.key ?? "Secret",
    absolutePath: "",
    relativePath: "",
    contentUrl: "",
    mimeType: "",
    size: 0,
    secret,
  }
}

export interface SecretsProject {
  id: string
  localPath: string
}

export class SecretsService {
  private writes: Promise<unknown> = Promise.resolve()
  private storeInstance: SecretStore | null

  constructor(private readonly options: {
    dataDir: string
    /** Tests pass a fake. Otherwise the index's backend, or this machine's. */
    store?: SecretStore
    now?: () => number
  }) {
    this.storeInstance = options.store ?? null
  }

  private get indexPath() {
    return path.join(this.options.dataDir, SECRETS_INDEX_FILE)
  }

  async readIndex(): Promise<SecretsIndex> {
    try {
      const parsed = JSON.parse(await readFile(this.indexPath, "utf8")) as SecretsIndex
      if (parsed?.version === 1 && parsed.projects && typeof parsed.projects === "object") return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    const store = this.options.store
    return { version: 1, backend: store && store.kind !== "memory" ? store.kind : detectSecretBackend(), projects: {} }
  }

  private async store() {
    this.storeInstance ??= createSecretStore((await this.readIndex()).backend, this.options.dataDir)
    return this.storeInstance
  }

  private updateIndex(change: (index: SecretsIndex) => void) {
    const next = this.writes.then(async () => {
      const index = await this.readIndex()
      change(index)
      await mkdir(this.options.dataDir, { recursive: true })
      const temp = `${this.indexPath}.${process.pid}.tmp`
      await writeFile(temp, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 })
      await rename(temp, this.indexPath)
    })
    this.writes = next.catch(() => {})
    return next
  }

  async backend() {
    return (await this.readIndex()).backend
  }

  /** Every project with a secret, keyed by id, names sorted. */
  async listAll(): Promise<Array<{ projectId: string; localPath: string; secrets: SecretSummary[] }>> {
    const index = await this.readIndex()
    return Object.entries(index.projects).map(([projectId, project]) => ({
      projectId,
      localPath: project.localPath,
      secrets: summaries(project.secrets),
    }))
  }

  async list(projectId: string): Promise<SecretSummary[]> {
    const project = (await this.readIndex()).projects[projectId]
    return project ? summaries(project.secrets) : []
  }

  /** Validated before anything is stored; an error message never quotes a value. */
  async set(project: SecretsProject, key: string, value: string, meta: { chatId?: string; description?: string } = {}) {
    await this.setMany(project, [[key, value]], meta)
  }

  private async setMany(project: SecretsProject, entries: Array<[string, string]>, meta: { chatId?: string; description?: string }) {
    for (const [key, value] of entries) {
      if (!isSecretKey(key)) throw new Error(`Invalid secret name ${JSON.stringify(key.slice(0, 64))}`)
      if (value.length === 0) throw new Error(`${key} is empty`)
      if (value.length > SECRET_VALUE_MAX_LENGTH) throw new Error(`Secret value is too long (${key})`)
    }
    const store = await this.store()
    for (const [key, value] of entries) await store.set(project.id, key, value)
    const savedAt = this.options.now?.() ?? Date.now()
    await this.updateIndex((index) => {
      const record = index.projects[project.id] ??= { localPath: project.localPath, secrets: {} }
      record.localPath = project.localPath
      for (const [key] of entries) {
        record.secrets[key] = {
          savedAt,
          ...(meta.chatId ? { chatId: meta.chatId } : {}),
          ...(meta.description ? { description: meta.description } : {}),
        }
      }
    })
  }

  /**
   * Gives a secret another name in its project. For one the user attached
   * with a description, which is saved under a temporary name the agent
   * replaces, so only those can be renamed: other chats and scripts already
   * use the rest by name.
   */
  async rename(project: SecretsProject, from: string, to: string) {
    if (!isSecretKey(to)) throw new Error(`Invalid secret name ${JSON.stringify(to.slice(0, 64))}`)
    const secrets = (await this.readIndex()).projects[project.id]?.secrets ?? {}
    const record = secrets[from]
    if (!record) throw new Error(`No secret named ${from.slice(0, 64)} in this project`)
    if (from === to) return
    if (!record.description) throw new Error(`${from} was named by whoever saved it, and other chats may use that name. Only a secret the user attached with a description can be renamed.`)
    if (secrets[to]) throw new Error(`${to} is already saved for this project, and rename replaces nothing. Pick another name.`)
    const store = await this.store()
    const value = await store.get(project.id, from)
    if (value === null) throw new Error(`No secret named ${from} in this project`)
    // Copied, indexed, then removed: a stop between any two leaves it usable.
    await store.set(project.id, to, value)
    await this.updateIndex((index) => {
      const saved = index.projects[project.id]!.secrets
      delete saved[from]
      saved[to] = { ...record, formerKeys: [...(record.formerKeys ?? []), from] }
    })
    await store.delete(project.id, from)
  }

  /** The name a secret was renamed to, for a command that still uses the old one. */
  async renamedTo(projectId: string, key: string): Promise<string | null> {
    const secrets = (await this.readIndex()).projects[projectId]?.secrets ?? {}
    return Object.entries(secrets).find(([, record]) => record.formerKeys?.includes(key))?.[0] ?? null
  }

  /**
   * Holds a value for a message still being written, and answers with the
   * attachment that stands for it. Nothing in the project changes until the
   * message's turn starts (`commitStaged`): a chip added over a saved
   * `STRIPE_KEY` and then removed must leave the saved one as it was.
   *
   * It needs no chat, so a new chat with no id yet works the same.
   */
  async stage(args: { label: string; value?: string; stagedId?: string; replace?: boolean; projectId?: string }): Promise<StageSecretResult> {
    if (typeof args.label !== "string" || (args.value !== undefined && typeof args.value !== "string")) throw new Error("A secret takes a name and a value, both text")
    const label = parseSecretLabel(args.label)
    if (label.kind === "invalid") throw new Error(label.problem)
    const value = args.value?.trim() ?? ""
    if (value.length > SECRET_VALUE_MAX_LENGTH) throw new Error("The value is too long")
    // The label goes in the transcript and to the model.
    if (labelHolds(args.label, value)) throw new Error("The value is in the name. Put it only in Value")
    if (args.stagedId !== undefined && !STAGED_ID.test(args.stagedId)) throw new Error("Unknown attached secret")
    const id = args.stagedId ?? randomUUID()
    const held = (await this.readIndex()).staged?.[id]
    if (!value) {
      if (!args.stagedId) throw new Error("Enter its value")
      if (!held || held.saved) throw new Error("This secret is no longer held. Enter its value again")
      const current = await (await this.store()).get(STAGED_NAMESPACE, stagedStoreKey(id))
      if (current && labelHolds(args.label, current)) throw new Error("The value is in the name. Put it only in Value")
    }
    if (label.kind === "name" && !args.replace && args.projectId && await this.has(args.projectId, label.key)) {
      return { status: "taken", key: label.key }
    }
    if (value) await (await this.store()).set(STAGED_NAMESPACE, stagedStoreKey(id), value)
    const secret = label.kind === "name"
      ? { key: label.key, ...(args.replace ? { replace: true } : {}) }
      : { description: label.description }
    const stagedAt = this.now()
    await this.updateIndex((index) => {
      index.staged = { ...index.staged, [id]: { stagedAt, ...secret } }
    })
    return { status: "staged", attachment: secretAttachment(id, secret) }
  }

  /** Forgets held values: a removed chip, a dropped draft or queued message. Saved ones stay saved. */
  async unstage(ids: string[]) {
    const staged = (await this.readIndex()).staged ?? {}
    const held = ids.filter((id) => typeof id === "string" && Object.hasOwn(staged, id) && !staged[id]!.saved)
    if (held.length > 0) await this.dropStaged(held)
  }

  private async dropStaged(ids: string[]) {
    const store = await this.store()
    for (const id of ids) await store.delete(STAGED_NAMESPACE, stagedStoreKey(id))
    await this.updateIndex((index) => {
      for (const id of ids) delete index.staged?.[id]
      if (index.staged && Object.keys(index.staged).length === 0) delete index.staged
    })
  }

  /**
   * Checks a message's secrets as it is sent, while there is someone to tell,
   * and returns its attachments with each secret rebuilt from the index.
   */
  async checkStaged(projectId: string, attachments: ChatAttachment[]): Promise<ChatAttachment[]> {
    const secrets = attachments.filter((attachment) => attachment.kind === "secret")
    if (secrets.length === 0) return attachments
    if (secrets.length > ATTACHED_SECRETS_MAX) throw new Error(`A message can carry ${ATTACHED_SECRETS_MAX} secrets at most`)
    const staged = (await this.readIndex()).staged ?? {}
    const names = new Set<string>()
    const checked: ChatAttachment[] = []
    for (const attachment of attachments) {
      if (attachment.kind !== "secret") {
        checked.push(attachment)
        continue
      }
      const record = Object.hasOwn(staged, attachment.id) ? staged[attachment.id]! : null
      if (!record || (record.saved && record.saved.projectId !== projectId)) {
        throw new Error("An attached secret is no longer held on this machine. Remove it and add it again")
      }
      const { key, description, replace, saved } = record
      if (key && !saved) {
        if (names.has(key)) throw new Error(`Two attached secrets are named ${key}. Remove or rename one`)
        names.add(key)
        if (!replace && await this.has(projectId, key)) {
          throw new Error(`${key} is already saved for this project. Edit the attached secret to replace it or to use another name`)
        }
      }
      checked.push(secretAttachment(attachment.id, { ...(key ? { key } : {}), ...(description ? { description } : {}), ...(replace ? { replace } : {}) }))
    }
    return checked
  }

  /**
   * Saves a message's secrets to the project as its turn starts, and returns
   * the attachments with the names they are saved under.
   *
   * It never throws: the message may have come off the queue already, and
   * losing it over a secret would be worse than an agent told that one is
   * `lost`. Nor does it replace anything the user did not agree to: a name
   * taken since the message was sent gets a number after it.
   */
  async commitStaged(project: SecretsProject, attachments: ChatAttachment[], chatId: string): Promise<ChatAttachment[]> {
    const result: ChatAttachment[] = []
    for (const attachment of attachments) {
      if (attachment.kind !== "secret") {
        result.push(attachment)
        continue
      }
      const { key: wanted, description } = attachment.secret ?? {}
      const label = { ...(wanted ? { key: wanted } : {}), ...(description ? { description } : {}) }
      const key = await this.commitOne(project, attachment.id, chatId).catch(() => null)
      result.push(secretAttachment(attachment.id, key ? { ...label, key } : { ...label, lost: true }))
    }
    return result
  }

  private async commitOne(project: SecretsProject, id: string, chatId: string): Promise<string | null> {
    const index = await this.readIndex()
    const record = index.staged && Object.hasOwn(index.staged, id) ? index.staged[id]! : null
    if (!record) return null
    const taken = index.projects[project.id]?.secrets ?? {}
    if (record.saved) {
      if (record.saved.projectId !== project.id) return null
      const { key } = record.saved
      return key in taken ? key : await this.renamedTo(project.id, key)
    }
    const store = await this.store()
    const value = await store.get(STAGED_NAMESPACE, stagedStoreKey(id))
    if (value === null) return null
    let key = record.key ?? temporaryKey()
    if (record.key) {
      for (let count = 2; key in taken && !record.replace; count += 1) key = `${record.key}_${count}`
    } else {
      while (key in taken) key = temporaryKey()
    }
    await this.set(project, key, value, { chatId, ...(record.description ? { description: record.description } : {}) })
    await this.updateIndex((next) => {
      if (next.staged?.[id]) next.staged[id] = { ...record, saved: { projectId: project.id, key } }
    })
    await store.delete(STAGED_NAMESPACE, stagedStoreKey(id))
    return key
  }

  /** Forgets what abandoned drafts left. `inUse` are the ids queued messages still wait to use. */
  async sweepStaged(inUse: ReadonlySet<string>) {
    const cutoff = this.now() - STAGED_SECRET_TTL_MS
    const stale = Object.entries((await this.readIndex()).staged ?? {})
      .filter(([id, record]) => record.stagedAt < cutoff && !inUse.has(id))
      .map(([id]) => id)
    if (stale.length > 0) await this.dropStaged(stale)
    return stale.length
  }

  private async has(projectId: string, key: string) {
    return Object.hasOwn((await this.readIndex()).projects[projectId]?.secrets ?? {}, key)
  }

  private now() {
    return this.options.now?.() ?? Date.now()
  }

  async delete(projectId: string, key: string) {
    if (!isSecretKey(key)) throw new Error("Invalid secret name")
    await (await this.store()).delete(projectId, key)
    await this.updateIndex((index) => {
      const record = index.projects[projectId]
      if (!record) return
      delete record.secrets[key]
      if (Object.keys(record.secrets).length === 0) delete index.projects[projectId]
    })
  }

  /**
   * The user's answer to a `request_secrets` form. Every required field must
   * have a value and nothing outside the form is accepted; all of it is
   * checked before the first value is stored, so a refusal stores nothing.
   */
  async submitRequest(args: {
    project: SecretsProject
    chatId: string
    fields: SecretFieldRequest[]
    values?: Record<string, unknown>
    cancel?: boolean
  }): Promise<RequestSecretsToolResult> {
    const keys = args.fields.map((field) => field.key)
    if (args.cancel) return { saved: [], skipped: keys, cancelled: true }
    const values = args.values ?? {}
    if (typeof values !== "object" || Array.isArray(values)) throw new Error("Secret values must be an object")
    for (const key of Object.keys(values)) {
      if (!keys.includes(key)) throw new Error(`Unknown secret ${key.slice(0, 64)}`)
    }
    const entries: Array<[string, string]> = []
    const skipped: string[] = []
    for (const field of args.fields) {
      const raw = values[field.key]
      if (raw !== undefined && typeof raw !== "string") throw new Error(`${field.key} must be text`)
      // Pasting brings a trailing newline more often than a secret needs one.
      const value = (raw ?? "").trim()
      if (value) {
        entries.push([field.key, value])
      } else if (field.optional) {
        skipped.push(field.key)
      } else {
        throw new Error(`${field.key} is required`)
      }
    }
    if (entries.length > 0) await this.setMany(args.project, entries, { chatId: args.chatId })
    return { saved: entries.map(([key]) => key), skipped }
  }

  /**
   * The values, for `kanna secret exec` alone. Every name must be saved for
   * this project; there is no reaching into another one.
   */
  async read(projectId: string, keys: string[]): Promise<Record<string, string>> {
    const store = await this.store()
    const values: Record<string, string> = {}
    for (const key of keys) {
      if (!isSecretKey(key)) throw new Error(`Invalid secret name ${JSON.stringify(key.slice(0, 64))}`)
      const value = await store.get(projectId, key)
      if (value === null) throw new Error(`No secret named ${key} in this project`)
      values[key] = value
    }
    return values
  }
}

/**
 * `secrets.list` for Settings: the index with titles from the store. A
 * project removed from Kanna keeps its secrets and is listed by its folder,
 * so they can still be deleted.
 */
export async function buildSecretsList(
  service: SecretsService,
  lookup: {
    getProject: (projectId: string) => { title: string; sidebarTitle?: string; localPath: string } | null
    getChat: (chatId: string) => { title: string } | null
  },
): Promise<SecretsListResult> {
  const projects = (await service.listAll()).map(({ projectId, localPath, secrets }) => {
    const project = lookup.getProject(projectId)
    return {
      projectId,
      title: project?.sidebarTitle || project?.title || path.basename(localPath) || localPath,
      localPath: project?.localPath ?? localPath,
      secrets: secrets.map((secret) => {
        const chatTitle = secret.chatId ? lookup.getChat(secret.chatId)?.title : undefined
        return chatTitle ? { ...secret, chatTitle } : secret
      }),
    }
  })
  projects.sort((left, right) => left.title.localeCompare(right.title) || left.projectId.localeCompare(right.projectId))
  return { backend: await service.backend(), projects }
}

/** A name no one would choose, which `TEMPORARY_SECRET_KEY` tells apart. No 0/O or 1/I: agents retype it. */
function temporaryKey() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  let suffix = ""
  for (let index = 0; index < 6; index += 1) suffix += alphabet[randomInt(alphabet.length)]
  return `ATTACHED_SECRET_${suffix}`
}

function summaries(secrets: Record<string, SecretRecord>): SecretSummary[] {
  return Object.entries(secrets)
    .map(([key, meta]) => ({
      key,
      savedAt: meta.savedAt,
      ...(meta.chatId ? { chatId: meta.chatId } : {}),
      ...(meta.description ? { description: meta.description } : {}),
    }))
    .sort((left, right) => left.key.localeCompare(right.key))
}

function realpathOrSelf(target: string) {
  try {
    return realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

/**
 * The project a shell is working in: the deepest project folder that is the
 * directory or holds it. Agents run in their project's folder, so this is
 * theirs, and only that project's secrets can be read from there.
 */
export function resolveSecretsProject(
  projects: Array<{ projectId: string; localPath: string }>,
  cwd: string,
): { projectId: string; localPath: string } | null {
  const here = realpathOrSelf(cwd)
  let best: { projectId: string; localPath: string; depth: number } | null = null
  for (const project of projects) {
    const root = realpathOrSelf(project.localPath)
    if (here !== root && !here.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)) continue
    if (!best || root.length > best.depth) best = { ...project, depth: root.length }
  }
  return best ? { projectId: best.projectId, localPath: best.localPath } : null
}

function shellQuote(value: string) {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * How an agent runs this Kanna's `kanna`: the Bun running the server and the
 * package's own `bin/kanna`. Whatever `kanna` is on PATH may be another
 * install, older and without `secret`, or a checkout pointed at another data
 * dir. The agent's shell inherits the server's environment, so the CLI reads
 * the same data dir. Falls back to `kanna` where the bin isn't found.
 */
export function kannaCliCommand(): string {
  const bin = fileURLToPath(new URL("../../bin/kanna", import.meta.url))
  if (!existsSync(bin)) return "kanna"
  return `${shellQuote(process.execPath)} ${shellQuote(bin)}`
}
