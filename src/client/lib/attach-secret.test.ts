import { describe, expect, test } from "bun:test"
import type { ClientCommand } from "../../shared/protocol"
import type { ChatAttachment } from "../../shared/types"
import type { SocketStatus } from "../app/socket"
import { getUserPromptSignature } from "../app/kannaStateHelpers"
import { describeSecretDraft, stageSecret, unstageSecrets, type SecretSocket } from "./attach-secret"

function fakeSocket(status: SocketStatus, result: unknown = { status: "taken", key: "A_KEY" }) {
  const sent: ClientCommand[] = []
  const socket: SecretSocket = {
    command: async <TResult,>(command: ClientCommand) => { sent.push(command); return result as TResult },
    onStatus: (listener) => { listener(status); return () => {} },
  }
  return { socket, sent }
}

const chip = (id: string, extra: Partial<ChatAttachment> = {}): ChatAttachment => ({
  id, kind: "secret", displayName: "A_KEY", absolutePath: "", relativePath: "", contentUrl: "", mimeType: "", size: 0, secret: { key: "A_KEY" }, ...extra,
})

describe("attaching a secret", () => {
  test("the value goes in a command of its own, and never while offline", async () => {
    const online = fakeSocket("connected")
    await stageSecret(online.socket, { label: "a_key", value: " v\n" }, { chatId: "chat-1", projectId: "project-1" })
    expect(online.sent).toEqual([{ type: "secrets.stage", label: "a_key", value: "v", chatId: "chat-1", projectId: "project-1" }])

    for (const status of ["disconnected", "connecting"] as const) {
      const offline = fakeSocket(status)
      await expect(stageSecret(offline.socket, { label: "a_key", value: "v" }, {})).rejects.toThrow("offline")
      expect(offline.sent).toEqual([])
    }
  })

  test("an edit without a value sends none", async () => {
    const { socket, sent } = fakeSocket("connected")
    await stageSecret(socket, { label: "b_key", value: "" }, { stagedId: "s1" })
    expect(sent).toEqual([{ type: "secrets.stage", label: "b_key", stagedId: "s1" }])
  })

  test("only the secrets among the removed attachments are forgotten", () => {
    const { socket, sent } = fakeSocket("connected")
    unstageSecrets(socket, [chip("f", { kind: "file" })])
    unstageSecrets(socket, [chip("f", { kind: "file" }), chip("s1")])
    expect(sent).toEqual([{ type: "secrets.unstage", stagedIds: ["s1"] }])
  })

  test("the form says what the name becomes before it is added", () => {
    const options = { keepsValue: false, usedKeys: ["USED_KEY"] }
    expect(describeSecretDraft({ label: "my_key", value: "v" }, options)).toEqual({ problem: null, hint: "Will be named MY_KEY" })
    expect(describeSecretDraft({ label: "MY_KEY", value: "v" }, options)).toEqual({ problem: null, hint: null })
    expect(describeSecretDraft({ label: "a key", value: "" }, options)).toEqual({ problem: "Enter its value", hint: "The agent will pick a name for it." })
    expect(describeSecretDraft({ label: "a key", value: "" }, { ...options, keepsValue: true }).problem).toBeNull()
    expect(describeSecretDraft({ label: "used_key", value: "v" }, options).problem).toBe("This message already has USED_KEY")
  })

  test("the sent message is matched by the chip's id, whatever name it was saved under", () => {
    const sent = getUserPromptSignature("go", [chip("s1")])
    expect(getUserPromptSignature("go", [chip("s1", { displayName: "A_KEY_2", secret: { key: "A_KEY_2" } })])).toBe(sent)
    expect(getUserPromptSignature("go", [chip("s2")])).not.toBe(sent)
  })
})
