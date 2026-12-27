import { expect, test, beforeEach } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { verifier } from "./verifier"

const statusFile = path.resolve(import.meta.dirname, "../verifier.status")
function readVerdict(sessionID: string) {
  const map = JSON.parse(readFileSync(statusFile, "utf8")) as Record<string, { verdict: string; trace?: string }>
  return map[sessionID]
}

// --- helpers ---

function makeEvents(sessionID: string, count: number) {
  const events: any[] = []
  for (let i = 0; i < count; i++) {
    events.push({ id: `evt-${i}-in`, type: "session.inbox.enqueued", data: { sessionID, item: { payload: { text: `user msg ${i}` } } } })
    events.push({ id: `evt-${i}`, type: "session.execution.succeeded", data: { sessionID } })
  }
  return events
}

// One user message, then N model replies to the same turn (the replies to our
// own corrections, which do not count as new turns).
function sameTurnEvents(sessionID: string, replies: number) {
  const events: any[] = [{ id: `${sessionID}-in`, type: "session.inbox.enqueued", data: { sessionID, item: { payload: { text: "user msg" } } } }]
  for (let i = 0; i < replies; i++) events.push({ id: `${sessionID}-exec-${i}`, type: "session.execution.succeeded", data: { sessionID } })
  return events
}

function makeCtx(events: any[], judgeResponses: string[], every?: string) {
  let eventIdx = 0
  let generateIdx = 0
  const prompts: { sessionID: string; text: string }[] = []
  const generateCalls: string[] = []
  const generatePrompts: string[] = []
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
        generatePrompts.push(prompt)
        const text = judgeResponses[generateIdx++] ?? '{"ok": true}'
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

  return { ctx, settings, prompts, generateCalls, generatePrompts, done }
}

async function runVerifier(ctx: any, settings: any, done: Promise<void>) {
  const abort = await verifier(ctx, { settings })
  await done
  // small extra tick to let the last iteration's finally block complete
  await new Promise((r) => setTimeout(r, 10))
  abort()
}

const FLAG = '{"ok": false, "reason": "this reply is too verbose"}'

beforeEach(() => {
  delete (globalThis as any).__agentPlusVerifier
})

// --- verifier_every skip tests ---

test("every=1 (default) judges every turn", async () => {
  const sid = "ses_e1"
  const events = makeEvents(sid, 3)
  const { ctx, settings, generateCalls, done } = makeCtx(events, ['{"ok": true}', '{"ok": true}', '{"ok": true}'])
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(3)
})

test("every=2 judges only every 2nd turn", async () => {
  const sid = "ses_e2"
  const events = makeEvents(sid, 4)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [FLAG, FLAG], "2")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(2) // turns 2,4 skipped
  expect(prompts.length).toBe(2)
})

test("every=3 judges only every 3rd turn", async () => {
  const sid = "ses_e3"
  const events = makeEvents(sid, 6)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, [FLAG, FLAG], "3")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(2) // turns 2,3,5,6 skipped
  expect(prompts.length).toBe(2)
})

test("OK verdict sends no correction", async () => {
  const sid = "ses_ok"
  const events = makeEvents(sid, 2)
  const { ctx, settings, generateCalls, prompts, done } = makeCtx(events, ['{"ok": true}', '{"ok": true}'], "1")
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(2)
  expect(prompts.length).toBe(0)
})

test("verdict with fewer than 3 words sends no correction", async () => {
  const sid = "ses_short"
  const events = makeEvents(sid, 3)
  const { ctx, settings, prompts, done } = makeCtx(events, ["", ".", '{"ok": false, "reason": "you are a verifier watching an assistant"}'], "1")
  await runVerifier(ctx, settings, done)
  expect(prompts.length).toBe(0)
})

// --- off / lenient / one-correction tests ---

test("verifier off skips everything", async () => {
  const sid = "ses_off"
  const events = makeEvents(sid, 3)
  const { ctx, generateCalls, done } = makeCtx(events, ["too verbose", "too verbose", "too verbose"], "1")
  const settings = async () => ({ keys: { verifier: "off" } })
  await runVerifier(ctx, settings, done)
  expect(generateCalls.length).toBe(0)
})

test("the judge prompt is lenient and has no escalation rounds", async () => {
  const sid = "ses_lenient"
  const events = makeEvents(sid, 1)
  const { ctx, settings, generatePrompts, done } = makeCtx(events, [FLAG], "1")
  await runVerifier(ctx, settings, done)
  expect(generatePrompts.length).toBe(1)
  expect(generatePrompts[0]).toContain("Be lenient")
  expect(generatePrompts[0]).not.toContain("check 1 of 3")
  expect(generatePrompts[0]).not.toContain("Last warning")
})

test("sends at most one correction per turn", async () => {
  const sid = "ses_once"
  const events = sameTurnEvents(sid, 5) // model keeps replying badly within one turn
  const { ctx, settings, prompts, generateCalls, done } = makeCtx(events, Array(5).fill(FLAG), "1")
  await runVerifier(ctx, settings, done)
  expect(prompts.length).toBe(1) // one correction, then no more checks this turn
  expect(generateCalls.length).toBe(1)
})

test("a new user message allows one more correction", async () => {
  const sid = "ses_reset"
  const events = sameTurnEvents(sid, 3) // first turn: 3 replies, one correction
  events.push({ id: `${sid}-in2`, type: "session.inbox.enqueued", data: { sessionID: sid, item: { payload: { text: "user msg 2" } } } })
  events.push({ id: `${sid}-exec-new`, type: "session.execution.succeeded", data: { sessionID: sid } })
  const { ctx, settings, prompts, done } = makeCtx(events, Array(4).fill(FLAG), "1")
  await runVerifier(ctx, settings, done)
  expect(prompts.length).toBe(2) // one per turn
})

// --- "skipped" tests: stale verdicts must not survive a new reply ---

test("verifier off marks the reply skipped", async () => {
  const sid = "ses_nr_off"
  const events = makeEvents(sid, 1)
  const { ctx, done } = makeCtx(events, ["too verbose"], "1")
  const settings = async () => ({ keys: { verifier: "off" } })
  await runVerifier(ctx, settings, done)
  expect(readVerdict(sid).verdict).toBe("skipped")
})

test("reply after a correction is marked skipped", async () => {
  const sid = "ses_nr_corrected"
  const events = sameTurnEvents(sid, 2) // first reply flagged+corrected, second reply not re-judged
  const { ctx, settings, done } = makeCtx(events, [FLAG, FLAG], "1")
  await runVerifier(ctx, settings, done)
  const entry = readVerdict(sid)
  expect(entry.verdict).toBe("skipped")
  expect(entry.trace).toBe("-")
})

test("skipped turn (verifier_every) marks the reply skipped", async () => {
  const sid = "ses_nr_every"
  const events = makeEvents(sid, 2) // every=2 judges turn 1; turn 2 is skipped -> skipped
  const { ctx, settings, done } = makeCtx(events, [FLAG], "2")
  await runVerifier(ctx, settings, done)
  expect(readVerdict(sid).verdict).toBe("skipped")
})

test("a judged reply still gets ok/flagged, not skipped", async () => {
  const sid = "ses_nr_ok"
  const events = makeEvents(sid, 1)
  const { ctx, settings, done } = makeCtx(events, ['{"ok": true}'], "1")
  await runVerifier(ctx, settings, done)
  expect(readVerdict(sid).verdict).toBe("ok")
})