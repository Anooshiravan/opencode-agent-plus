import { expect, test, beforeEach } from "bun:test"
import { verifier, fibWindow } from "./verifier"

// --- helpers ---

function makeEvents(sessionID: string, count: number) {
  const events: any[] = []
  for (let i = 0; i < count; i++) {
    events.push({ id: `evt-${i}`, type: "session.execution.succeeded", data: { sessionID } })
  }
  return events
}

function makeCtx(events: any[], judgeResponses: string[], maxNags?: string) {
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
  if (maxNags) keys.verifier_max_nags = maxNags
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

// --- Fibonacci mode tests ---

test("fib: judge runs on first turn", async () => {
  const sid = "ses_f1"
  const events = makeEvents(sid, 1)
  const { ctx, settings, generateCalls, done } = makeCtx(events, ["OK"], "fib")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(1)
})

test("fib: judge skipped when window already flagged", async () => {
  const sid = "ses_f2"
  // turns 3,4 are both window 2 [3,5)
  const events = makeEvents(sid, 4)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [
    "too verbose",  // turn 1 (w0) → flag, w0 flagged
    "OK",           // turn 2 (w1) → ok
    "too verbose",  // turn 3 (w2) → flag, w2 flagged
    "too verbose",  // turn 4 (w2) → SKIPPED
  ], "fib")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(3)
  expect(prompts.length).toBe(2)
})

test("fib: judge runs again in next window after flag", async () => {
  const sid = "ses_f3"
  const events = makeEvents(sid, 2)
  const { ctx, settings, generateCalls, done } = makeCtx(events, [
    "too verbose",  // turn 1 (w0) → flag
    "OK",           // turn 2 (w1) → judge runs (new window)
  ], "fib")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(2)
})

test("fib: all turns in same window after flag are skipped", async () => {
  const sid = "ses_f4"
  const events = makeEvents(sid, 7)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [
    "OK",           // turn 1 (w0)
    "OK",           // turn 2 (w1)
    "OK",           // turn 3 (w2)
    "OK",           // turn 4 (w2)
    "too verbose",  // turn 5 (w3) → flag w3
    "too verbose",  // turn 6 (w3) → skipped
    "too verbose",  // turn 7 (w3) → skipped
  ], "fib")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(5)
  expect(prompts.length).toBe(1)
})

test("fib: fibWindow consistency with mechanism", async () => {
  const sid = "ses_f5"
  const events = makeEvents(sid, 8)
  const { ctx, settings, generateCalls, done } = makeCtx(events, [
    "OK",           // turn 1 (w0)
    "OK",           // turn 2 (w1)
    "OK",           // turn 3 (w2)
    "OK",           // turn 4 (w2)
    "bad",          // turn 5 (w3) → flag
    "bad",          // turn 6 (w3) → skip
    "bad",          // turn 7 (w3) → skip
    "OK",           // turn 8 (w4) → runs
  ], "fib")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(6)
  expect(fibWindow(5)).toBe(fibWindow(6))
  expect(fibWindow(6)).toBe(fibWindow(7))
  expect(fibWindow(7)).not.toBe(fibWindow(8))
})

// --- Simple nag cap tests ---

test("nag: judge runs when under max_nag", async () => {
  const sid = "ses_n1"
  const events = makeEvents(sid, 2)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [
    "too verbose",  // nag 1 → send
    "too verbose",  // nag 2 → send
  ], "2")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(2)
  expect(prompts.length).toBe(2)
})

test("nag: judge skipped when max_nag reached", async () => {
  const sid = "ses_n2"
  const events = makeEvents(sid, 3)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [
    "too verbose",  // nag 1 → send
    "too verbose",  // nag 2 → send
    "too verbose",  // nag 3 → SKIPPED (max_nag=2)
  ], "2")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(2)
  expect(prompts.length).toBe(2)
})

test("nag: max_nag=1 allows only one nudge", async () => {
  const sid = "ses_n3"
  const events = makeEvents(sid, 3)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [
    "too verbose",  // nag 1 → send
    "too verbose",  // SKIPPED
    "too verbose",  // SKIPPED
  ], "1")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(1)
  expect(prompts.length).toBe(1)
})

test("nag: OK verdicts do not count toward max_nag", async () => {
  const sid = "ses_n4"
  const events = makeEvents(sid, 4)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [
    "OK",           // ok, no nag
    "OK",           // ok, no nag
    "too verbose",  // nag 1 → send
    "too verbose",  // SKIPPED (max_nag=1)
  ], "1")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(3)
  expect(prompts.length).toBe(1)
})

// --- Shared tests ---

test("verifier off skips everything", async () => {
  const sid = "ses_off"
  const events = makeEvents(sid, 3)
  const { ctx, generateCalls, done } = makeCtx(events, ["too verbose", "too verbose", "too verbose"], "fib")
  const settings = async () => ({ keys: { verifier: "off" } })
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(0)
})
