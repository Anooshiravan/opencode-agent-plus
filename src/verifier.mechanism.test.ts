import { expect, test, beforeEach } from "bun:test"
import { verifier } from "./verifier"

// --- helpers ---

function makeEvents(sessionID: string, count: number) {
  const events: any[] = []
  for (let i = 0; i < count; i++) {
    events.push({ id: `evt-${i}-in`, type: "session.inbox.enqueued", data: { sessionID, item: { payload: { text: `user msg ${i}` } } } })
    events.push({ id: `evt-${i}`, type: "session.execution.succeeded", data: { sessionID } })
  }
  return events
}

function makeCtx(events: any[], judgeResponses: string[], every?: string) {
  let eventIdx = 0
  let generateIdx = 0
  const prompts: { sessionID: string; text: string }[] = []
  const generateCalls: string[] = []
  let resolveDone: () => void
  const done = new Promise<void>((r) => { resolveDone = r })

  const ctx = {
    event: {
      subscribe: async function* (_opts: any) {
        while (eventIdx < events.length) {
          yield events[eventIdx++]
        }
        resolveDone()
        // keep the generator alive so the for-await loop doesn't exit early
        await new Promise((r) => setTimeout(r, 5000))
      },
    },
    session: {
      get: async ({ sessionID }: any) => ({ agent: "test-agent", sessionID }),
      generate: async ({ sessionID, prompt }: any) => {
        generateCalls.push(sessionID)
        const text = judgeResponses[generateIdx++] ?? "OK"
        return { text }
      },
      prompt: async ({ sessionID, text }: any) => {
        prompts.push({ sessionID, text })
      },
    },
  }

  const keys: Record<string, string> = { verifier: "on" }
  if (every) keys.verifier_every = every
  const settings = async (_agent: string) => ({ keys })

  return { ctx, settings, prompts, generateCalls, done }
}

async function runVerifier(ctx: any, settings: any, done: Promise<void>) {
  const abort = await verifier(ctx, { settings })
  await done
  // small extra tick to let the last iteration's finally block complete
  await new Promise((r) => setTimeout(r, 10))
  abort()
}

beforeEach(() => {
  delete (globalThis as any).__agentPlusVerifier
})

// --- verifier_every skip tests ---

test("every=1 (default) judges every turn", async () => {
  const sid = "ses_e1"
  const events = makeEvents(sid, 3)
  const { ctx, settings, generateCalls, done } = makeCtx(events, ["OK", "OK", "OK"])
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(3)
})

test("every=2 judges only every 2nd turn", async () => {
  const sid = "ses_e2"
  const events = makeEvents(sid, 4)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [
    "too verbose",  // turn 1 → judge, flag
    "too verbose",  // turn 3 → judge, flag
  ], "2")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(2) // turns 2,4 skipped
  expect(prompts.length).toBe(2)
})

test("every=3 judges only every 3rd turn", async () => {
  const sid = "ses_e3"
  const events = makeEvents(sid, 6)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [
    "too verbose",  // turn 1 → judge, flag
    "too verbose",  // turn 4 → judge, flag
  ], "3")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(2) // turns 2,3,5,6 skipped
  expect(prompts.length).toBe(2)
})

test("OK verdict sends no correction", async () => {
  const sid = "ses_ok"
  const events = makeEvents(sid, 2)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, ["OK", "OK"], "1")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(2)
  expect(prompts.length).toBe(0)
})

// --- Shared tests ---

test("verifier off skips everything", async () => {
  const sid = "ses_off"
  const events = makeEvents(sid, 3)
  const { ctx, generateCalls, done } = makeCtx(events, ["too verbose", "too verbose", "too verbose"], "1")
  const settings = async () => ({ keys: { verifier: "off" } })
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(0)
})
