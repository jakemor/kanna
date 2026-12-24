import type { ProcessedTextMessage } from "./types"
import type { ReplyFile } from "../../../shared/reply-files"
import { ReplyFilesContext, TranscriptMarkdown } from "./shared"

interface Props {
  message: ProcessedTextMessage
}

/**
 * An agent's words, as the transcript draws them: full-width markdown, no
 * avatar and no name.
 */
export function AssistantText({ text, files }: { text: string; files?: ReplyFile[] }) {
  return (
    // <VerticalLineContainer className="w-full">
      <div className="text-pretty prose prose-sm dark:prose-invert px-0.5 w-full max-w-full space-y-4">
        <ReplyFilesContext.Provider value={files}>
          <TranscriptMarkdown text={text} />
        </ReplyFilesContext.Provider>
      </div>
    // </VerticalLineContainer>
  )
}

export function TextMessage({ message }: Props) {
  return <AssistantText text={message.text} files={message.files} />
}
