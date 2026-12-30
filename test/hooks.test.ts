import { expect, test } from "bun:test"
import { appendBlock } from "../src/context"
import { user } from "./mock-ctx"

test("context blocks append after the user message, in hook order", () => {
  const event: any = { messages: [user("hello")] }
  // Blocks appended in order stay in order, after the user message.
  appendBlock(event, "note", "p")
  appendBlock(event, "system-reminder", "r")
  const tags = event.messages.map((m: any) => m.content[0].text)
  expect(tags[0]).toBe("hello")
  expect(tags[1]).toContain("<note>")
  expect(tags[2]).toContain("<system-reminder>")
})
