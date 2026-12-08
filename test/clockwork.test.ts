import { expect, test } from "bun:test"
import { clockwork } from "../src/clockwork"

const settings = (keys: Record<string, string>) => async () => ({ keys })

// Mock ctx for clockwork: feeds events, records judge calls and sent messages.
function mockCtx(verdicts: string[]) {
  const events: any[] = []
  let wake: (() => void) | null = null
  const generated: string[] = []
  const prompts: any[] = []
  let verdictIndex = 0
  const ctx = {
    events,
    generated,
    prompts,
    sessionHandlers: {} as Record<string, any>,
    emit: (e: any) => {
      events.push(e)
      wake?.()
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]() {
          return {
            async next() {
              while (!events.length) await new Promise<void>((r) => (wake = r))
              return { value: events.shift(), done: false }
            },
          }
        },
      }),
    },
    session: {
      hook: async (name: string, fn: any) => void (ctx.sessionHandlers[name] = fn),
      get: async () => ({ agent: "a" }),
      generate: async (a: any) => {
        generated.push(a.prompt)
        return { text: verdicts[verdictIndex++] ?? "CONTINUE" }
      },
      prompt: async (a: any) => void prompts.push(a.text),
    },
  }
  return ctx as any
}

// Wait until the condition holds or fail after a timeout.
async function until(cond: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error("timed out waiting for clockwork")
}

let n = 0 // unique session ids: clockwork state is shared across tests

const turnEnded = (sessionID: string) => ({
  id: `e${n++}`,
  type: "session.execution.succeeded",
  data: { sessionID },
})

test("clockwork: continue sends a nudge, no WAIT sleep", async () => {
  const ctx = mockCtx(["CONTINUE"])
  await clockwork(ctx, { settings: settings({ clockwork: "on" }) })
  const s = `cw${n++}`
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 1)
  expect(ctx.prompts[0]).toBe("CONTINUE") // the model's nudge was sent as-is
})

test("clockwork: WAIT verdict is treated as CONTINUE", async () => {
  const ctx = mockCtx(["WAIT"])
  await clockwork(ctx, { settings: settings({ clockwork: "on" }) })
  const s = `cw${n++}`
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 1) // no 30s sleep, straight to a nudge
})

test("clockwork: DONE sends wrap-up, second DONE completes", async () => {
  const ctx = mockCtx(["DONE", "DONE"])
  await clockwork(ctx, { settings: settings({ clockwork: "on" }) })
  const s = `cw${n++}`
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 1)
  expect(ctx.prompts[0]).toContain("Wrap up")
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 2)
  expect(ctx.prompts[1]).toContain("JOB COMPLETED")
})

test("clockwork: a user message after JOB COMPLETED restarts the loop", async () => {
  const ctx = mockCtx(["DONE", "DONE", "CONTINUE"])
  await clockwork(ctx, { settings: settings({ clockwork: "on" }) })
  const s = `cw${n++}`
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 1) // wrap-up
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 2) // COMPLETED, session stopped
  ctx.emit(turnEnded(s))
  await new Promise((r) => setTimeout(r, 100))
  expect(ctx.prompts.length).toBe(2) // stopped: nothing more happens
  // A real user message arrives: the loop must restart.
  await ctx.sessionHandlers.context({
    sessionID: s,
    messages: [{ role: "user", content: [{ type: "text", text: "now add a test for it" }] }],
  })
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 3) // judged and nudged again
})

test("clockwork: our own nudge does not restart a stopped loop", async () => {
  const ctx = mockCtx(["DONE", "DONE", "CONTINUE"])
  await clockwork(ctx, { settings: settings({ clockwork: "on" }) })
  const s = `cw${n++}`
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 1)
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 2) // COMPLETED sent
  // The COMPLETED text arrives as a user message: must NOT restart the loop.
  await ctx.sessionHandlers.context({
    sessionID: s,
    messages: [{ role: "user", content: [{ type: "text", text: "==================== CLOCKWORK: JOB COMPLETED ====================" }] }],
  })
  ctx.emit(turnEnded(s))
  await new Promise((r) => setTimeout(r, 100))
  expect(ctx.prompts.length).toBe(2) // still stopped
})

test("clockwork: notices are handled one after another, none dropped", async () => {
  const ctx = mockCtx(["CONTINUE", "CONTINUE", "CONTINUE", "CONTINUE"])
  await clockwork(ctx, { settings: settings({ clockwork: "on" }) })
  const s = `cw${n++}`
  ctx.emit(turnEnded(s))
  ctx.emit(turnEnded(s)) // arrives while the first is still being handled
  await until(() => ctx.prompts.length === 2) // both get a nudge
})

test("clockwork: the nudge's own turn ending is judged normally", async () => {
  const ctx = mockCtx(["CONTINUE", "CONTINUE", "CONTINUE"])
  await clockwork(ctx, { settings: settings({ clockwork: "on" }) })
  const s = `cw${n++}`
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 1) // first nudge sent
  ctx.emit(turnEnded(s)) // the nudge's own turn ended: judge and nudge again
  await until(() => ctx.prompts.length === 2)
})
