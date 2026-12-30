import { expect, test } from "bun:test"
import { planning } from "../src/planning"

const settings = (keys: Record<string, string>) => async () => ({ keys })

// Mock ctx: planning only registers a context hook and a permission hook.
function mockCtx() {
  const sessionHandlers: Record<string, any> = {}
  const permissionHandlers: Record<string, any> = {}
  return {
    sessionHandlers,
    permissionHandlers,
    session: { hook: async (name: string, fn: any) => void (sessionHandlers[name] = fn) },
    permission: { hook: async (name: string, fn: any) => void (permissionHandlers[name] = fn) },
  }
}

let n = 0 // unique session ids: the todo state is shared across tests

const writeAsk = (sessionID: string, action = "edit") => ({
  agent: "a",
  action,
  resources: ["*"],
  effect: "ask",
  sessionID,
})

const todoMessages = (todos: any[]) => [
  {
    role: "assistant",
    content: [{ type: "tool", name: "todowrite", state: { status: "completed", input: { todos } } }],
  },
]

const userMsg = (text: string) => ({ role: "user", content: [{ text }] })

test("planning: safe commands pass while the todo is unconfirmed", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do it"), ...todoMessages([{ content: "task", status: "pending" }])],
  })
  // A safe read-only command passes despite the freeze.
  const read = { agent: "a", action: "read", resources: ["file.ts"], effect: "ask", sessionID }
  await ctx.permissionHandlers.evaluate(read)
  expect(read.effect).toBe("ask")
  // A write is still denied.
  const write = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(write)
  expect(write.effect).toBe("deny")
})

test("planning: --go suffix does not bypass the gate without a confirmed todo", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  // No todo at all, but the user message ends with --go: write is still denied.
  await ctx.sessionHandlers.context({ sessionID, messages: [userMsg("fix the typo --go")] })
  const e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
})

test("planning: swapping confirmed items re-freezes until confirmed again", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  const plan = todoMessages([{ content: "task A", status: "pending" }, { content: "task B", status: "pending" }])
  // 1. create -> frozen.
  await ctx.sessionHandlers.context({ sessionID, messages: [userMsg("do it"), ...plan] })
  let e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  // 2. confirm with --go -> unfrozen.
  await ctx.sessionHandlers.context({ sessionID, messages: [userMsg("do it"), ...plan, userMsg("yes --go")] })
  e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
  // 3. status-only update -> still unfrozen.
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do it"), ...plan, userMsg("yes --go"), ...todoMessages([{ content: "task A", status: "completed" }, { content: "task B", status: "pending" }])],
  })
  e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
  // 4. item text swapped -> re-frozen.
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do it"), ...plan, userMsg("yes --go"), ...todoMessages([{ content: "different task", status: "pending" }])],
  })
  e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
})

test("planning: cancelling a confirmed item re-freezes work", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  const plan = todoMessages([{ content: "task A", status: "pending" }, { content: "task B", status: "pending" }])
  // 1. create -> frozen.
  await ctx.sessionHandlers.context({ sessionID, messages: [userMsg("do it"), ...plan] })
  let e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  // 2. confirm with --go -> unfrozen.
  await ctx.sessionHandlers.context({ sessionID, messages: [userMsg("do it"), ...plan, userMsg("yes --go")] })
  e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
  // 3. cancel one item -> re-frozen.
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do it"), ...plan, userMsg("yes --go"), ...todoMessages([{ content: "task A", status: "pending" }, { content: "task B", status: "cancelled" }])],
  })
  e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
})

test("planning: off means no gate at all", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "off" }) })
  const e = writeAsk(`s${n++}`)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask") // untouched
})

test("planning: write is denied when no todo list exists", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const e = writeAsk(`s${n++}`)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(e.message).toContain("todo")
})

test("planning: write passes once the user confirmed the todo", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [...todoMessages([{ content: "task", status: "pending" }]), userMsg("yes, go ahead --go")],
  })
  const e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask") // not denied
})

test("planning: cleared todo list denies writes again", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({ sessionID, messages: todoMessages([{ content: "task", status: "pending" }]) })
  await ctx.sessionHandlers.context({ sessionID, messages: todoMessages([]) })
  const e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
})

test("planning: reads are allowed without a todo list", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const e = { agent: "a", action: "read", resources: ["file.ts"], effect: "ask", sessionID: `s${n++}` }
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask") // not denied
})

test("planning: fresh todo freezes all tool calls until the user confirms", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do the thing"), ...todoMessages([{ content: "task", status: "pending" }])],
  })
  const e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(e.message).toContain("todo")
})

test("planning: hard gate lets safe reads pass but denies unsafe shell", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do the thing"), ...todoMessages([{ content: "task", status: "pending" }])],
  })
  const read = { agent: "a", action: "read", resources: ["file.ts"], effect: "ask", sessionID }
  await ctx.permissionHandlers.evaluate(read)
  expect(read.effect).toBe("ask") // safe read passes
  const shell = { agent: "a", action: "shell", resources: ["rm x"], effect: "ask", sessionID }
  await ctx.permissionHandlers.evaluate(shell)
  expect(shell.effect).toBe("deny") // unsafe shell still denied
})

test("planning: todowrite itself is not frozen by the hard gate", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do the thing"), ...todoMessages([{ content: "task", status: "pending" }])],
  })
  const e = { agent: "a", action: "todowrite", resources: ["*"], effect: "ask", sessionID }
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask") // not frozen
})

test("planning: a later --go message lifts the hard gate", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do the thing"), ...todoMessages([{ content: "task", status: "pending" }]), userMsg("looks good --go")],
  })
  const e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
})

test("planning: a plain user message does not confirm the plan", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do the thing"), ...todoMessages([{ content: "task", status: "pending" }]), userMsg("looks good")],
  })
  const e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny") // no --go: still frozen
})

test("planning: todo update after confirmation does not re-freeze work", async () => {
  const ctx = mockCtx()
  await planning(ctx as any, { settings: settings({ planning: "on" }) })
  const sessionID = `s${n++}`
  const plan = todoMessages([{ content: "task", status: "pending" }])
  // 1. todo created -> frozen.
  await ctx.sessionHandlers.context({ sessionID, messages: [userMsg("do the thing"), ...plan] })
  let e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  // 2. user confirms with --go -> unfrozen.
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [userMsg("do the thing"), ...plan, userMsg("looks good --go")],
  })
  e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
  // 3. model completes the todo -> the list no longer counts, so the next job
  //    is gated again.
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [
      userMsg("do the thing"),
      ...plan,
      userMsg("looks good --go"),
      ...todoMessages([{ content: "task", status: "completed" }]),
    ],
  })
  e = writeAsk(sessionID)
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(e.message).toContain("todo")
})