import { useState, type KeyboardEvent, type Ref } from "react"
import { Eye, EyeOff, X } from "lucide-react"
import { cn } from "../../lib/utils"

const BUTTON_CLASS = "mr-1 flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground/60 transition-[color,scale] duration-100 ease-out hover:text-foreground active:scale-[0.94] focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"

/** A value field: masked, with a show toggle, and nothing a password manager would offer to fill or keep. */
export function MaskedValueInput({
  id,
  label,
  value,
  disabled,
  readOnly = false,
  placeholder,
  inputRef,
  onChange,
  onKeyDown,
}: {
  id: string
  label: string
  value: string
  disabled: boolean
  /** Holds the value as it is without giving up focus, as `disabled` would. */
  readOnly?: boolean
  placeholder: string
  inputRef?: Ref<HTMLInputElement>
  onChange: (value: string) => void
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
}) {
  const [revealed, setRevealed] = useState(false)
  // A PEM key or a JSON credential. An input drops line breaks, which would
  // break one silently, and a textarea can't be masked and is kept by some
  // browsers' session restore. So a pasted one is held whole and counted.
  const lines = value.includes("\n") ? value.trim().split("\n").length : 1
  return (
    <div className="flex min-h-11 min-w-0 flex-1 items-center rounded-xl border border-border bg-background focus-within:border-foreground/30 focus-within:ring-2 focus-within:ring-ring/20">
      <input
        ref={inputRef}
        id={id}
        type={revealed || lines > 1 ? "text" : "password"}
        value={lines > 1 ? `${lines} lines pasted` : value}
        readOnly={readOnly || lines > 1}
        onChange={(event) => onChange(event.target.value)}
        onPaste={(event) => {
          if (readOnly) return
          const text = event.clipboardData.getData("text/plain").trim()
          if (!text.includes("\n")) return
          event.preventDefault()
          onChange(text.replace(/\r\n?/g, "\n"))
        }}
        onKeyDown={onKeyDown}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={label}
        autoComplete="new-password"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        data-1p-ignore=""
        data-lpignore="true"
        data-bwignore=""
        className={cn(
          "h-11 min-w-0 flex-1 bg-transparent px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground/60",
          !revealed && lines === 1 && value && "font-mono tracking-wider",
        )}
      />
      {lines > 1 ? (
        <button type="button" onClick={() => onChange("")} disabled={readOnly} aria-label={`Clear ${label}`} className={BUTTON_CLASS}>
          <X className="size-4" aria-hidden />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setRevealed((current) => !current)}
          // A toggle keeps one name; aria-pressed says whether it is on.
          aria-label={`Show ${label}`}
          aria-pressed={revealed}
          aria-controls={id}
          // Faint at rest, as on the request form's rows.
          className={BUTTON_CLASS}
        >
          {revealed ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
        </button>
      )}
    </div>
  )
}
