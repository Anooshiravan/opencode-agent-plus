import { expect, test } from "bun:test"
import { verifier } from "../src/verifier"

// Mock ctx for the verifier: an event queue plus a judge that always flags.
function mockVerifierCtx(verdict: string) {
  const queue: any[] = []
  let notify: (() => void) | undefined
  const prompts: any[] = []
  return {
    prompts,
    push(event: any) {
      queue.push(event)
      notify?.()
      notify = undefined
    },
    event: {
      subscribe: async function* () {
        for (;;) {
          if (queue.length === 0) await new Promise<void>((r) => (notify = r))
          while (queue.length > 0) yield queue.shift()
        }
      },
    },
    session: {
      get: async () => ({ agent: "a" }),
      generate: async () => ({ text: verdict }),
      prompt: async (a: any) => void prompts.push(a),
    },
  }
}

const settings = (keys: Record<string, string>) => async () => ({ keys })

const inbox = (id: string, sessionID: string, text: string) => ({
  id,
  type: "session.inbox.enqueued",
  data: { sessionID, item: { payload: { text } } },
})
const done = (id: string, sessionID: string) => ({ id, type: "session.execution.succeeded", data: { sessionID } })

const wait = async (fn: () => boolean, ms = 2000) => {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timeout waiting for verifier state")
    await Bun.sleep(10)
  }
}

let n = 0 // unique session ids: verifier state is shared across tests

test("verifier: max_nags default 1 stops after one correction per turn", async () => {
  const ctx = mockVerifierCtx('{"ok": false, "reason": "the reply ran commands you did not ask for"}')
  const stop = await verifier(ctx as any, { settings: settings({ verifier: "on" }) })
  const s = `s-max-${n++}`
  try {
    ctx.push(inbox("e1", s, "do the thing"))
    await wait(() => ctx.prompts.length === 0) // turn counted, no check yet
    ctx.push(done("e2", s))
    await wait(() => ctx.prompts.length === 1) // flagged once, correction queued
    expect(ctx.prompts[0].text).toContain("Verifier note:")
    ctx.push(done("e3", s)) // second finished reply in the same turn
    await Bun.sleep(100)
    expect(ctx.prompts.length).toBe(1) // cap reached: no second correction
  } finally {
    stop()
  }
})

test("verifier: max_nags 2 allows two corrections per turn", async () => {
  const ctx = mockVerifierCtx('{"ok": false, "reason": "the reply stated a number without a source"}')
  const stop = await verifier(ctx as any, { settings: settings({ verifier: "on", verifier_max_nags: "2" }) })
  const s = `s-max2-${n++}`
  try {
    ctx.push(inbox("e1", s, "do the thing"))
    ctx.push(done("e2", s))
    await wait(() => ctx.prompts.length === 1)
    ctx.push(done("e3", s))
    await wait(() => ctx.prompts.length === 2)
    ctx.push(done("e4", s))
    await Bun.sleep(100)
    expect(ctx.prompts.length).toBe(2) // cap reached at 2
  } finally {
    stop()
  }
})

test("verifier: a new user turn resets the nag count", async () => {
  const ctx = mockVerifierCtx('{"ok": false, "reason": "the reply over-explained a short question"}')
  const stop = await verifier(ctx as any, { settings: settings({ verifier: "on", verifier_max_nags: "1" }) })
  const s = `s-reset-${n++}`
  try {
    ctx.push(inbox("e1", s, "first question"))
    ctx.push(done("e2", s))
    await wait(() => ctx.prompts.length === 1)
    ctx.push(inbox("e3", s, "second question")) // reset
    ctx.push(done("e4", s))
    await wait(() => ctx.prompts.length === 2)
  } finally {
    stop()
  }
})