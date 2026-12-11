import { LaptopMinimal } from "lucide-react"
import type { SidebarChatRow } from "../../../shared/types"
import { cn } from "../../lib/utils"
import { useConnectionStore } from "../../stores/connectionStore"
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip"

/** The icon for a machine of the account, here and in the machine switcher, so the two read as the same thing. */
export const MachineIcon = LaptopMinimal

/**
 * The other machine at a chat's far end, if it has one: the one a delegated
 * chat runs on, or the one a link chat stands for.
 */
export function chatMachine(row: Pick<SidebarChatRow, "remoteMachine" | "peerMachine">) {
  if (row.remoteMachine) return { subdomain: row.remoteMachine, says: "Running on" }
  if (row.peerMachine) return { subdomain: row.peerMachine, says: "From" }
  return null
}

/**
 * The machine icon in a chat's icon slot, for a chat whose other side is
 * another machine. A chat icon there would make a reply from another
 * machine look like one from this machine, so the icon is the cue, and
 * hovering it names the machine.
 *
 * The name comes from the Fleet list the machine switcher loads. Off Kanna
 * Cloud, or before that list arrives, the subdomain stands in for it.
 */
export function MachineMark({ row, className }: {
  row: Pick<SidebarChatRow, "remoteMachine" | "peerMachine">
  className?: string
}) {
  const machine = chatMachine(row)
  const name = useConnectionStore((state) => (
    machine ? state.machines.find((candidate) => candidate.subdomain === machine.subdomain)?.name : undefined
  ))
  if (!machine) return null
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex shrink-0 items-center" aria-label={`${machine.says} ${name ?? machine.subdomain}`}>
          <MachineIcon aria-hidden className={cn("size-4 shrink-0", className)} />
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">
        <span>{machine.says} {name ?? machine.subdomain}</span>
        {name && name !== machine.subdomain ? (
          <span className="block font-mono text-muted-foreground">{machine.subdomain}</span>
        ) : null}
      </TooltipContent>
    </Tooltip>
  )
}
