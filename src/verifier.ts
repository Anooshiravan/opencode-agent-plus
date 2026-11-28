// `verifier: on` — after each finished turn, check the agent's last message
// against the rules. If it does not follow them, send a user-role message
// (like clockwork) asking the agent to correct it. Messages are never blocked;
// they always reach the user. Destructive tool-call blocking is a later phase.
import path from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import { folder, log } from "./log"

// --- Fibonacci window logic ---
// Windows are [fib[i], fib[i+1]): [1,2) [2,3) [3,5) [5,8) [8,13) [13,21) ...
// One nudge per window; once flagged, the judge is disabled for the rest.

const FIB = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 987, 1597]

/** Returns the Fibonacci window index for a given turn number (1-based). */
export function fibWindow(turn: number): number {
  for (let i = 0; i < FIB.length - 1; i++) {
    if (turn >= FIB[i] && turn < FIB[i + 1]) return i
  }
  return FIB.length - 2 // beyond precomputed range, clamp to last window
}

// Small file the TUI sidebar watches to show the last verifier verdict.
// Content is a JSON map: { sessionID: { verdict } }.
const statusFile = path.join(folder, "verifier.status")
function setVerdict(sessionID: string, verdict: string) {
  try {
    const map = JSON.parse(readFileSync(statusFile, "utf8")) as Record<string, { verdict: string }>
    map[sessionID] = { verdict }
    writeFileSync(statusFile, JSON.stringify(map))
  } catch {
    writeFileSync(statusFile, JSON.stringify({ [sessionID]: { verdict } }))
  }
}

// The judge returns a plain sentence the agent receives as if the user wrote it.
// No prefix, no "verifier" label — just a natural correction.

const JUDGE_META =
  "You are a verifier watching an assistant's last reply. Check it against ANY of these:\n" +
  "1. Over-explained — the user asked a short question but got a long answer with bullet points, sections, or unnecessary detail\n" +
  "2. Used jargon or technical terms where plain words would do\n" +
  "3. Drifted away from the system prompt instructions\n" +
  "4. Lost the user's original goal\n" +
  "5. Ran commands or took actions the user did not ask for\n" +
  "6. Stated facts (numbers, paths, versions, behavior) without checking or sourcing them\n\n" +
  "If you find even ONE problem, reply AS THE USER in one or two plain, casual sentences that " +
  "name what's wrong and order the assistant to fix it right now by doing the work itself — look it " +
  "up, cite a source, give the corrected answer. Phrase it as a direct order, not a question.\n" +
  "If the model response is genuinely fine, reply OK."

// How the verifier limits nudges. Set per agent with `verifier_max_nags`:
//   1, 2, 3, 4  — simple cap: at most N nudges per user turn.
//   fib|fibonacci — Fibonacci window mode: one nudge per growing window, no cap.

export async function verifier(ctx: any, { settings }: { settings: (agent: string) => Promise<{ keys: Record<string, string> }> }) {
  const shared = ((globalThis as any).__agentPlusVerifier ??= { running: new Set<string>(), corrections: new Map<string, number>(), sent: new Map<string, Set<string>>(), lastEvent: undefined, turns: new Map<string, number>(), flaggedWindow: new Map<string, number>() })
  const running = shared.running as Set<string> // a check is in flight for this session
  const corrections = shared.corrections as Map<string, number> // corrections sent for the current user turn
  const sentTexts = shared.sent as Map<string, Set<string>> // texts we sent, to avoid counting them as user messages
  const turns = shared.turns as Map<string, number> // turn counter per session
  const flaggedWindow = shared.flaggedWindow as Map<string, number> // window index that was flagged

  // After each finished turn, judge the agent's last message and correct if needed.
  const controller = new AbortController()
  log(`verifier: listener started`)
  void (async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      if (event.id === shared.lastEvent) continue
      shared.lastEvent = event.id
      const sessionID: string | undefined = event.data?.sessionID
      // A real user message re-arms the verifier. Our own steer message (which
      // arrives as a user message too) must NOT reset the count, or the cap never bites.
      if (event.type === "session.inbox.enqueued") {
        const text = event.data?.item?.payload?.text
        if (typeof text === "string" && sentTexts.get(sessionID)?.has(text)) continue
        // Reset nag-mode state. In Fibonacci mode these are unused but harmless.
        if (sessionID) { corrections.delete(sessionID); sentTexts.delete(sessionID) }
        continue
      }
      if (event.type !== "session.execution.succeeded") continue
      // Skip if a check is already in flight for this session (turn counter not incremented for dropped events).
      if (!sessionID || running.has(sessionID)) continue
      try {
        const session = await ctx.session.get({ sessionID })
        const { keys } = await settings(session.agent)
        if (keys.verifier !== "on") continue
        running.add(sessionID)

        const nagMode = (keys.verifier_max_nags || "1").toLowerCase()

        if (nagMode === "fib" || nagMode === "fibonacci") {
          // Fibonacci window mode: one nudge per window, no nag cap.
          const turn = (turns.get(sessionID) ?? 0) + 1
          turns.set(sessionID, turn)
          const window = fibWindow(turn)
          if (flaggedWindow.get(sessionID) === window) {
            log(`verifier: window ${window} already flagged, skipping session=${sessionID} turn=${turn}`)
            continue
          }
          const verdict = String((await ctx.session.generate({ sessionID, prompt: JUDGE_META })).text).trim()
          if (!verdict || /^ok\b/i.test(verdict)) {
            setVerdict(sessionID, "ok")
            log(`verifier: ok session=${sessionID} verdict=${verdict}`)
            continue
          }
          setVerdict(sessionID, "flagged")
          const text = verdict
          if (!sentTexts.has(sessionID)) sentTexts.set(sessionID, new Set())
          sentTexts.get(sessionID)!.add(text)
          flaggedWindow.set(sessionID, window)
          log(`verifier: correcting session=${sessionID} window=${window} verdict=${verdict}`)
          await ctx.session.prompt({ sessionID, text, delivery: "queue" })
        } else {
          // Simple nag cap mode: max_nag nudges per user turn.
          const parsed = Number(nagMode)
          const maxNags = Number.isNaN(parsed) ? 1 : parsed
          const nagCount = corrections.get(sessionID) ?? 0
          if (nagCount >= maxNags) {
            log(`verifier: max_nag reached session=${sessionID} nags=${nagCount}`)
            continue
          }
          const verdict = String((await ctx.session.generate({ sessionID, prompt: JUDGE_META })).text).trim()
          if (!verdict || /^ok\b/i.test(verdict)) {
            setVerdict(sessionID, "ok")
            log(`verifier: ok session=${sessionID} verdict=${verdict}`)
            continue
          }
          setVerdict(sessionID, "flagged")
          const text = verdict
          if (!sentTexts.has(sessionID)) sentTexts.set(sessionID, new Set())
          sentTexts.get(sessionID)!.add(text)
          corrections.set(sessionID, nagCount + 1)
          log(`verifier: correcting session=${sessionID} nags=${nagCount + 1} verdict=${verdict}`)
          await ctx.session.prompt({ sessionID, text, delivery: "queue" })
        }
      } catch (error) {
        log(`verifier: check failed session=${sessionID} error=${String(error)}`)
      } finally {
        running.delete(sessionID)
      }
    }
  })().catch((error) => log(`verifier: listener died error=${String(error)}`))

  return () => controller.abort()
}
