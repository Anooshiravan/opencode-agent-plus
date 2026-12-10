import { expect, test } from "bun:test"
import { autoMode } from "../src/automode"

const settings = (keys: Record<string, string>) => async () => ({ keys })

// Mock ctx for auto mode: records judge calls and injected prompts.
function mockCtx(opts: { verdict?: string; fail?: boolean; goal?: any; goalThrows?: boolean } = {}) {
  const sessionHandlers: Record<string, any> = {}
  const permissionHandlers: Record<string, any> = {}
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
    generated,
    prompts,
    session: {
      hook: async (name: string, fn: any) => void (sessionHandlers[name] = fn),
      prompt: async (a: any) => void prompts.push(a),
    },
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
