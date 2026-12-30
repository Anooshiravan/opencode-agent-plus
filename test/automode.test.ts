import { expect, test } from "bun:test"
import { autoMode } from "../src/automode"

const settings = (keys: Record<string, string>) => async () => ({ keys })

// Mock ctx for auto mode: records judge calls and injected prompts.
function mockCtx(opts: { verdict?: string; fail?: boolean; goal?: any; goalThrows?: boolean } = {}) {
  const sessionHandlers: Record<string, any> = {}
  const permissionHandlers: Record<string, any> = {}
  const toolHandlers: Record<string, any> = {}
  const generated: string[] = []
  const prompts: any[] = []
  const judge = async (prompt: string) => {
    generated.push(prompt)
    if (opts.fail) throw new Error("boom")
    return opts.verdict ?? '{"allow": true}'
  }
  return {
    judge,
    sessionHandlers,
    permissionHandlers,
    toolHandlers,
    generated,
    prompts,
    session: {
      hook: async (name: string, fn: any) => void (sessionHandlers[name] = fn),
      prompt: async (a: any) => void prompts.push(a),
    },
    tool: { hook: async (name: string, fn: any) => void (toolHandlers[name] = fn) },
    permission: { hook: async (name: string, fn: any) => void (permissionHandlers[name] = fn) },
    rpc: (_def: any) => ({
      get: async (_input: any) => {
        if (opts.goalThrows) throw new Error("goal plugin not loaded")
        return opts.goal ?? null
      },
    }),
  }
}

let n = 0 // unique session ids: the judge state is shared across tests

const ask = (sessionID: string, cmd: string, effect = "ask") => ({
  agent: "a",
  action: "shell",
  resources: [cmd],
  effect,
  sessionID,
})

test("automode: opencode.json allow is final, no judge call", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm -rf /", "allow")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
  expect(ctx.generated.length).toBe(0)
})

test("automode: safe command is allowed without a judge call", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "ls")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
  expect(ctx.generated.length).toBe(0)
})

test("automode: unsafe ask is judged and allowed", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
  expect(ctx.generated.length).toBe(1)
})

test("automode: judge block escalates to the user outside clockwork", async () => {
  const ctx = mockCtx({ verdict: '{"allow": false, "reason": "I never asked for that."}' })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
})

test("automode: clockwork judge block denies and injects a correction", async () => {
  const ctx = mockCtx({ verdict: '{"allow": false, "reason": "I never asked for that."}' })
  await autoMode(ctx as any, { settings: settings({ clockwork: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(typeof e.message).toBe("string")
  expect(e.message.length).toBeGreaterThan(0)
})

test("automode: judge error escalates to the user", async () => {
  const ctx = mockCtx({ fail: true })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
})

test("automode: garbage verdict escalates to the user", async () => {
  const ctx = mockCtx({ verdict: "looks fine to me" })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
})

test("automode: clockwork on turns it on without the key", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ clockwork: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(ctx.generated.length).toBe(1)
  expect(e.effect).toBe("allow") // judged AND let through, no prompt
})

test("automode: active goal denies without clockwork", async () => {
  const ctx = mockCtx({ verdict: '{"allow": false, "reason": "destructive"}', goal: { status: "active" } })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(typeof e.message).toBe("string")
  expect(e.message.length).toBeGreaterThan(0)
})

test("automode: chained command is denied outright", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "echo a && echo b")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(e.message).toContain("Shell commands cannot be chained")
  expect(ctx.generated.length).toBe(0)
})

test("automode: pipe is allowed when the whole command is known", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const sessionID = `s${n++}`
  await ctx.toolHandlers["execute.before"]({ tool: "bash", sessionID, input: { command: "ls | wc -l" } })
  const e = { agent: "a", action: "shell", resources: ["ls", "wc -l"], effect: "ask", sessionID }
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
  expect(ctx.generated.length).toBe(0) // not denied
})

test("automode: command substitution is allowed when the whole command is known", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const sessionID = `s${n++}`
  await ctx.toolHandlers["execute.before"]({ tool: "bash", sessionID, input: { command: "echo $(whoami)" } })
  const e = { agent: "a", action: "shell", resources: ["echo $(whoami)"], effect: "ask", sessionID }
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
})

