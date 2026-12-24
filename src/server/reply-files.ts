/**
 * The safety net under `KANNA_FILE_INSTRUCTIONS`: an agent that shows a file
 * by its local path in Markdown, instead of calling `send_attachments`, still
 * gets it shown. The file is copied into the chat's media as the reply is
 * stored, so it goes out by the media route with every other attachment, and a
 * later edit or delete does not change an old reply. Nothing serves the path
 * itself.
 *
 * This runs without the agent having asked for a file to be sent, so it takes
 * less than the tool does. A reply can quote a path from anywhere (a README, an
 * issue, a symlink in a cloned repo), and a copy travels: a shared chat
 * carries it. Only images, video and documents, only from where agents put
 * their output, and never what looks like a secret. What is refused shows as
 * its name and path.
 */

import { realpath, stat } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { fileTypeFromBuffer } from "file-type"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { visit } from "unist-util-visit"
import { localPathFromHref, replyFileType, type ReplyFile } from "../shared/reply-files"
import { attachmentKind, storeLocalAttachment } from "./kanna-display-tools"

const MAX_FILES = 24
/** For one reply together. The copy is made while the chat's writes wait on it. */
const MAX_TOTAL_BYTES = 200 * 1024 * 1024

/** Hidden folders agents write output to. Any other (.git, .ssh, .aws) is not looked in. */
const OUTPUT_DIRS = new Set([".kanna", ".context", ".playwright-mcp", ".tmp", ".screenshots"])
const SECRET_NAME = /secret|credential|passw(?:or)?d|(?:private|access|api|root|ssh)[-_ ]?keys?|recovery[-_ ]?codes?|keystore/i

const processor = unified().use(remarkParse).use(remarkGfm)

/** The local paths `text` shows or links to, in order, each once. Code is not a link. */
export function localPathsInMarkdown(text: string): string[] {
  // Most replies link to nothing, and this runs on every one.
  if (!text.includes("](") && !text.includes("]:")) return []
  const paths = new Set<string>()
  visit(processor.parse(text), (node) => {
    if (node.type !== "image" && node.type !== "link" && node.type !== "definition") return
    const local = localPathFromHref(node.url)
    if (local) paths.add(local)
  })
  return [...paths]
}

export interface ReplyFileContext {
  chatId: string
  dataDir: string
  /** The folder the agent runs in, which a relative path is from. */
  projectRoot: string
}

export async function copyReplyFiles(text: string, context: ReplyFileContext): Promise<ReplyFile[]> {
  const files: ReplyFile[] = []
  let bytesLeft = MAX_TOTAL_BYTES
  for (const written of localPathsInMarkdown(text)) {
    if (files.length >= MAX_FILES) break
    if (!replyFileType(written)) continue
    try {
      const source = await allowedSource(written, context)
      const size = source ? (await stat(source)).size : 0
      if (!source || size > bytesLeft) continue
      const { attachment } = await storeLocalAttachment(source, context)
      bytesLeft -= size
      files.push({ ...attachment, path: written })
    } catch {
      // Gone, unreadable, or not a file: the reply is stored without it.
    }
  }
  return files
}

/** The real file `written` names, or null when it is not one to hand over. */
async function allowedSource(written: string, { projectRoot, dataDir }: ReplyFileContext): Promise<string | null> {
  const real = await realpath(path.resolve(projectRoot, written))
  // Judged as what it is, not as what the link to it is called.
  const type = replyFileType(real)
  if (!type || SECRET_NAME.test(path.basename(real))) return null
  // Before anything reads it: a pipe would hold the read, and the chat, for good.
  if (!(await stat(real)).isFile()) return null
  // The extension is only a claim: the bytes say whether it is a picture.
  if (type === "media" && attachmentKind((await fileTypeFromBuffer(await Bun.file(real).slice(0, 8192).bytes()))?.mime ?? "") === "file") return null
  // Kanna's own folder, which a chat run in the home folder would reach.
  for (const own of [dataDir, path.join(homedir(), ".kanna"), path.join(homedir(), ".kanna-dev")]) {
    if (await inside(own, real) !== null) return null
  }
  const roots = [projectRoot]
  // Screenshots go to the temp folder, and Codex's image tool saves to its own.
  if (type === "media") roots.push(tmpdir(), "/tmp", path.join(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "generated_images"))
  for (const root of roots) {
    const segments = await inside(root, real)
    if (segments?.every((segment, index) => !segment.startsWith(".") || (index < segments.length - 1 && OUTPUT_DIRS.has(segment)))) return real
  }
  return null
}

/** The path from `root` to the real path `real`, in segments, or null when it is not under it. */
async function inside(root: string, real: string): Promise<string[] | null> {
  const from = path.relative(await realpath(root).catch(() => path.resolve(root)), real)
  return from && !path.isAbsolute(from) && from.split(path.sep)[0] !== ".." ? from.split(path.sep) : null
}
