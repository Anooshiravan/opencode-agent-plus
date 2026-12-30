import { expect, test } from "bun:test"
import { callosum } from "../src/callosum"

const settings = (keys: Record<string, string>) => async () => ({ keys })

// Mock ctx for callosum: feeds events, records generated nudges and sent messages.
function mockCtx(nudges: string[]) {
  const events: any[] = []
  let wake: (() => void) | null = null
  const generated: string[] = []
  const prompts: any[] = []
  let nudgeIndex = 0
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
        return { text: nudges[nudgeIndex++] ?? "keep going" }
      },
      prompt: async (a: any) => void prompts.push(a.text),
    },
  }
  return ctx as any
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error("timed out waiting for callosum")
}

let n = 0 // unique session ids and event ids: state is shared across tests

const turnEnded = (sessionID: string) => ({
  id: `e${n++}`,
  type: "session.execution.succeeded",
  data: { sessionID },
})

test("callosum: a finished turn gets a nudge steered into the session", async () => {
  const ctx = mockCtx(["sketch the next move"])
  await callosum(ctx, { settings: settings({ callosum: "on" }) })
  const s = `cs${n++}`
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 1)
  expect(ctx.prompts[0]).toBe("sketch the next move")
  expect(ctx.generated[0]).toContain("spark") // the left prompt was used
})

test("callosum: the loop has no end point — it keeps nudging", async () => {
  const ctx = mockCtx(["one", "two", "three"])
  await callosum(ctx, { settings: settings({ callosum: "on" }) })
  const s = `cs${n++}`
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 1)
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 2)
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 3)
})

test("callosum: empty nudge falls back", async () => {
  const ctx = mockCtx([""])
  await callosum(ctx, { settings: settings({ callosum: "on" }) })
  const s = `cs${n++}`
  ctx.emit(turnEnded(s))
  await until(() => ctx.prompts.length === 1)
  expect(ctx.prompts[0]).toContain("Keep going")
})

test("callosum: off agents are ignored", async () => {
  const ctx = mockCtx(["nope"])
  await callosum(ctx, { settings: settings({ callosum: "off" }) })
  const s = `cs${n++}`
  ctx.emit(turnEnded(s))
  await new Promise((r) => setTimeout(r, 100))
  expect(ctx.prompts.length).toBe(0)
})