test("automode: plain parenthesis is allowed when the whole command is known", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const sessionID = `s${n++}`
  await ctx.toolHandlers["execute.before"]({ tool: "bash", sessionID, input: { command: "(echo a)" } })
  const e = { agent: "a", action: "shell", resources: ["echo a"], effect: "ask", sessionID }
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
})

test("automode: pipe is allowed when only the split parts are known", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = { agent: "a", action: "shell", resources: ["ls | wc -l"], effect: "ask", sessionID: `s${n++}` }
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
})

test("automode: && is denied when the whole command is known", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const sessionID = `s${n++}`
  await ctx.toolHandlers["execute.before"]({ tool: "bash", sessionID, input: { command: "echo a && echo b" } })
  const e = { agent: "a", action: "shell", resources: ["echo a", "echo b"], effect: "allow", sessionID }
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(e.message).toContain("Shell commands cannot be chained")
})

test("automode: chained command split into parts is denied outright", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = { agent: "a", action: "shell", resources: ["echo a", "echo b"], effect: "allow", sessionID: `s${n++}` }
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(e.message).toContain("Shell commands cannot be chained")
  expect(ctx.generated.length).toBe(0)
})

test("automode: safe git is allowed without a judge call", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "git status")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
  expect(ctx.generated.length).toBe(0)
})

test("automode: unsafe git asks the user, no judge call", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "git push origin main")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
  expect(ctx.generated.length).toBe(0)
})

test("automode: git reset --hard asks the user, no judge call", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "git reset --hard HEAD~1")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
  expect(ctx.generated.length).toBe(0)
})

test("automode: git log is allowed without a judge call", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "git log")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
  expect(ctx.generated.length).toBe(0)
})

test("automode: git log --output asks the user, no judge call", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "git log --output=out.txt")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
  expect(ctx.generated.length).toBe(0)
})

test("automode: safe git is allowed without a judge call", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "git check-ignore x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
  expect(ctx.generated.length).toBe(0)
})

test("automode: paused goal asks like no goal", async () => {
  const ctx = mockCtx({ verdict: '{"allow": false, "reason": "destructive"}', goal: { status: "paused" } })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
})

test("automode: goal plugin missing asks", async () => {
  const ctx = mockCtx({ verdict: '{"allow": false, "reason": "destructive"}', goalThrows: true })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("ask")
})

test("automode: unanalyzable shell command is denied without a judge call", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const e = { ...ask(`s${n++}`, "echo 'unterminated"), metadata: { reason: "unterminated-quote" } }
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(ctx.generated.length).toBe(0)
})

test("automode: closing angle bracket is not a question mark", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [{ role: "user", content: [{ text: "can you look closer>" }] }],
  })
  const e = ask(sessionID, "ls")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
  expect(ctx.generated.length).toBe(0)
})

test("automode: question mark freezes unsafe tool calls", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [{ role: "user", content: [{ text: "can you look closer?" }] }],
  })
  const e = ask(sessionID, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(ctx.generated.length).toBe(0)
})

test("automode: question mark lets safe tool calls pass", async () => {
  const ctx = mockCtx()
  await autoMode(ctx as any, { settings: settings({ automode: "on" }), judge: ctx.judge })
  const sessionID = `s${n++}`
  await ctx.sessionHandlers.context({
    sessionID,
    messages: [{ role: "user", content: [{ text: "can you look closer?" }] }],
  })
  const e = ask(sessionID, "ls")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("allow")
  expect(ctx.generated.length).toBe(0)
})

test("automode: callosum denies every ask outright, no judge call", async () => {
  const ctx = mockCtx({ verdict: '{"allow": true}' })
  await autoMode(ctx as any, { settings: settings({ callosum: "on", automode: "on" }), judge: ctx.judge })
  const e = ask(`s${n++}`, "rm x")
  await ctx.permissionHandlers.evaluate(e)
  expect(e.effect).toBe("deny")
  expect(ctx.generated.length).toBe(0)
})
