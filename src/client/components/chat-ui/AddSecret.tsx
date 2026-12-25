import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react"
import { KeyRound, Loader2, Paperclip } from "lucide-react"
import type { ChatAttachment } from "../../../shared/types"
import { describeSecretDraft, stageSecret, type SecretSocket } from "../../lib/attach-secret"
import { HOLDS_SHORTCUTS_ATTRIBUTE } from "../../lib/held-shortcuts"
import { cn } from "../../lib/utils"
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogGhostButton, DialogHeader, DialogPrimaryButton, DialogTitle } from "../ui/dialog"
import { MaskedValueInput } from "../ui/masked-value-input"

const ROW_CLASS = "relative flex w-full cursor-pointer items-center gap-2.5 overflow-hidden rounded-lg px-3 py-2 text-left text-sm outline-hidden transition-colors duration-100 hover:bg-muted focus-visible:bg-muted focus-within:bg-muted motion-reduce:transition-none [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground"

/** What the composer's + opens, on a server that can hold a secret. */
export function AttachMenu({ onFiles, onAddSecret, onDone }: {
  onFiles: (files: File[]) => void
  onAddSecret: () => void
  onDone: () => void
}) {
  return (
    <div className="flex flex-col">
      <label className={ROW_CLASS}>
        <Paperclip aria-hidden />
        Attach files
        {/* The input itself under the row, as on the plain + button: iOS
            Safari opens its picker only for a tap on one. The menu stays up
            until the picker answers, since closing it would take the input,
            and the files with it, away. */}
        <input
          type="file"
          multiple
          aria-label="Attach files"
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          ref={(input) => {
            if (!input) return
            input.addEventListener("cancel", onDone)
            return () => input.removeEventListener("cancel", onDone)
          }}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])]
            event.target.value = ""
            if (files.length > 0) onFiles(files)
            onDone()
          }}
        />
      </label>
      <button type="button" className={ROW_CLASS} onClick={onAddSecret}>
        <KeyRound aria-hidden />
        Add secret
      </button>
    </div>
  )
}

/**
 * One secret for the message: a name or a description, and its value. The
 * value lives in this component's state while the form is open and nowhere
 * else in the browser; it is mounted only then, so closing it drops it.
 *
 * What is typed while it is open has to land in it: the composer behind shows
 * its text, and Enter there sends it. So nothing in here may leave the dialog
 * without focus, or without a place in it for its focus trap to return to.
 */
export function AddSecretDialog({ socket, chatId, projectId, editing, usedKeys, onAdded, onClose }: {
  socket: SecretSocket
  chatId?: string | null
  projectId?: string | null
  /** A chip being changed. Its value can't be read back, only kept or typed again. */
  editing: ChatAttachment | null
  /** Names the message's other secrets have. */
  usedKeys: string[]
  onAdded: (attachment: ChatAttachment) => void
  onClose: () => void
}) {
  const formId = useId()
  const [label, setLabel] = useState(editing?.secret?.description ?? editing?.secret?.key ?? "")
  const [value, setValue] = useState("")
  const [tried, setTried] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The project has a secret of this name. Adding again replaces it. */
  const [taken, setTaken] = useState<string | null>(null)
  const labelInput = useRef<HTMLInputElement>(null)
  const valueInput = useRef<HTMLInputElement>(null)
  // To the name, which is what to change if not to replace, and off the
  // button, which now does something else.
  useEffect(() => {
    if (!taken) return
    labelInput.current?.focus()
    labelInput.current?.select()
  }, [taken])
  const { problem, hint } = describeSecretDraft({ label, value }, { keepsValue: editing !== null, usedKeys })

  const submit = async () => {
    if (saving) return
    if (problem) {
      setTried(true)
      return
    }
    setSaving(true)
    setError(null)
    try {
      const result = await stageSecret(socket, { label, value, replace: taken !== null }, { stagedId: editing?.id, chatId, projectId })
      if (result.status === "taken") {
        setTaken(result.key)
        setSaving(false)
        return
      }
      onAdded(result.attachment)
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Couldn't add the secret")
      setSaving(false)
    }
  }

  const alert = error ?? (tried ? problem : null)
  const note = alert ?? (taken ? `${taken} is already saved for this project. Replace it, or use another name.` : hint)

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose() }}>
      <DialogContent size="sm" {...{ [HOLDS_SHORTCUTS_ATTRIBUTE]: "" }}>
        <form
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            // Enter adds, and never replaces: a second press, or a held key,
            // would answer the question before it was read.
            if (!taken) void submit()
          }}
          autoComplete="off"
        >
          <DialogHeader>
            <DialogTitle>{editing ? "Edit secret" : "Add secret"}</DialogTitle>
            <DialogDescription>The agent can use it, but only sees its name.</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">
            {/* No `autoFocus`: the dialog focuses its first field itself, and
                React would do it before the focus trap is listening, which
                then has nowhere to return focus to when something takes it. */}
            <input
              ref={labelInput}
              value={label}
              onChange={(event) => {
                setLabel(event.target.value)
                setTaken(null)
                setError(null)
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || value) return
                event.preventDefault()
                valueInput.current?.focus()
              }}
              readOnly={saving}
              placeholder="Name or description"
              aria-label="Name or description"
              aria-describedby={`${formId}-note`}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              data-1p-ignore=""
              data-lpignore="true"
              data-bwignore=""
              className="h-11 w-full rounded-xl border border-border bg-background px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-foreground/30 focus:ring-2 focus:ring-ring/20"
            />
            <div className="flex">
              <MaskedValueInput
                id={`${formId}-value`}
                label="value"
                value={value}
                disabled={false}
                readOnly={saving}
                placeholder={editing ? "Leave empty to keep the value" : "Value"}
                inputRef={valueInput}
                onChange={(next) => {
                  setValue(next)
                  setError(null)
                }}
                // The form submits on Enter by itself.
                onKeyDown={(_event: KeyboardEvent<HTMLInputElement>) => {}}
              />
            </div>
            {/* Always there, so a hint appearing never moves the buttons. */}
            <p id={`${formId}-note`} role={alert ? "alert" : "status"} className={cn("min-h-8 text-xs text-pretty [overflow-wrap:anywhere]", alert ? "text-destructive" : "text-muted-foreground")}>
              {note}
            </p>
          </DialogBody>
          <DialogFooter>
            <DialogGhostButton type="button" onClick={onClose} disabled={saving}>Cancel</DialogGhostButton>
            <DialogPrimaryButton
              type={taken ? "button" : "submit"}
              // Not the second click of a double-click on Add.
              onClick={taken ? (event) => { if (event.detail < 2) void submit() } : undefined}
              aria-disabled={saving || undefined}
              className={cn("gap-1.5", saving && "pointer-events-none bg-primary/20 text-primary/60")}
            >
              {saving ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
              {taken ? "Replace" : editing ? "Save" : "Add"}
            </DialogPrimaryButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
